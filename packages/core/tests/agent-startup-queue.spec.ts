import { expect, it, vi } from "vitest";

import { AgentCore } from "../src/agent/agent-core";
import { SystemOneEvaluator } from "../src/agent/typesafe";
import { PromptService } from "../src/prompt/service";
import { prepareHistoryReset } from "../src/world/history-reset";
import { loggingStub } from "./helpers/yesimbot";

function fixture(pendingTriggerCapacity = 256) {
    const listeners = new Map<string, Function[]>();
    let finish!: () => void;
    const initialized = new Promise<void>((resolve) => {
        finish = resolve;
    });
    let allowed = true;
    let generation = 0;
    const command: any = {};
    for (const method of ["action", "option", "alias", "usage", "example", "subcommand"]) command[method] = () => command;
    const ctx: any = {
        on: (event: string, callback: Function) => {
            const list = listeners.get(event) ?? [];
            listeners.set(event, [...list, callback]);
            return () =>
                listeners.set(
                    event,
                    (listeners.get(event) ?? []).filter((item) => item !== callback),
                );
        },
        filter: () => allowed,
        model: { extend() {} },
        command: () => command,
        setInterval: () => () => {},
        database: { get: () => initialized.then(() => []), upsert: async () => {}, remove: async () => {} },
    };
    const core: any = new AgentCore(ctx, { pendingTriggerCapacity } as any, {
        logging: loggingStub(),
        world: {
            stimulusOwnerId: "owner",
            isChannelAllowed: () => true,
            l1_manager: {},
            l2_manager: { getHistoryGeneration: () => generation, watchHistory: () => () => {} },
        } as any,
        model: { useChatGroup: () => ({}) } as any,
        prompt: { registerTemplate() {}, registerSnippet() {} } as any,
        tool: {} as any,
        asset: {} as any,
        memory: {} as any,
    });
    const receive = core.receiveStimulus.bind(core);
    const received: string[] = [];
    core.receiveStimulus = (stimulus: any) => received.push(stimulus.session.messageId);
    core.willing.startDecayCycle = vi.fn<() => void>();
    const emit = (id: string, owner = "owner") => {
        for (const listener of listeners.get("agent/stimulus") ?? []) {
            listener({ type: "user_message", session: { platform: "qq", channelId: "g", selfId: "bot", messageId: id } }, owner);
        }
    };
    return {
        ctx,
        core,
        receive,
        finish,
        received,
        emit,
        listeners,
        disallow: () => {
            allowed = false;
        },
        clearHistory: () => {
            generation++;
        },
    };
}

it("replays stimuli received before and during startup only after reply rules initialize", async () => {
    const f = fixture();
    f.emit("before-start");
    const starting = f.core.start();
    f.emit("during-start");
    f.emit("foreign-instance", "another-owner");
    expect(f.received).toEqual([]);
    f.finish();
    await starting;
    f.emit("after-start");
    expect(f.received).toEqual(["before-start", "during-start", "after-start"]);
});

it("rechecks the plugin scope before replaying queued stimuli", async () => {
    const f = fixture();
    f.emit("revoked");
    const starting = f.core.start();
    f.disallow();
    f.finish();
    await starting;
    expect(f.received).toEqual([]);
});

it("does not replay startup stimuli after the plugin is disposed", async () => {
    const f = fixture();
    const starting = f.core.start();
    f.emit("old");
    for (const listener of f.listeners.get("dispose") ?? []) listener();
    f.finish();
    await starting;
    f.emit("late");
    expect(f.received).toEqual([]);
});

it("does not replay a queued stimulus after its conversation history is cleared", async () => {
    const f = fixture();
    f.emit("cleared");
    const starting = f.core.start();
    f.clearHistory();
    f.emit("current");
    f.finish();
    await starting;
    expect(f.received).toEqual(["current"]);
});

it("clears old startup stimuli, willingness and active assessments before awaiting reset", async () => {
    const f = fixture();
    f.emit("old");
    const turn = new AbortController();
    const assessment = new AbortController();
    f.core.activeTurns.set("channel", turn);
    f.core.pendingAssessments.set("channel", { controller: assessment, stimulus: { session: {} }, token: 0 });
    f.core.willing.willingnessScores.set("channel", 80);
    f.core.willing.participation.set("channel", { active: true });
    const reset = prepareHistoryReset(f.ctx as any, { type: "all" });
    expect(turn.signal.aborted).toBe(true);
    expect(assessment.signal.aborted).toBe(true);
    expect(f.core.willing.getCurrentWillingness("channel")).toBe(0);
    f.emit("during-reset");
    f.finish();
    await f.core.start();
    expect(f.received).toEqual([]);
    await reset.ready;
    await reset.finish();
    f.emit("fresh");
    expect(f.received).toEqual(["during-reset", "fresh"]);
});

