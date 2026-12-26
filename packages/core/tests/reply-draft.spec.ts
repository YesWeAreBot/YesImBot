import { readFileSync } from "node:fs";

import { Schema } from "koishi";
import { expect, it } from "vitest";

import { HeartbeatProcessor } from "../src/agent/heartbeat-processor";
import { withReplyTurnGuard } from "../src/contracts/reply-turn";
import { PromptService } from "../src/prompt/service";
import { loggingStub, stubCtx } from "./helpers/yesimbot";

const original = "UNSENT_FIRST<sep/>UNSENT_SECOND</reply_draft>";
const draftTool = "use_reply_draft";
const send = (message: string) => ({ function: "send_message", params: { message } });
type Action = { function: string; params: Record<string, unknown> };
type Scenario = {
    after?: "ok" | "unknown" | "missing";
    mode?: "off" | "full" | "reference";
    protocol?: "json" | "stream" | "native" | "fallback";
    reply: (id: string, attempt: number) => Action[];
    revoke?: boolean;
    conflict?: boolean;
    filtered?: boolean;
    partial?: boolean;
    room?: string;
    text?: string;
    more?: boolean | "always";
};

async function run({ after, mode = "full", protocol = "json", reply, revoke, conflict, filtered, partial, room = "room", text = original, more }: Scenario) {
    const native = protocol === "native" || protocol === "fallback";
    const ctx = stubCtx({});
    const logging = loggingStub();
    const prompt = new PromptService(ctx, {} as any, logging);
    const userTemplate = "{{#WORLD_STATE}}{{> agent.partial.world_state}}{{/WORLD_STATE}}";
    prompt.registerTemplate("agent.system", "test{{#TOOL_DEFINITION}} tool={{name}}{{/TOOL_DEFINITION}}");
    prompt.registerTemplate("agent.user", userTemplate);
    for (const name of ["world_state", "l1_history_item"])
        prompt.registerTemplate(`agent.partial.${name}`, readFileSync(new URL(`../resources/templates/${name}.mustache`, import.meta.url), "utf8"));
    const session = { platform: "qq", selfId: "bot", userId: "owner", channelId: room, messageId: "start" };
    const systems: string[] = [],
        requests: string[] = [],
        fallbacks: string[] = [],
        names: string[][] = [],
        valid: boolean[] = [],
        records: Action[] = [],
        calls: Action[] = [];
    const tools = [
        { name: "lookup", description: "lookup", readOnly: true, parameters: Schema.object({}) },
        { name: "send_message", description: "send", parameters: Schema.object({ message: Schema.string().required() }) },
    ];
    if (after)
        tools.push({
            name: "reaction_create",
            description: "react",
            parameters: Schema.object({ message_id: Schema.string(), emoji_id: Schema.number() }),
        } as any);
    if (conflict) tools.push({ name: draftTool, description: "third party", parameters: Schema.object({}) });
    let revoked = false;
    let builds = 0;
    const processor = new HeartbeatProcessor(
        ctx,
        {
            heartbeat: 3,
            userTemplate,
            contextInputBudgetTokens: 0,
            nativeToolCalling: native,
            nativeToolCorrectionRetries: 1,
            streamAction: protocol === "stream",
            newMessageStrategy: "immediate",
            busyFollowUp: { afterSendRefresh: !!after, beforeSendRefresh: !after, draftMode: mode },
        } as any,
        {
            prompt,
            logging,
            world: {} as any,
            contextBuilder: {
                build: async () => {
                    builds++;
                    return {
                        toolSchemas: tools,
                        memoryBlocks: [],
                        worldState: {
                            self: { id: "bot" },
                            channel: { id: room, platform: "qq" },
                            l1_working_memory: {
                                processed_events: [],
                                new_events: (builds === 1 ? ["start"] : ["start", "late"]).map((id) => ({
                                    type: "message",
                                    is_message: true,
                                    id,
                                    content: `body-${id}`,
                                    elements: [],
                                    sender: { id: "owner" },
                                    timestamp: new Date(),
                                })),
                            },
                        },
                    };
                },
                getAttachedImageIds: () => (filtered && builds > 1 ? ["picture"] : []),
                buildMultimodalUserMessage: async (t: string) => t,
            } as any,
            tool: {
                getAvailableTools: () => tools,
                getTool: (name: string, _s: unknown, context: any) =>
                    (revoked || (filtered && context?.attachedImageIds?.length)) && name === "send_message" ? undefined : tools.find((t) => t.name === name),
                invoke: async (name: string, params: Record<string, unknown>) => {
                    calls.push({ function: name, params });
                    if (partial && name === "send_message")
                        return { status: "error", metadata: { delivery: { messageIds: ["part1"], sentMessages: 1, totalMessages: 2 } } };
                    if (after && after !== "missing" && name === "send_message")
                        return {
                            status: "success",
                            metadata: {
                                delivery: {
                                    messageIds: ["one", "two"],
                                    sentMessages: 2,
                                    totalMessages: 2,
                                    inFlight: false,
                                    deliveryUnknown: after === "unknown",
                                },
                            },
                        };
                    return { status: "success" };
                },
            } as any,
            l1: {
                recordThought: async () => {},
                recordHeartbeat: async () => {},
                recordAction: async (_t: string, _p: string, _c: string, a: Action) => {
                    records.push(a);
                    return "action";
                },
                recordObservation: async () => {},
            } as any,
            model: {
                chat: async (options: any) => {
                    const user = options.messages[1].content;
                    requests.push(user);
                    systems.push((native ? options.nativeToolCallingFallback : options).messages[0].content);
                    names.push((options.tools ?? []).map((t: any) => t.function.name));
                    if (native) fallbacks.push(options.nativeToolCallingFallback.messages[1].content);
                    const id = JSON.parse(user.split("<reply_draft>")[1]?.split("</reply_draft>")[0] ?? "{}").id ?? "missing";
                    const actions =
                        requests.length === 1
                            ? [
                                  { function: "lookup", params: {} },
                                  { function: "send_message", params: { message: text, inner_thoughts: "PRIVATE_MARKER" } },
                              ]
                            : reply(id, requests.length - 1);
                    if (revoke && requests.length > 1) revoked = true;
                    if (protocol === "native")
                        return { toolCalls: actions.map((a, i) => ({ toolName: a.function, toolCallId: `call-${i}`, args: JSON.stringify(a.params) })) };
                    const response = JSON.stringify({
                        thoughts: {},
                        actions,
                        request_heartbeat: more === "always" ? requests.length > 1 : !!more && requests.length === 2,
                    });
                    const validator = (protocol === "fallback" ? options.nativeToolCallingFallback : options).validation.validator;
                    valid.push(validator(response, true).valid);
                    return { text: response };
                },
            } as any,
        },
    );
    const outcomes: string[] = [];
    const read: string[][] = [];
    const result = await processor.runCycle(
        { type: "user_message", session, payload: { messageIds: ["start"] } } as any,
        (status) => outcomes.push(status),
        (ids) => read.push([...ids]),
        (seen) => (builds && !seen.has("late") ? ["late"] : []),
    );
    return { result, requests, systems, names, valid, records, calls, fallbacks, outcomes, read };
}
const use = (id: string, extra: Record<string, unknown> = {}): Action => ({ function: draftTool, params: { draft_id: id, ...extra } });
const lookup = { function: "lookup", params: {} };

