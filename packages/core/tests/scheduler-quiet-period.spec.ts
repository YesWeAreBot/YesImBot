import { afterEach, expect, it, vi } from "vitest";

import { StimulusScheduler } from "../src/agent/scheduler";
import { loggingStub } from "./helpers/yesimbot";

afterEach(() => vi.useRealTimers());

function setup(options = {}) {
    const observe = vi.fn<(s: any, stage: string, reason?: string) => void>();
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
        { debounceMs: 10, prioritizeMentions: true, newMessageStrategy: "deferred", deferredProcessingTime: 100, ...options } as any,
        async (stimulus: any) => {
            calls.push(stimulus);
            if (stimulus.id === "active") await active;
            if (stimulus.id === "done") await completion;
        },
        loggingStub(),
        observe,
    );
    return { observe, scheduler, calls, release, releaseCompletion };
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

it.each([false, true])("restarts the full quiet period after traffic during a completion (scheduled: %s)", async (scheduleMessage) => {
    const f = setup();
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("mention"));
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        f.release();
        // The original quiet period expires while the completion still owns the channel.
        await vi.advanceTimersByTimeAsync(100);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done"]);
        f.scheduler.noteUserMessage("bot:group");
        if (scheduleMessage) f.scheduler.schedule(stimulus("new-user"));
        await vi.advanceTimersByTimeAsync(40);
        f.releaseCompletion();
        await vi.advanceTimersByTimeAsync(59);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done", "mention"]);
    } finally {
        f.release();
        f.releaseCompletion();
        f.scheduler.dispose();
    }
});

it("retains each due reminder while busy and prevents user debounce from replacing them", async () => {
    const f = setup();
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("reminder-1", "scheduled_task"));
        f.scheduler.schedule(stimulus("reminder-2", "scheduled_task"));
        f.scheduler.schedule(stimulus("new-user"));
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        f.release();
        await vi.advanceTimersByTimeAsync(100);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "reminder-1", "reminder-2", "new-user"]);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["cancel", "dispose"] as const)("clears pending reminder stimuli on %s", async (action) => {
    const f = setup();
    f.scheduler.schedule(stimulus("active"));
    await vi.advanceTimersByTimeAsync(10);
    f.scheduler.schedule(stimulus("reminder", "scheduled_task"));
    if (action === "cancel") f.scheduler.cancel("bot:group");
    else f.scheduler.dispose();
    f.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(f.calls.map((s) => s.id)).toEqual(["active"]);
    f.scheduler.dispose();
});

it("bounds deferred conversations, accepts replacements at capacity and releases cancelled slots", async () => {
    const f = setup({ deferredQueueCapacity: 1 });
    try {
        for (const key of ["a", "b"]) f.scheduler.schedule(stimulus("active", "user_message", key));
        await vi.advanceTimersByTimeAsync(10);
        const send = (id: string, key: string) => f.scheduler.schedule(stimulus(id, "user_message", key));
        send("first", "a");
        send("mention", "a");
        send("late", "a");
        const blocked = stimulus("blocked", "user_message", "b");
        f.scheduler.schedule(blocked);
        expect(f.observe).toHaveBeenCalledWith(blocked, "skipped", "deferred_queue_full");
        expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({ id: "late" }), "skipped", "mention_priority");
        f.scheduler.cancel("a", "muted");
        send("accepted", "b");
        f.release();
        await vi.advanceTimersByTimeAsync(110);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "active", "accepted"]);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});
it("expires during a stalled reply and does not let quiet-period resets extend the deadline", async () => {
    const f = setup({ deferredMaxWaitSeconds: 1 });
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        const old = stimulus("old");
        f.scheduler.schedule(old);
        await vi.advanceTimersByTimeAsync(1000);
        expect(f.observe).toHaveBeenCalledWith(old, "cancelled", "deferred_expired");
        f.scheduler.schedule(stimulus("next"));
        await vi.advanceTimersByTimeAsync(600);
        const latest = stimulus("latest");
        f.scheduler.schedule(latest);
        await vi.advanceTimersByTimeAsync(950);
        f.release();
        await vi.advanceTimersByTimeAsync(20);
        f.scheduler.noteUserMessage("bot:group");
        await vi.advanceTimersByTimeAsync(150);
        expect(f.observe).toHaveBeenCalledWith(latest, "cancelled", "deferred_expired");
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        expect(f.scheduler.isBusy("bot:group")).toBe(false);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it("uses the winning trigger's stack and releases idle debounce handles", async () => {
    const { scheduler } = setup();
    const execute = vi.spyOn(scheduler as any, "executeTask");
    function firstTrigger() {
        scheduler.schedule(stimulus("first"));
    }
    function replacementTrigger() {
        scheduler.schedule(stimulus("second"));
    }
    firstTrigger();
    replacementTrigger();
    await vi.advanceTimersByTimeAsync(11);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][2]).toContain("replacementTrigger");
    expect((scheduler as any).debouncedReplyTasks.size).toBe(0);
    firstTrigger();
    await vi.advanceTimersByTimeAsync(11);
    expect(execute.mock.calls[1][2]).toContain("firstTrigger");
    scheduler.dispose();
});