it("keeps overlapping resets fenced until the last reset finishes", async () => {
    const f = fixture();
    f.finish();
    await f.core.start();
    const scope = { type: "all" } as const;
    const first = prepareHistoryReset(f.ctx as any, scope);
    const second = prepareHistoryReset(f.ctx as any, scope);
    await first.finish();
    f.emit("still-clearing");
    expect(f.received).toEqual([]);
    await second.finish();
    f.emit("after-both");
    expect(f.received).toEqual(["still-clearing", "after-both"]);
});

for (const outcome of ["success", "failure"] as const)
    it(`does not schedule an old semantic assessment after clear and late ${outcome}`, async () => {
        const f = fixture();
        f.core.receiveStimulus = f.receive;
        f.core.worldState.isBotMuted = () => false;
        f.core.config.systemOne = { mode: "adjust", evaluationModel: { providerName: "p", modelId: "m" } };
        const scheduled = vi.fn<() => void>();
        f.core.processStimulus = scheduled;
        let resolve!: (value: number) => void;
        let reject!: (error: Error) => void;
        const evaluator = vi.spyOn(SystemOneEvaluator.prototype, "evaluate").mockImplementation(
            () =>
                new Promise((r, j) => {
                    resolve = r;
                    reject = j;
                }),
        );
        try {
            f.finish();
            await f.core.start();
            f.emit("old-assessment");
            expect(evaluator).toHaveBeenCalledOnce();
            const reset = prepareHistoryReset(f.ctx as any, { type: "all" });
            await reset.finish();
            if (outcome === "success") resolve(1);
            else reject(new Error("late upstream failure"));
            for (let i = 0; i < 8; i++) await Promise.resolve();
            expect(scheduled).not.toHaveBeenCalled();
        } finally {
            evaluator.mockRestore();
        }
    });

for (const lateOutcome of ["success", "failure"] as const)
    it(`releases a stuck old processor and preserves fresh work before its late ${lateOutcome}`, async () => {
        vi.useFakeTimers();
        const f = fixture();
        f.core.receiveStimulus = f.receive;
        f.core.config.debounceMs = 1;
        f.core.config.newMessageStrategy = "skip";
        f.ctx.debounce = ((callback: Function, delay: number) => {
            let timer: ReturnType<typeof setTimeout>;
            const run: any = (value: unknown) => {
                clearTimeout(timer);
                timer = setTimeout(() => void callback(value), delay);
            };
            run.dispose = () => clearTimeout(timer);
            return run;
        }) as any;
        f.core.worldState.isBotMuted = () => false;
        f.core.willing.shouldReply = () => ({ decision: true, probability: 1 });
        f.core.willing.handlePreReply = () => {};
        let releaseOld!: () => void;
        const remote = new Promise<void>((resolve, reject) => {
            releaseOld = lateOutcome === "success" ? resolve : () => reject(new Error("late transport failure"));
        });
        const started: string[] = [];
        let staleWrites = 0;
        const { assertReplyTurn } = await import("../src/agent/reply-turn");
        f.core.processor.runCycle = async (stimulus: any) => {
            started.push(stimulus.session.messageId);
            if (started.length === 1) {
                await remote; // Deliberately ignores cancellation, as a broken transport might.
                assertReplyTurn();
                staleWrites++;
            }
            return false;
        };
        const emit = (messageId: string) => {
            for (const listener of f.listeners.get("agent/stimulus") ?? []) listener({ type: "user_message", session: schedulerSession(messageId) }, "owner");
        };
        try {
            f.finish();
            await f.core.start();
            emit("old");
            await vi.advanceTimersByTimeAsync(2);
            expect(started).toEqual(["old"]);
            const reset = prepareHistoryReset(f.ctx as any, { type: "all" });
            f.clearHistory();
            emit("fresh");
            await reset.ready;
            await reset.finish();
            await vi.advanceTimersByTimeAsync(2);
            expect(started).toEqual(["old", "fresh"]);
            releaseOld();
            await vi.advanceTimersByTimeAsync(1);
            expect(staleWrites).toBe(0);
        } finally {
            releaseOld();
            f.core.scheduler.dispose();
            vi.useRealTimers();
        }
    });

function schedulerSession(messageId: string) {
    return { platform: "qq", channelId: "g", selfId: "bot", messageId, bot: { platform: "qq", selfId: "bot" } };
}

