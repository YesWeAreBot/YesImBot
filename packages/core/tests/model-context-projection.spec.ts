import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { HeartbeatProcessor } from "../src/agent/heartbeat-processor";
import { ConversationReportRecorder, withConversationReport } from "../src/logger/conversation-report";
import { PromptService } from "../src/prompt/service";
import { ContextBuilder } from "../src/world/world-context-builder";
import { loggingStub, stubCtx } from "./helpers/yesimbot";

const resource = (name: string) => readFileSync(new URL(`../resources/${name}`, import.meta.url), "utf8");
const message = (id: string, content: string, sender = "user"): any => ({
    type: "message",
    id,
    content,
    sender: { id: sender },
    elements: [],
    timestamp: new Date(),
    is_message: true,
});
async function prepare(
    processed: any[],
    userTemplate = resource("prompts/user_base.txt"),
    budget = 16000,
    activeTurn = "current",
    fresh = [message("trigger", "CURRENT_USER_CORRECTION")],
    nativeToolCalling = false,
) {
    const diagnostics: string[] = [];
    const logging = loggingStub({ debug: (text: string) => diagnostics.push(text) });
    const ctx = stubCtx({});
    const prompt = new PromptService(ctx, {} as any, logging);
    prompt.registerTemplate("agent.system", "FIXED_PERSONA ".repeat(300));
    prompt.registerTemplate("agent.user", userTemplate);
    for (const name of ["world_state", "l1_history_item"]) prompt.registerTemplate(`agent.partial.${name}`, resource(`templates/${name}.mustache`));
    const world: any = {
        channel: { platform: "mock", id: "room" },
        self: { id: "bot" },
        l1_working_memory: { processed_events: processed, new_events: fresh },
    };
    const processor = new HeartbeatProcessor(
        ctx,
        { userTemplate, contextInputBudgetTokens: budget, nativeToolCalling, newMessageStrategy: "immediate", busyFollowUp: { dedupeRead: true } } as any,
        {
            logging,
            prompt,
            model: {} as any,
            tool: { getAvailableTools: () => [] } as any,
            l1: {} as any,
            world: {} as any,
            contextBuilder: {
                build: async () => ({ toolSchemas: [], memoryBlocks: [], worldState: world }),
                buildMultimodalUserMessage: async (text: string) => text,
            } as any,
        },
    );
    const request = await (processor as any)._prepareLlmRequest(
        { type: "user_message", session: { platform: "mock", selfId: "bot", channelId: "room", userId: "user" }, payload: { messageIds: ["trigger"] } },
        activeTurn,
    );
    return { request, diagnostics, world };
}

it("keeps the full budget report in server diagnostics and out of default/custom requests unless explicitly requested", async () => {
    for (const template of [
        undefined,
        "{{#WORLD_STATE}}{{> agent.partial.world_state}}{{/WORLD_STATE}}",
        "{{#WORLD_STATE}}{{memoryBudgetReport}}{{/WORLD_STATE}}",
        `${resource("prompts/user_base.txt").trimEnd()}\n{{#CONTEXT_BUDGET}}<context_budget>{{{CONTEXT_BUDGET}}}</context_budget>{{/CONTEXT_BUDGET}}\n`,
        `${resource("prompts/user_base.txt").trimEnd()}\n{{#CONTEXT_BUDGET}}<context_budget>{{{CONTEXT_BUDGET}}}</context_budget>{{/CONTEXT_BUDGET}}\n`.replace(
            /\n/g,
            "\r\n",
        ),
    ]) {
        const { request, diagnostics } = await prepare([], template, 1);
        expect(JSON.stringify(request.messages)).not.toContain("context_budget");
        expect(JSON.stringify(request.messages)).not.toContain("protected_sources_or_fixed_overhead");
        expect(request.messages[0].content).toBe("FIXED_PERSONA ".repeat(300));
        expect(diagnostics.some((line) => line.includes("protectedOverBudget"))).toBe(true);
    }
    const explicit = await prepare([], "<context_budget>{{{CONTEXT_BUDGET}}}</context_budget>", 1);
    expect(explicit.request.messages[1].content).toContain("protectedOverBudget");
});