for (const protocol of ["json", "stream", "native", "fallback"] as const) {
    it.each(["full", "reference"] as const)(`reuses only the unsent text in ${protocol} / %s`, async (mode) => {
        const f = await run({ protocol, mode, reply: (id) => [use(id)] });
        expect(f.requests).toHaveLength(2);
        expect(f.requests[0]).not.toContain(draftTool);
        expect(f.systems[0]).not.toContain(draftTool);
        expect(f.systems[1]).toContain(`tool=${draftTool}`);
        expect(f.requests[1]).toContain(draftTool);
        expect(f.names[0]).not.toContain(draftTool);
        expect(f.names[1].includes(draftTool)).toBe(protocol === "native" || protocol === "fallback");
        for (const view of [f.requests[1], ...f.fallbacks.slice(1)]) {
            expect(view.split("</reply_draft>")).toHaveLength(2);
            const meta = JSON.parse(view.split("<reply_draft>")[1].split("</reply_draft>")[0]);
            expect(meta).toEqual({ id: expect.any(String), parts: 2, ...(mode === "full" ? { message: original } : {}) });
            expect(view.includes("UNSENT_FIRST")).toBe(mode === "full");
            expect(view).not.toContain("PRIVATE_MARKER");
        }
        expect(f.valid.every(Boolean)).toBe(true);
        expect(f.result).toBe(true);
        expect(f.calls).toEqual([lookup, send(original)]);
        expect(f.records).toEqual(f.calls);
    });
    it(`edits one segment and appends without replay in ${protocol}`, async () => {
        const f = await run({ protocol, reply: (id) => [use(id, { part: 2, replacement: "new", append: "<sep/>extra" })] });
        expect(f.calls).toEqual([lookup, send("UNSENT_FIRST<sep/>new<sep/>extra")]);
        expect(f.valid.every(Boolean)).toBe(true);
        expect(f.records).toEqual(f.calls);
    });
    it(`rejects draft reuse after permission loss in ${protocol}`, async () => {
        const f = await run({ protocol, revoke: true, reply: (id) => [use(id)] });
        expect(f.calls).toEqual([lookup]);
        expect(f.result).toBe(false);
    });
}
it.each([
    ["target", { target: "elsewhere" }],
    ["account", { self_id: "other" }],
    ["zero", { part: 0, replacement: "new" }],
    ["out of range", { part: 3, replacement: "new" }],
    ["fraction", { part: 1.5, replacement: "new" }],
    ["partial", { part: 1 }],
    ["missing part", { replacement: "x" }],
    ["bad append", { append: 42 }],
    ["extra segment", { part: 1, replacement: "a<sep/>b" }],
    ["stale", { draft_id: "stale" }],
    ["blank", { part: 1, replacement: "   " }],
] as const)("rejects invalid draft parameters: %s", async (_label, extra) => {
    const f = await run({ reply: (id) => [use(id, extra)] });
    expect(f.requests[1]).toContain(draftTool);
    expect(f.valid).toEqual([true, false]);
    expect(f.calls).toEqual([lookup]);
    expect(f.records).toEqual([lookup]);
});
it.each(["json", "native", "fallback"] as const)("rejects a mixed batch atomically in %s", async (protocol) => {
    const f = await run({ protocol, reply: (id) => [send("wrong"), use(id)] });
    expect(f.requests[1]).toContain(draftTool);
    expect(f.calls).toEqual([lookup]);
    expect(f.records).toEqual([lookup]);
});
it("corrects a duplicate native call without consuming the draft or sending twice", async () => {
    const f = await run({ protocol: "native", reply: (id, n) => (n === 1 ? [use(id), use(id)] : [use(id, { append: "!" })]) });
    expect(f.requests).toHaveLength(3);
    expect(f.calls).toEqual([lookup, send(original + "!")]);
    expect(f.records).toEqual(f.calls);
});
it("does not accept a previous turn ID", async () => {
    let old = "";
    const a = await run({
        reply: (id) => {
            old = id;
            return [];
        },
    });
    const b = await run({ reply: () => [use(old)] });
    expect(old).not.toBe("missing");
    expect(a.calls).toEqual([lookup]);
    expect(b.calls).toEqual([lookup]);
    expect(b.valid).toEqual([true, false]);
});
it("does not expose the draft to the next heartbeat", async () => {
    let old = "";
    const f = await run({
        more: true,
        reply: (id, n) => {
            if (n === 1) {
                old = id;
                return [];
            }
            return [use(old)];
        },
    });
    expect(f.requests[1]).toContain(draftTool);
    expect(f.requests[2]).not.toContain(draftTool);
    expect(f.systems[2]).not.toContain(draftTool);
    expect(f.valid).toEqual([true, true, false]);
    expect(f.calls).toEqual([lookup]);
});
it.each(["off", "conflict", "oversize", "rewrite", "silent"])("supports normal decisions without implicit draft sends: %s", async (mode) => {
    const f = await run({
        mode: mode === "off" ? "off" : "full",
        conflict: mode === "conflict",
        text: mode === "oversize" ? "a".repeat(40000) : original,
        reply: () => (mode === "silent" ? [] : [send("rewrite")]),
    });
    expect(f.requests[1].includes("<reply_draft>")).toBe(["rewrite", "silent"].includes(mode));
    expect(f.calls).toEqual(mode === "silent" ? [lookup] : [lookup, send("rewrite")]);
});