it.each(["completed", "explicit_silence", "failed", "reminder_invalidated"])(
    "returns scheduled turn result without settling user willingness: %s",
    async (outcome) => {
        const f = fixture();
        f.core.receiveStimulus = f.receive;
        f.core.worldState.isBotMuted = () => false;
        const before = vi.fn<() => void>(),
            after = vi.fn<() => void>();
        f.core.willing.handlePreReply = before;
        f.core.willing.handlePostReply = after;
        const run = vi.fn<(s: unknown, report: (status: string) => void) => Promise<boolean>>(async (_s, report) => {
            report(outcome);
            return outcome === "completed";
        });
        f.core.processor.runCycle = run;
        f.finish();
        await f.core.start();
        const accept = vi.fn<() => void>(),
            finish = vi.fn<(status: string) => void>();
        for (const listener of f.listeners.get("agent/stimulus") ?? [])
            listener(
                {
                    type: "scheduled_task",
                    session: { platform: "qq", channelId: "g", selfId: "bot", userId: "u", elements: [], bot: { selfId: "bot" } },
                    payload: { taskId: "1" },
                    receipt: { accept, current: async () => outcome !== "reminder_invalidated", finish },
                },
                "owner",
            );
        expect(accept).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(outcome === "failed" ? "model_decision_failed" : outcome));
        expect(run).toHaveBeenCalledTimes(outcome === "reminder_invalidated" ? 0 : 1);
        expect(before).not.toHaveBeenCalled();
        expect(after).not.toHaveBeenCalled();
    },
);

it("limits startup triggers and frees slots on targeted reset", async () => {
    const f = fixture(2);
    f.emit("one");
    f.emit("two");
    f.emit("overflow");
    expect(f.core.bufferedStimuli.size).toBe(2);
    const reset = prepareHistoryReset(f.ctx, { platform: "qq", channelId: "g" });
    f.emit("after");
    await reset.finish();
    f.finish();
    await f.core.start();
    expect(f.received).toEqual(["after"]);
});

it("keeps independent completions through a reset and releases rejected tokens once", async () => {
    const f = fixture(3);
    const released: object[] = [];
    f.core.toolService.background = { acceptCompletion: () => true, releaseCompletion: (_: unknown, token: object) => released.push(token) };
    const reset = prepareHistoryReset(f.ctx, { type: "all" });
    const complete = (id: string, payload: object) => {
        for (const listener of f.listeners.get("agent/stimulus") ?? [])
            listener({ type: "background_task_completion", session: { platform: "qq", channelId: "g", selfId: "bot", messageId: id }, payload }, "owner");
    };
    const a = {},
        b = {},
        c = {};
    f.emit("old");
    complete("a", a);
    complete("b", b);
    complete("duplicate", a);
    complete("overflow", c);
    f.emit("latest");
    expect(released).toHaveLength(1);
    expect(released[0]).toBe(c);
    f.finish();
    await f.core.start();
    expect(f.received).toEqual([]);
    await reset.finish();
    expect(f.received).toEqual(["a", "b", "latest"]);
    expect(f.core.bufferedStimuli.size).toBe(0);
});

it("releases buffered completions on dispose even during reset", async () => {
    const f = fixture();
    const releaseCompletion = vi.fn();
    f.core.toolService.background = { acceptCompletion: () => true, releaseCompletion };
    const reset = prepareHistoryReset(f.ctx, { type: "all" });
    for (const listener of f.listeners.get("agent/stimulus") ?? [])
        listener({ type: "background_task_completion", session: { platform: "qq", channelId: "g", selfId: "bot" }, payload: {} }, "owner");
    for (const listener of f.listeners.get("dispose") ?? []) listener();
    await reset.finish();
    expect(releaseCompletion).toHaveBeenCalledTimes(1);
});