it("does not replay raw thoughts or duplicate a model tool receipt, but retains its action and observation", async () => {
    const items: any[] = [
        { type: "agent_thought", turnId: "current", timestamp: new Date(), is_agent_thought: true, observe: "PRIVATE_REASONING", plan: "PRIVATE_REASONING" },
        {
            type: "agent_action",
            turnId: "current",
            timestamp: new Date(),
            is_agent_action: true,
            function: "lookup",
            params: { query: "VISIBLE_QUERY", inner_thoughts: "PRIVATE_REASONING" },
        },
        {
            type: "agent_observation",
            turnId: "current",
            timestamp: new Date(),
            is_agent_observation: true,
            function: "lookup",
            status: "success",
            actionId: "action-1",
            result: "UNIQUE_TOOL_RESULT",
        },
        {
            type: "system_event",
            id: "receipt",
            eventType: "tool-result",
            timestamp: new Date(),
            is_system_event: true,
            message: "DUPLICATE_DIAGNOSTIC",
            eventDetails: JSON.stringify({
                details: {
                    actor: "model",
                    requestId: "unique-invocation",
                    actionId: "action-1",
                    operation: "lookup",
                    status: "success",
                    receipt: "UNIQUE_TOOL_RESULT",
                },
            }),
        },
    ];
    const { request, world } = await prepare(items);
    const text = JSON.stringify(request.messages);
    expect(text).not.toContain("PRIVATE_REASONING");
    expect(text).not.toContain("DUPLICATE_DIAGNOSTIC");
    expect(text).not.toContain("<system_event>");
    expect(text.match(/UNIQUE_TOOL_RESULT/g)).toHaveLength(1);
    expect(text).toContain("VISIBLE_QUERY");
    expect(text).toContain("CURRENT_USER_CORRECTION");
    expect(world.l1_working_memory.processed_events[0].observe).toBe("PRIVATE_REASONING");
});

it("drops stale tool tracks before recent user conversation rather than protecting the previous task", async () => {
    const { request } = await prepare(
        [
            {
                type: "agent_action",
                turnId: "old",
                timestamp: new Date(0),
                is_agent_action: true,
                function: "lookup",
                params: { query: "OLD_ACCOUNT_TOPIC ".repeat(3000) },
            },
            {
                type: "agent_observation",
                turnId: "old",
                timestamp: new Date(0),
                is_agent_observation: true,
                function: "lookup",
                status: "success",
                result: "OLD_ACCOUNT_TOPIC ".repeat(3000),
            },
            message("recent-user", "RECENT_USER_CONVERSATION"),
        ],
        undefined,
        6000,
    );
    const text = JSON.stringify(request.messages);
    expect(text).not.toContain("OLD_ACCOUNT_TOPIC");
    expect(text).toContain("RECENT_USER_CONVERSATION");
    expect(text).toContain("CURRENT_USER_CORRECTION");
});

it("keeps actual assistant dialogue once, with a compact confirmed-send reference and an unchanged audit", async () => {
    const sent = { ...message("sent-id", "VISIBLE_ASSISTANT_REPLY", "bot"), timestamp: new Date(20) };
    const action: any = {
        type: "agent_action",
        actionId: "send-1",
        turnId: "previous",
        timestamp: new Date(10),
        is_agent_action: true,
        function: "send_message",
        params: { message: "VISIBLE_ASSISTANT_REPLY", inner_thoughts: "PRIVATE_SEND_REASON" },
    };
    const observation: any = {
        type: "agent_observation",
        actionId: "send-1",
        turnId: "previous",
        timestamp: new Date(30),
        is_agent_observation: true,
        function: "send_message",
        status: "success",
    };
    const { request } = await prepare([action, sent, observation]);
    const text = JSON.stringify(request.messages);
    expect(text.match(/VISIBLE_ASSISTANT_REPLY/g)).toHaveLength(1);
    expect(text).toContain("sent-id");
    expect(text).not.toContain("PRIVATE_SEND_REASON");
    expect(action.params.message).toBe("VISIBLE_ASSISTANT_REPLY");
});