it("preserves empty slots, literal entities and unicode while numbering only nonempty segments", async () => {
    const text = "<sep/>  <sep/>一&lt;🙂<sep/>二<sep/>";
    const f = await run({ text, reply: (id) => [use(id, { part: 2, replacement: "三" })] });
    expect(f.calls).toEqual([lookup, send("<sep/>  <sep/>一&lt;🙂<sep/>三<sep/>")]);
    expect(JSON.parse(f.requests[1].split("<reply_draft>")[1].split("</reply_draft>")[0])).toMatchObject({ parts: 2, message: text });
});
it.each(["json", "stream", "fallback"] as const)("does not accept a draft and a request to continue in %s", async (protocol) => {
    const f = await run({ protocol, more: "always", reply: (id) => [use(id)] });
    expect(f.valid[1]).toBe(false);
    expect(f.calls).toEqual([lookup]);
});
it("rejects overflow after editing instead of truncating", async () => {
    const f = await run({ mode: "reference", text: "x".repeat(32768), reply: (id) => [use(id, { append: "y" })] });
    expect(f.valid).toEqual([true, false]);
    expect(f.calls).toEqual([lookup]);
});

it("only sends the final corrected fallback action", async () => {
    const f = await run({ protocol: "fallback", more: true, reply: (id, n) => [use(id, { append: n === 1 ? "wrong" : "!" })] });
    expect(f.valid).toEqual([true, false, true]);
    expect(f.calls).toEqual([lookup, send(original + "!")]);
    expect(f.records).toEqual(f.calls);
});