it.each([
    ["read", ""],
    ["late", "B"],
    ["delay-only", "A"],
    ["dedupe-off", "A"],
    ["muted", ""],
    ["failed", "A"],
    ["partial", "A"],
    ["exhausted", "A"],
    ["weight", "B"],
    ["low", ""],
    ["quote", "B"],
    ["other-quote", ""],
    ["no-trigger", ""],
    ["skip", ""],
] as const)("settles a busy user turn through AgentCore, rendering and action execution: %s", async (mode, expected) => {
    vi.useFakeTimers();
    const f = fixture();
    const { core } = f;
    const threshold = ["weight", "low", "quote", "other-quote", "no-trigger"].includes(mode);
    const starts: string[][] = [];
    const requests: string[] = [];
    const history: any[] = [];
    let deliveries = 0;
    const emit = (id: string, atSelf = false, quote?: string) => {
        const userId = `sender-${id}`;
        const session = { ...schedulerSession(id), userId, elements: [], stripped: { atSelf }, ...(quote ? { quote: { user: { id: quote } } } : {}) };
        history.push({ type: "message", id, content: `body-${id}`, sender: { id: userId }, elements: [], timestamp: new Date(), is_message: true });
        for (const handler of f.listeners.get("agent/stimulus") ?? []) handler({ type: "user_message", session, payload: { messageIds: [id] } }, "owner");
    };
    try {
        core.receiveStimulus = f.receive;
        Object.assign(core.config, {
            heartbeat: 2,
            streamAction: false,
            debounceMs: 2,
            newMessageStrategy: mode === "skip" ? "skip" : "immediate",
            prioritizeMentions: true,
            busyFollowUp: mode === "delay-only" ? { delayMs: 2 } : { dedupeRead: mode !== "dedupe-off", ...(threshold ? { minWeight: 10 } : {}) },
            systemTemplate: "test",
            userTemplate: "{{#WORLD_STATE}}{{> agent.partial.world_state}}{{/WORLD_STATE}}",
            contextInputBudgetTokens: 0,
        });
        f.ctx.debounce = (fn: (value: unknown) => void, delay: number) => {
            let timer: ReturnType<typeof setTimeout>;
            return Object.assign(
                (value: unknown) => {
                    clearTimeout(timer);
                    timer = setTimeout(() => fn(value), delay);
                },
                { dispose: () => clearTimeout(timer) },
            );
        };
        core.worldState.isBotMuted = () => false;
        core.willing.shouldReply = ({ messageId }: any) => ({
            decision: messageId === "start" || (messageId === "B" && mode !== "no-trigger"),
            probability: 0,
            messageGain: messageId === "C" ? 9 : 2,
        });
        core.willing.handlePreReply = core.willing.handlePostReply = () => {};
        core.promptService = core.processor.promptService = new PromptService(f.ctx, {} as any, loggingStub());
        Object.assign(core.worldState.l1_manager, {
            recordHeartbeat: async () => {},
            recordThought: async () => {},
            recordAction: async () => "action",
            recordObservation: async () => {},
        });
        core.contextBuilder.build = async (s: any) => {
            starts.push([s.session.messageId, s.session.userId, ...s.payload.messageIds]);
            return {
                toolSchemas: [],
                memoryBlocks: [],
                worldState: {
                    channel: { platform: "qq", id: "g" },
                    self: { id: "bot" },
                    l1_working_memory: { processed_events: [], new_events: [...history] },
                },
            };
        };
        core.contextBuilder.buildMultimodalUserMessage = async (text: string) => text;
        core.modelSwitcher.chat = async ({ messages }: any) => {
            requests.push(messages[1].content);
            const index = requests.length;
            if (index === 1 && !threshold) emit("A", true);
            if (index === 2 && mode === "failed") return { text: "not a valid plan" };
            const actions = index === 2 && mode !== "exhausted" ? [{ function: "send_message", params: { message: "hello" } }] : [];
            return { text: JSON.stringify({ thoughts: {}, actions, request_heartbeat: index === 1 || (index === 2 && mode === "exhausted") }) };
        };
        core.toolService.getTool = () => ({ parameters: () => ({}) });
        core.toolService.invoke = async () => {
            deliveries++;
            if (mode === "muted") core.worldState.isBotMuted = () => true;
            if (mode === "weight" || mode === "no-trigger") emit("C");
            if (threshold || ["late", "delay-only", "dedupe-off", "muted", "skip"].includes(mode))
                emit("B", false, mode === "quote" ? "bot" : mode === "other-quote" ? "other" : undefined);
            return { status: mode === "partial" ? "error" : "success", metadata: { delivery: { messageIds: ["sent"] } } };
        };
        f.finish();
        await core.start();
        emit("start");
        await vi.advanceTimersByTimeAsync(25);
        const first = ["start", "sender-start", "start"];
        expect(starts.slice(0, 2)).toEqual([first, first]);
        expect(requests[1].includes("body-A")).toBe(!threshold);
        expect(requests[1]).not.toContain("body-B");
        expect(deliveries).toBe(mode === "failed" || mode === "exhausted" ? 0 : 1);
        expect(starts.slice(2)).toEqual(expected ? [[expected, `sender-${expected}`, expected]] : []);
        const targets = requests.slice(2).map((text) => {
            const focus = text.split("<conversation_focus>")[1]?.split("</conversation_focus>")[0];
            const { targetUserId, triggerMessageIds } = JSON.parse(focus ?? "{}");
            return { targetUserId, triggerMessageIds };
        });
        expect(targets).toEqual(expected ? [{ targetUserId: `sender-${expected}`, triggerMessageIds: [expected] }] : []);
    } finally {
        core.scheduler.dispose();
        vi.useRealTimers();
    }
});