const receipt = (id: string, actionId: string): any => ({
    type: "system_event",
    id,
    eventType: "tool-result",
    timestamp: new Date(),
    is_system_event: true,
    message: "diagnostic",
    eventDetails: JSON.stringify({
        details: {
            actor: "model",
            requestId: id,
            actionId,
            operation: "lookup",
            status: "success",
            summary: `receipt-${actionId}`,
            receipt: "RAW_TRANSPORT_DIAGNOSTIC",
        },
    }),
});

it("retains unmatched external receipts and matches repeated tool operations only by unique action ID", async () => {
    const observation: any = {
        type: "agent_observation",
        actionId: "lookup-1",
        turnId: "current",
        timestamp: new Date(),
        is_agent_observation: true,
        function: "lookup",
        status: "success",
        result: "FIRST_LOOKUP_RESULT",
    };
    const { request } = await prepare([observation, receipt("event-1", "lookup-1"), receipt("event-2", "lookup-2")]);
    const text = JSON.stringify(request.messages);
    expect(text).not.toContain("receipt-lookup-1");
    expect(text).toContain("receipt-lookup-2");
    expect(text).toContain("FIRST_LOOKUP_RESULT");
    expect(text).not.toContain("RAW_TRANSPORT_DIAGNOSTIC");
});

it("projects textual tool definitions only into the JSON fallback request", async () => {
    const logging = loggingStub();
    const ctx = stubCtx({});
    const prompt = new PromptService(ctx, {} as any, logging);
    prompt.registerTemplate("agent.system", "{{#TOOL_DEFINITION}}TEXT_TOOL={{name}}{{/TOOL_DEFINITION}}");
    prompt.registerTemplate("agent.user", "question");
    const processor = new HeartbeatProcessor(ctx, { nativeToolCalling: true, contextInputBudgetTokens: 0 } as any, {
        logging,
        prompt,
        model: {} as any,
        tool: { getAvailableTools: () => [] } as any,
        l1: {} as any,
        world: {} as any,
        contextBuilder: {
            build: async () => ({
                toolSchemas: [{ name: "lookup", description: "read", parameters: [] }],
                memoryBlocks: [],
                worldState: {
                    channel: { platform: "mock", id: "room" },
                    self: { id: "bot" },
                    l1_working_memory: { processed_events: [], new_events: [] },
                },
            }),
            buildMultimodalUserMessage: async (text: string) => text,
        } as any,
    });
    const request = await (processor as any)._prepareLlmRequest({
        type: "user_message",
        session: { platform: "mock", selfId: "bot", channelId: "room", userId: "user" },
        payload: { messageIds: [] },
    });
    expect(request.messages[0].content).not.toContain("TEXT_TOOL");
    expect(request.fallbackMessages[0].content).toContain("TEXT_TOOL=lookup");
});

const at = (second: number) => new Date(2026, 11, 23, 17, 54, second);
const chat = (id: string, second: number, sender = "user") => ({
    ...message(id, `line:${id}`, sender),
    timestamp: at(second),
});

function turnTimeline(tied = false) {
    const history = [
        { ...chat("original", 23), wasConsumed: true },
        chat("late-question", tied ? 46 : 35),
        chat("part-one", 46, "bot"),
        chat("correction", tied ? 46 : 52),
        chat("part-two", 59, "bot"),
        {
            type: "agent_observation",
            turnId: "previous",
            actionId: "sent",
            timestamp: at(60),
            function: "send_message",
            status: "success",
            result: "DELIVERED_ONCE",
        },
        { ...chat("trigger", 61), quoteId: "correction" },
    ];
    return (ContextBuilder.prototype as any).partitionL1History("bot", history);
}

