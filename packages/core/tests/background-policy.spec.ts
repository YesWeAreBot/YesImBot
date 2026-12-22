import { Schema } from "koishi";
import { afterEach, expect, it, vi } from "vitest";

import { AgentBehaviorConfigSchema } from "../src/agent/config";
import { StimulusScheduler } from "../src/agent/scheduler";
import { loggingStub } from "./helpers/yesimbot";

afterEach(() => vi.useRealTimers());

function setup(strategy = "skip", holdCompletion = false, backgroundTools = {}) {
    vi.useFakeTimers();
    const calls: any[] = [];
    let release!: () => void;
    const active = new Promise<void>((resolve) => (release = resolve));
    let releaseCompletion!: () => void;
    const completion = new Promise<void>((resolve) => (releaseCompletion = resolve));
    const scheduler = new StimulusScheduler(
        {
            debounce(fn: any, ms: number) {
                let timer: ReturnType<typeof setTimeout>;
                const task = (value: any) => {
                    clearTimeout(timer);
                    timer = setTimeout(() => void fn(value), ms);
                };
                task.dispose = () => clearTimeout(timer);
                return task;
            },
        } as any,
        { backgroundTools, debounceMs: 10, prioritizeMentions: true, newMessageStrategy: strategy, deferredProcessingTime: 100 } as any,
        async (stimulus: any) => {
            calls.push(stimulus);
            if (stimulus.id === "active") await active;
            if (holdCompletion && stimulus.id === "done") await completion;
        },
        loggingStub(),
    );
    return { scheduler, calls, release, releaseCompletion };
}

function stimulus(id: string, type = "user_message", channelCid = "bot:group") {
    return {
        id,
        type,
        channelCid,
        payload: { taskIds: [id] },
        session: { selfId: "bot", bot: { selfId: "bot" }, stripped: { atSelf: id === "mention" }, elements: [] },
    } as any;
}

it("preserves each original completion in FIFO order and ignores repeated submission of its payload", async () => {
    const f = setup();
    f.scheduler.schedule(stimulus("active"));
    await vi.advanceTimersByTimeAsync(10);
    const first = stimulus("one", "background_task_completion");
    f.scheduler.schedule(first);
    f.scheduler.schedule({ ...first });
    const second = stimulus("two", "background_task_completion");
    second.session.userId = "other-user";
    f.scheduler.schedule(second);
    f.release();
    await vi.advanceTimersByTimeAsync(20);
    expect(f.calls.map((s) => s.id)).toEqual(["active", "one", "two"]);
    expect(f.calls[1]).toBe(first);
    expect(f.calls[2]).toBe(second);
    expect(first.payload.taskIds).toEqual(["one"]);
    f.scheduler.dispose();
});

for (const strategy of ["immediate", "deferred"]) {
    it(`keeps user mentions and quiet-period work independent of completions under ${strategy}`, async () => {
        const f = setup(strategy);
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("mention"));
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        f.release();
        await vi.advanceTimersByTimeAsync(110);
        expect(f.calls.map((s) => s.id)).toEqual(strategy === "immediate" ? ["active", "mention", "done"] : ["active", "done", "mention"]);
        f.scheduler.dispose();
    });
}

it("does not overwrite a debounced mention and isolates bots", async () => {
    const f = setup();
    f.scheduler.schedule(stimulus("mention"));
    f.scheduler.schedule(stimulus("done", "background_task_completion"));
    f.scheduler.schedule(stimulus("other", "background_task_completion", "other-bot:group"));
    await vi.advanceTimersByTimeAsync(20);
    expect(f.calls.map((s) => s.id)).toEqual(["other", "mention", "done"]);
    f.scheduler.dispose();
});

it("bounds retained completion identifiers", async () => {
    const f = setup();
    f.scheduler.schedule(stimulus("active"));
    await vi.advanceTimersByTimeAsync(10);
    for (let i = 0; i < 140; i++) f.scheduler.schedule(stimulus(`task-${i}`, "background_task_completion"));
    f.release();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.calls.slice(1).map((s) => s.id)).toEqual(Array.from({ length: 128 }, (_, i) => `task-${i}`));
    f.scheduler.dispose();
});

it("runs a deferred user whose quiet period expires during completion processing before another completion", async () => {
    const f = setup("deferred", true);
    f.scheduler.schedule(stimulus("active"));
    await vi.advanceTimersByTimeAsync(10);
    f.scheduler.schedule(stimulus("mention"));
    f.scheduler.schedule(stimulus("done", "background_task_completion"));
    f.release();
    await vi.advanceTimersByTimeAsync(100);
    f.scheduler.schedule(stimulus("later", "background_task_completion"));
    f.releaseCompletion();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.calls.map((s) => s.id)).toEqual(["active", "done", "mention", "later"]);
    f.scheduler.dispose();
});

for (const action of ["cancel", "dispose"] as const) {
    it(`clears retained completions on ${action}`, async () => {
        const f = setup();
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        if (action === "cancel") f.scheduler.cancel("bot:group");
        else f.scheduler.dispose();
        f.release();
        await vi.advanceTimersByTimeAsync(1000);
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        f.scheduler.dispose();
    });
}

it("defaults background execution off and validates bounded configuration", () => {
    const config = AgentBehaviorConfigSchema({});
    expect(config.backgroundTools).toEqual({
        enabled: false,
        allowedTools: ["web_search", "fetch_webpage", "get_image_description"],
        maxConcurrent: 4,
        maxRetained: 128,
        completionQueueCapacity: 128,
        timeoutMs: 120000,
    });
    expect(() => AgentBehaviorConfigSchema({ backgroundTools: { completion: "stimulus", settlement: "task", willingness: { succeeded: 25 } } })).not.toThrow();
    for (const value of [0, 33, 1.5]) expect(() => AgentBehaviorConfigSchema({ backgroundTools: { maxConcurrent: value } })).toThrow(/./);
    for (const value of [999, 3600001, 1000.5]) expect(() => AgentBehaviorConfigSchema({ backgroundTools: { timeoutMs: value } })).toThrow(/./);
});

it("omits obsolete willingness inputs in the serialized configuration", () => {
    const schema = new Schema(JSON.parse(JSON.stringify(AgentBehaviorConfigSchema)));
    const background = schema.list.find((branch: any) => branch.dict?.backgroundTools).dict.backgroundTools;
    expect(background.dict.willingness).toBeUndefined();
    expect({ type: background.dict.allowedTools?.type, meta: background.dict.allowedTools?.meta }).toMatchObject({
        type: "any",
        meta: { role: "dynamic", extra: { name: "toolService.backgroundEligibleTools" } },
    });
});

it("limits per-channel completion backlog independently from task retention", async () => {
    const f = setup("skip", false, { maxRetained: 10, completionQueueCapacity: 1 });
    f.scheduler.schedule(stimulus("active"));
    await vi.advanceTimersByTimeAsync(10);
    f.scheduler.schedule(stimulus("first", "background_task_completion"));
    f.scheduler.schedule(stimulus("overflow", "background_task_completion"));
    f.release();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.calls.map((s) => s.id)).toEqual(["active", "first"]);
    f.scheduler.dispose();
});