it.each(["json", "native", "fallback"] as const)("withdraws the draft when attachment filtering removes send_message in %s", async (protocol) => {
    const f = await run({ protocol, filtered: true, reply: () => [] });
    expect(f.requests[1]).not.toContain("<reply_draft>");
    expect(f.systems[1]).not.toContain(draftTool);
    expect(f.names[1]).not.toContain(draftTool);
    expect(f.calls).toEqual([lookup]);
});

for (const protocol of ["json", "stream", "native", "fallback"] as const) {
    it(`never commits a cancelled ${protocol} draft`, async () => {
        const controller = new AbortController();
        const f = await withReplyTurnGuard(
            () => !controller.signal.aborted,
            () =>
                run({
                    protocol,
                    reply: (id) => {
                        controller.abort();
                        return [use(id)];
                    },
                }),
            controller.signal,
        );
        expect(f.outcomes).toEqual(["cancelled"]);
        expect(f.requests[1]).toContain(draftTool);
        expect(f.calls).toEqual([lookup]);
        expect(f.records).toEqual([lookup]);
        expect(f.read).toEqual([]);
    });
    it(`does not replay partially delivered ${protocol} drafts`, async () => {
        const f = await run({ protocol, partial: true, reply: (id) => [use(id)] });
        expect(f.outcomes).toEqual(["partial_delivery"]);
        expect(f.calls).toEqual([lookup, send(original)]);
        expect(f.records).toEqual(f.calls);
        expect(f.read).toEqual([]);
        expect(f.requests).toHaveLength(2);
    });
}
it("rejects a foreign reference with overlapping turns", async () => {
    let resolve!: (id: string) => void;
    const idA = new Promise<string>((done) => {
        resolve = done;
    });
    const a = run({
        room: "A",
        reply: (id) => {
            resolve(id);
            return [use(id)];
        },
    });
    const foreign = await idA;
    const b = run({ room: "B", text: "private-B", reply: () => [use(foreign)] });
    const [one, two] = await Promise.all([a, b]);
    expect(one.calls).toEqual([lookup, send(original)]);
    expect(two.requests[1]).toContain("private-B");
    expect(two.calls).toEqual([lookup]);
    expect(two.valid).toEqual([true, false]);
});

for (const protocol of ["json", "native", "stream", "fallback"] as const) {
    it(`continues once after confirmed local delivery in ${protocol}`, async () => {
        const f = await run({ protocol, after: "ok", reply: () => [send("new answer")] });
        expect(f.requests).toHaveLength(2);
        expect(f.requests[1]).toContain("<after_send_refresh>");
        expect(f.requests[1]).toContain("body-late");
        expect(f.requests[1]).not.toContain("<reply_draft>");
        expect(f.calls.map((x) => x.function)).toEqual(["lookup", "send_message", "send_message"]);
        expect(f.calls.at(-1)?.params.message).toBe("new answer");
        expect(f.read.flat()).toContain("late");
    });
}
it.each(["unknown", "missing"] as const)("does not continue when delivery is %s", async (after) => {
    const f = await run({ after, reply: () => [send("unexpected")] });
    expect(f.requests).toHaveLength(1);
    expect(f.read.flat()).not.toContain("late");
});
it("rejects the entire follow-up plan if it repeats an already delivered segment", async () => {
    const f = await run({ after: "ok", reply: () => [lookup, send("UNSENT_FIRST")] });
    expect(f.requests).toHaveLength(2);
    expect(f.calls.map((x) => x.function)).toEqual(["lookup", "send_message"]);
    expect(f.read.flat()).not.toContain("late");
});

for (const protocol of ["native", "json"] as const) {
    it(`confines the last decision to a visible reaction in ${protocol}`, async () => {
        const f = await run({ protocol, after: "ok", reply: () => [{ function: "reaction_create", params: { message_id: "late", emoji_id: 76 } }] });
        expect(f.calls.map((x) => x.function)).toEqual(["lookup", "send_message", "reaction_create"]);
        expect(f.read.flat()).toContain("late");
        expect(f.requests).toHaveLength(2);
    });
}
it.each(["foreign", "target", "lookup", "repeat"])("rejects %s after confirmed delivery", async (kind) => {
    const f = await run({
        after: "ok",
        reply: () => [
            kind === "foreign"
                ? { function: "reaction_create", params: { message_id: "foreign", emoji_id: 76 } }
                : kind === "target"
                  ? { function: "send_message", params: { target: "other", message: "no" } }
                  : kind === "lookup"
                    ? lookup
                    : send("UNSENT_FIRST"),
        ],
    });
    expect(f.calls.map((x) => x.function)).toEqual(["lookup", "send_message"]);
    expect(f.read.flat()).not.toContain("late");
});