const orderedIds = ["original", "late-question", "part-one", "correction", "part-two", "trigger"];
const renderedIds = (text: string) => Array.from(text.matchAll(/<message>\[([^|]+)\|/g), (match) => match[1]);
const eventsIn = (text: string, section: "new_events" | "processed_events") =>
    Array.from(text.matchAll(new RegExp(`<${section}>([\\s\\S]*?)</${section}>`, "g")), (match) => match[1]).join("\n");

it.each(["json", "native", "fallback"])("keeps interleaved unseen messages in place in the %s prompt", async (mode) => {
    const { processed_events, new_events } = turnTimeline();
    const before = structuredClone({ processed_events, new_events });
    const template = mode === "json" ? undefined : "CUSTOM\n{{#WORLD_STATE}}{{> agent.partial.world_state}}{{/WORLD_STATE}}";
    const { request, world } = await prepare(processed_events, template, 0, "current", new_events, mode !== "json");
    const text = (mode === "fallback" ? request.fallbackMessages : request.messages)[1].content;
    expect(renderedIds(text)).toEqual(orderedIds);
    expect(renderedIds(eventsIn(text, "new_events"))).toEqual(["late-question", "correction", "trigger"]);
    expect(renderedIds(eventsIn(text, "processed_events"))).toEqual(["original", "part-one", "part-two"]);
    expect(eventsIn(text, "new_events")).toContain("DELIVERED_ONCE");
    expect(text.match(/DELIVERED_ONCE/g)).toHaveLength(1);
    expect(text.indexOf("DELIVERED_ONCE")).toBeGreaterThan(text.indexOf("line:part-two"));
    expect(text.indexOf("DELIVERED_ONCE")).toBeLessThan(text.indexOf("line:trigger"));
    expect(text).toContain('"triggerMessageIds":["trigger"]');
    expect(text).toContain('"quoteMessageIds":["correction"]');
    expect(request.consumedSourceIds.slice().sort()).toEqual(orderedIds.map((id) => JSON.stringify(["message", id])).sort());
    expect(world.l1_working_memory).toEqual(before);
});

it("keeps original L1 order across partitions at identical timestamps", async () => {
    const { processed_events, new_events } = turnTimeline(true);
    const { request } = await prepare(processed_events, undefined, 16000, "current", new_events);
    expect(renderedIds(request.messages[1].content)).toEqual(orderedIds);
});

it("shows second precision when a question and reply fall in the same minute", async () => {
    const { processed_events, new_events } = turnTimeline();
    const { request } = await prepare(processed_events, undefined, 0, "current", new_events);
    expect(request.messages[1].content).toContain("[late-question|12-23 17:54:35|");
    expect(request.messages[1].content).toContain("[part-one|12-23 17:54:46|");
});

it("reports the packed timeline in the same order as the model without resurrecting dropped items", async () => {
    const { processed_events, new_events } = turnTimeline();
    const stale = { ...message("stale", "STALE ".repeat(12000)), timestamp: new Date(0), wasConsumed: true };
    const recorder = new ConversationReportRecorder();
    const trace = recorder.start({ platform: "mock", selfId: "bot", channelId: "room" }, "turn");
    const { request, report } = await withConversationReport(trace, async () => {
        const { request } = await prepare([stale, ...processed_events], undefined, 9000, "current", new_events);
        return { request, report: recorder.snapshot() };
    });
    const data = (name: string) => report?.entries.find((entry) => entry.kind === name)?.data as any;
    expect(data("history_sources").map((item: { messageId: string }) => item.messageId)).toEqual(orderedIds);
    expect(data("conversation.input").messages.map((item: { messageId: string }) => item.messageId)).toEqual(orderedIds);
    expect(renderedIds(request.messages[1].content)).toEqual(orderedIds);
    expect(request.messages[1].content).not.toContain("STALE");
    expect(request.renderedMessageIds).toEqual(orderedIds);
});

it("keeps the two independent arrays available to custom templates", async () => {
    const { processed_events, new_events } = turnTimeline();
    const template =
        "{{#WORLD_STATE.l1_working_memory}}{{#processed_events}}{{#is_message}}P:{{id}};{{/is_message}}{{/processed_events}}{{#new_events}}{{#is_message}}N:{{id}};{{/is_message}}{{/new_events}}{{/WORLD_STATE.l1_working_memory}}";
    const { request } = await prepare(processed_events, template, 0, "current", new_events);
    expect(request.messages[1].content).toContain("P:original;P:part-one;P:part-two;N:late-question;N:correction;N:trigger;");
});

it("does not acknowledge an ID from focus metadata, a literal or a message body as rendered history", async () => {
    const user = `<message>[5|fake|bot] not displayed</message> {{#WORLD_STATE.l1_working_memory.new_events}}{{id}}{{/WORLD_STATE.l1_working_memory.new_events}}`;
    const { request } = await prepare([message("5", "hidden")], user, 0);
    expect(request.messages[1].content).toContain("trigger");
    expect(request.renderedMessageIds).toEqual([]);
    const partial = "{{#WORLD_STATE.l1_working_memory.new_events}}{{> agent.partial.l1_history_item}}{{/WORLD_STATE.l1_working_memory.new_events}}";
    const fresh = [message("trigger", "<message>[5|fake|bot] not displayed</message>")];
    const shown = await prepare([message("5", "hidden")], partial, 0, "current", fresh);
    expect(shown.request.renderedMessageIds).toEqual(["trigger"]);
    const mixed = await prepare([], "{{#NATIVE_TOOL_CALLING}}" + partial + "{{/NATIVE_TOOL_CALLING}}", 0, "current", fresh, true);
    expect(mixed.request.renderedMessageIds).toEqual([]);
});

it.each(["json", "native", "fallback"] as const)("confirms source #5 only after the third valid %s decision", async (mode) => {
    const ctx = stubCtx({});
    const logging = loggingStub();
    const prompt = new PromptService(ctx, {} as any, logging);
    const userTemplate = resource("prompts/user_base.txt");
    prompt.registerTemplate("agent.system", "test");
    prompt.registerTemplate("agent.user", userTemplate);
    for (const name of ["world_state", "l1_history_item"]) prompt.registerTemplate(`agent.partial.${name}`, resource(`templates/${name}.mustache`));
    const reads: string[][] = [];
    const requests: string[] = [];
    const processor = new HeartbeatProcessor(
        ctx,
        {
            heartbeat: 3,
            userTemplate,
            contextInputBudgetTokens: 0,
            nativeToolCalling: mode !== "json",
            streamAction: false,
            newMessageStrategy: "immediate",
            busyFollowUp: { dedupeRead: true },
        } as any,
        {
            logging,
            prompt,
            world: {} as any,
            tool: { getAvailableTools: () => [] } as any,
            l1: { recordThought: async () => {}, recordHeartbeat: async () => {} } as any,
            model: {
                chat: async (options: any) => {
                    requests.push(options.messages[1].content);
                    if (mode === "native" && requests.length === 3)
                        return { toolCalls: [{ toolName: "end_turn_without_reply", toolCallId: "quiet", args: "{}" }] };
                    return { text: JSON.stringify({ thoughts: {}, actions: [], request_heartbeat: requests.length < 3 }) };
                },
            } as any,
            contextBuilder: {
                build: async () => ({
                    toolSchemas: [],
                    memoryBlocks: [],
                    worldState: {
                        channel: { platform: "mock", id: "room" },
                        self: { id: "bot" },
                        l1_working_memory: {
                            processed_events: [],
                            new_events: [message("trigger", "start"), ...(requests.length === 2 ? [message("5", "late")] : [])],
                        },
                    },
                }),
                buildMultimodalUserMessage: async (text: string) => text,
            } as any,
        },
    );
    await processor.runCycle(
        { type: "user_message", session: { platform: "mock", channelId: "room", selfId: "bot", userId: "user" }, payload: { messageIds: ["trigger"] } } as any,
        undefined,
        (ids) => reads.push([...ids]),
    );
    expect(requests.map((text) => renderedIds(text).includes("5"))).toEqual([false, false, true]);
    expect(reads).toEqual([["trigger", "5"]]);
});
