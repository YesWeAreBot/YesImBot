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

it("bounds reminders and coalesces 500 busy messages into the latest user trigger", async () => {
    const f = setup({ scheduledQueueCapacity: 3, deferredQueueCapacity: 1 });
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        for (let i = 0; i < 500; i++) {
            f.scheduler.schedule(stimulus("r" + i, "scheduled_task"));
            f.scheduler.schedule(stimulus("m" + i));
        }
        expect(f.scheduler["scheduledStimuli"].get("bot:group")?.length).toBe(3);
        expect(f.observe.mock.calls.filter((c) => c[2] === "scheduled_queue_full")).toHaveLength(497);
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        f.release();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((c) => c.id)).toEqual(["active", "r0", "done"]);
        f.releaseCompletion();
        await vi.advanceTimersByTimeAsync(150);
        expect(f.calls.map((c) => c.id)).toEqual(["active", "r0", "done", "r1", "r2", "m499"]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.scheduler.dispose();
        f.release();
    }
});
