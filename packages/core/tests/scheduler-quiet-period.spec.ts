import { afterEach, expect, it, vi } from "vitest";

import { StimulusScheduler } from "../src/agent/scheduler";
import { conversationLogPrefix } from "../src/logger/conversation";
import { loggingStub } from "./helpers/yesimbot";

afterEach(() => vi.useRealTimers());

function setup(options = {}) {
    const observe = vi.fn<(s: any, stage: string, reason?: string) => void>();
    vi.useFakeTimers();
    const calls: any[] = [];
    const confirmRead = new Map<string, (ids: ReadonlySet<string>) => void>();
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
        async (stimulus: any, onRead?: (ids: ReadonlySet<string>) => void) => {
            if (onRead) confirmRead.set(stimulus.channelCid, onRead);
            calls.push(stimulus);
            if (stimulus.id === "active") await active;
            if (stimulus.id === "done") await completion;
        },
        loggingStub(),
        observe,
    );
    return { observe, scheduler, calls, release, releaseCompletion, confirmRead };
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

it.each([
    ["skip", false, 0],
    ["immediate", false, 10],
    ["deferred", true, 100],
] as const)("preserves preset timing and busy status for %s", async (newMessageStrategy, busy, delay) => {
    const f = setup({ newMessageStrategy });
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("mention"));
        f.release();
        await vi.advanceTimersByTimeAsync(5);
        expect(f.scheduler.isBusy("bot:group")).toBe(busy);
        f.scheduler.noteUserMessage("bot:group");
        const remaining = busy ? delay : delay - 5;
        await vi.advanceTimersByTimeAsync(delay ? remaining - 1 : 200);
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(delay ? ["active", "mention"] : ["active"]);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["immediate", "deferred"])("preserves %s ordering against a queued completion", async (newMessageStrategy) => {
    const f = setup({ newMessageStrategy });
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("next"));
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        f.release();
        await vi.advanceTimersByTimeAsync(110);
        const immediate = newMessageStrategy === "immediate";
        expect(f.calls.map((s) => s.id)).toEqual(immediate ? ["active", "next", "done"] : ["active", "done"]);
        f.releaseCompletion();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.calls.map((s) => s.id)).toEqual(immediate ? ["active", "next", "done"] : ["active", "done", "next"]);
    } finally {
        f.release();
        f.releaseCompletion();
        f.scheduler.dispose();
    }
});

async function waiting(newMessageStrategy: string, busyFollowUp: Record<string, unknown>) {
    const f = setup({ newMessageStrategy, busyFollowUp });
    f.scheduler.schedule(stimulus("active"));
    await vi.advanceTimersByTimeAsync(10);
    f.scheduler.schedule(stimulus("first"));
    f.release();
    await vi.advanceTimersByTimeAsync(0);
    return f;
}

it.each([
    ["immediate", "any", 65],
    ["deferred", "eligible", 55],
    ["immediate", "none", 40],
] as const)("combines %s with resetOn=%s without changing idle debounce", async (preset, resetOn, due) => {
    const f = await waiting(preset, { delayMs: 40, resetOn });
    try {
        await vi.advanceTimersByTimeAsync(15);
        f.scheduler.noteUserMessage("bot:group");
        f.scheduler.schedule(stimulus("winner"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.noteUserMessage("bot:group");
        await vi.advanceTimersByTimeAsync(due - 26);
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "winner"]);
        expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({ id: "first" }), "cancelled", "debounce_replaced");
        f.scheduler.schedule(stimulus("idle"));
        await vi.advanceTimersByTimeAsync(10);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "winner", "idle"]);
    } finally {
        f.scheduler.dispose();
    }
});

it("distinguishes an explicit zero override from a missing delay, without enabling skip", async () => {
    for (const preset of ["deferred", "skip"]) {
        const f = await waiting(preset, { delayMs: 0 });
        try {
            await vi.advanceTimersByTimeAsync(1);
            expect(f.calls.map((s) => s.id)).toEqual(preset === "skip" ? ["active"] : ["active", "first"]);
        } finally {
            f.scheduler.dispose();
        }
    }
});

it("retains the legacy zero quiet-period fallback when no override was set", async () => {
    const f = setup({ deferredProcessingTime: 0 });
    try {
        f.scheduler.schedule(stimulus("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("first"));
        f.release();
        await vi.advanceTimersByTimeAsync(9999);
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "first"]);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it("keeps the user slot until expiry and then drains blocked work without a new message", async () => {
    const f = await waiting("immediate", { delayMs: 2000, maxWaitSeconds: 1 });
    try {
        f.scheduler.schedule(stimulus("reminder", "scheduled_task"));
        await vi.advanceTimersByTimeAsync(999);
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "reminder"]);
        expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({ id: "first" }), "cancelled", "deferred_expired");
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.scheduler.dispose();
    }
});

it("can give background work priority and renew an elapsed window only on an accepted replacement", async () => {
    const f = await waiting("immediate", { priority: "background", delayMs: 30, resetOn: "eligible" });
    try {
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        await vi.advanceTimersByTimeAsync(35);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done"]);
        f.scheduler.schedule(stimulus("mention"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.noteUserMessage("bot:group");
        f.scheduler.schedule(stimulus("not-selected"));
        f.releaseCompletion();
        await vi.advanceTimersByTimeAsync(19);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done", "mention"]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.releaseCompletion();
        f.scheduler.dispose();
    }
});

it("bounds an immediate preset across conversations and releases its slot on history clear", async () => {
    const f = setup({ newMessageStrategy: "immediate", busyFollowUp: { capacity: 1 } });
    try {
        for (const key of ["a", "b"]) f.scheduler.schedule(stimulus("active", "user_message", key));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(stimulus("first", "user_message", "a"));
        const blocked = stimulus("second", "user_message", "b");
        f.scheduler.schedule(blocked);
        expect(f.observe).toHaveBeenCalledWith(blocked, "skipped", "deferred_queue_full");
        f.scheduler.cancelMatching((s) => s.channelCid === "a", "history_cleared");
        f.scheduler.schedule(stimulus("third", "user_message", "b"));
        f.release();
        await vi.advanceTimersByTimeAsync(11);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "active", "third"]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["immediate", "deferred"])("reports the winning trigger stack for a fixed %s window", async (preset) => {
    const f = await waiting(preset, { delayMs: 40, resetOn: "none" });
    const execute = vi.spyOn(f.scheduler as any, "executeTask");
    function replacementDuringWindow() {
        f.scheduler.schedule(stimulus("winner"));
    }
    try {
        await vi.advanceTimersByTimeAsync(15);
        replacementDuringWindow();
        await vi.advanceTimersByTimeAsync(25);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0][1].id).toBe("winner");
        expect(execute.mock.calls[0][2]).toContain("replacementDuringWindow");
    } finally {
        f.scheduler.dispose();
    }
});

it.each(["immediate", "deferred"])("keeps legacy system event ordering during a %s window", async (preset) => {
    const f = await waiting(preset, {});
    try {
        await vi.advanceTimersByTimeAsync(5);
        f.scheduler.schedule(stimulus("event", "system_event"));
        await vi.advanceTimersByTimeAsync(109);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "event"]);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.calls.map((s) => s.id)).toEqual(preset === "immediate" ? ["active", "event"] : ["active", "event", "first"]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.scheduler.dispose();
    }
});

it.each(["immediate", "deferred"])("invalidates both %s timers across cancellation and disposal", async (preset) => {
    const f = await waiting(preset, { delayMs: 100, maxWaitSeconds: 1 });
    try {
        await vi.advanceTimersByTimeAsync(50);
        f.scheduler.cancel("bot:group", "muted");
        expect(vi.getTimerCount()).toBe(0);
        f.scheduler.schedule(stimulus("done", "background_task_completion"));
        f.scheduler.schedule(stimulus("fresh"));
        f.releaseCompletion();
        await vi.advanceTimersByTimeAsync(51);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done"]);
        f.scheduler.dispose();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(1100);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "done"]);
        expect(f.observe.mock.calls.filter((c) => c[1] === "cancelled").map((c) => [c[0].id, c[2]])).toEqual([
            ["first", "muted"],
            ["fresh", "disposed"],
        ]);
    } finally {
        f.releaseCompletion();
        f.scheduler.dispose();
    }
});

it.each(["immediate", "deferred"])("logs a fixed %s window under the final message and decision", async (preset) => {
    const f = setup({ newMessageStrategy: preset, busyFollowUp: { delayMs: 40, resetOn: "none" } });
    const prefixes: Array<string | undefined> = [];
    f.observe.mockImplementation((_, stage) => {
        if (stage === "running") prefixes.push(conversationLogPrefix());
    });
    function send(id: string) {
        const item = stimulus(id);
        Object.assign(item.session, { channelId: "group", platform: "qq", messageId: id });
        f.scheduler.schedule({ ...item, decisionId: `turn-${id}` });
    }
    try {
        send("active");
        await vi.advanceTimersByTimeAsync(10);
        send("first");
        f.release();
        await vi.advanceTimersByTimeAsync(15);
        send("last");
        await vi.advanceTimersByTimeAsync(25);
        expect(prefixes).toEqual(["[qq/bot/群聊 group] [消息 active] [轮次 turn-active]", "[qq/bot/群聊 group] [消息 last] [轮次 turn-last]"]);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

function incoming(id: string, key = "bot:group") {
    const item = stimulus(id, "user_message", key);
    item.payload = { messageIds: [id] };
    item.session.messageId = id;
    return item;
}

it.each(["immediate", "deferred"])("only cancels a confirmed same-turn backlog for %s in its own conversation", async (preset) => {
    const f = setup({ newMessageStrategy: preset, busyFollowUp: { dedupeRead: true } });
    try {
        for (const key of ["a", "b"]) f.scheduler.schedule(incoming("active", key));
        await vi.advanceTimersByTimeAsync(10);
        const read = incoming("5", "a");
        f.scheduler.schedule(read);
        f.scheduler.schedule(incoming("5", "b"));
        f.confirmRead.get("a")?.(new Set(["5"]));
        f.release();
        await vi.advanceTimersByTimeAsync(120);
        expect(f.calls.map((s) => [s.channelCid, s.id])).toEqual([
            ["a", "active"],
            ["b", "active"],
            ["b", "5"],
        ]);
        expect(f.observe).toHaveBeenCalledWith(read, "cancelled", "busy_already_read");
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["first", "last", "both", "unknown", "off", "reset"])("keeps a follow-up unless every merged trigger is confirmed: %s", async (scenario) => {
    const f = setup({ busyFollowUp: { dedupeRead: scenario !== "off" } });
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        const first = scenario === "unknown" ? stimulus("unknown") : incoming("first");
        f.scheduler.schedule(first);
        const confirm = f.confirmRead.get("bot:group");
        if (scenario === "reset") f.scheduler.cancel("bot:group", "history_cleared");
        f.scheduler.schedule(incoming("last"));
        confirm?.(new Set(scenario === "first" || scenario === "last" ? [scenario] : ["first", "last"]));
        f.release();
        await vi.advanceTimersByTimeAsync(120);
        const expected = scenario === "last" ? "first" : "last";
        expect(f.calls.map((s) => s.id)).toEqual(scenario === "both" ? ["active"] : ["active", expected]);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each([
    ["low", false],
    ["duplicate", false],
    ["weight", true],
    ["count", true],
    ["read", false],
    ["directed", true],
    ["no-trigger", false],
    ["other-channel", false],
] as const)("gates an existing trigger with scoped, unique busy signals: %s", async (mode, runs) => {
    const f = setup({ newMessageStrategy: "immediate", busyFollowUp: { minMessages: 3, minWeight: 10, dedupeRead: true } });
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        const note = (id: string, weight: number, key = "bot:group") => f.scheduler.noteBusyMessage(key, incoming(id, key), weight);
        note("a", mode === "weight" || mode === "read" ? 9 : 2);
        if (mode === "duplicate") note("a", 100);
        if (mode === "other-channel") note("x", 100, "foreign");
        if (mode === "count" || mode === "no-trigger") note("b", 2);
        if (mode === "no-trigger") note("c", 100);
        const trigger = incoming("winner");
        if (mode !== "no-trigger") f.scheduler.schedule(trigger, { weight: 2, directed: mode === "directed" });
        if (mode === "read") f.confirmRead.get("bot:group")?.(new Set(["a"]));
        f.release();
        await vi.advanceTimersByTimeAsync(150);
        expect(f.calls.map((s) => s.id)).toEqual(runs ? ["active", "winner"] : ["active"]);
        const rejected = f.observe.mock.calls.filter(([, , reason]) => reason === "busy_below_threshold");
        expect(rejected).toEqual(!runs && mode !== "no-trigger" ? [[trigger, "cancelled", "busy_below_threshold"]] : []);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it("does not let a reminder consume a waiting user trigger", async () => {
    const f = await waiting("deferred", { dedupeRead: true });
    try {
        f.scheduler.schedule(incoming("next"));
        f.confirmRead.clear();
        f.scheduler.schedule(stimulus("reminder", "scheduled_task"));
        f.confirmRead.get("bot:group")?.(new Set(["next"]));
        await vi.advanceTimersByTimeAsync(150);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "reminder", "next"]);
    } finally {
        f.scheduler.dispose();
    }
});

it.each(["immediate", "deferred"])("retargets the entire %s follow-up to the latest unread candidate, preserving mention priority", async (preset) => {
    const f = setup({ newMessageStrategy: preset, busyFollowUp: { dedupeRead: true } });
    const execute = vi.spyOn(f.scheduler as any, "executeTask");
    const old = incoming("mention"),
        winner = incoming("new-mention"),
        seen = incoming("seen"),
        plain = incoming("plain");
    winner.session.stripped.atSelf = seen.session.stripped.atSelf = true;
    winner.session.userId = "other";
    winner.decisionId = "new-round";
    function unreadTrigger() {
        f.scheduler.schedule(winner);
    }
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(old);
        unreadTrigger();
        f.scheduler.schedule(seen);
        f.scheduler.schedule(plain);
        f.confirmRead.get("bot:group")!(new Set(["seen"]));
        f.release();
        await vi.advanceTimersByTimeAsync(120);
        expect(f.calls).toHaveLength(2);
        expect(f.calls[1]).toBe(winner);
        expect(execute.mock.calls[1][2]).toContain("unreadTrigger");
        expect(f.observe.mock.calls.filter(([s, stage]) => s === winner && ["skipped", "cancelled"].includes(stage))).toEqual([]);
        for (const item of [old, seen, plain])
            expect(f.observe.mock.calls.filter(([s, stage]) => s === item && ["skipped", "cancelled"].includes(stage))).toHaveLength(1);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["promote", "restore"])("keeps the earlier expiry when changing the busy anchor: %s", async (mode) => {
    const f = setup({ busyFollowUp: { dedupeRead: true, maxWaitSeconds: 1, delayMs: 200 } });
    const a = incoming(mode === "promote" ? "mention" : "first"),
        b = incoming("second");
    const [read, unread] = mode === "promote" ? [a, b] : [b, a];
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        f.scheduler.schedule(a);
        await vi.advanceTimersByTimeAsync(500);
        f.scheduler.schedule(b);
        await vi.advanceTimersByTimeAsync(400);
        f.confirmRead.get("bot:group")!(new Set([read.id]));
        f.release();
        await vi.advanceTimersByTimeAsync(99);
        expect(f.scheduler.isBusy("bot:group")).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.observe).toHaveBeenCalledWith(unread, "cancelled", "deferred_expired");
        expect(f.observe).toHaveBeenCalledWith(read, "cancelled", "busy_already_read");
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["cancel", "dispose", "expire"])("retires every tentative trigger once on %s", async (mode) => {
    const f = setup({ busyFollowUp: { dedupeRead: true, maxWaitSeconds: 1 } });
    const candidates = [incoming("x"), incoming("mention"), incoming("y")];
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        for (const item of candidates) f.scheduler.schedule(item);
        if (mode === "cancel") f.scheduler.cancel("bot:group", "muted");
        else if (mode === "dispose") f.scheduler.dispose();
        else await vi.advanceTimersByTimeAsync(1000);
        f.release();
        await vi.advanceTimersByTimeAsync(120);
        for (const item of candidates) {
            const terminal = f.observe.mock.calls.filter(([s, stage]) => s === item && ["skipped", "cancelled"].includes(stage));
            expect(terminal).toEqual([[item, "cancelled", mode === "cancel" ? "muted" : mode === "dispose" ? "disposed" : "deferred_expired"]]);
        }
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each(["unknown", "overflow", "batch"])("falls back without leaving tentative decisions queued on incomplete passive traffic: %s", async (mode) => {
    const f = setup({ busyFollowUp: { dedupeRead: true, minWeight: 999 } });
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        const old = incoming("old"),
            current = incoming("current");
        f.scheduler.schedule(old);
        f.scheduler.schedule(current);
        if (mode === "overflow") {
            for (let i = 0; i < 255; i++) f.scheduler.noteBusyMessage("bot:group", incoming(String(i)), 1);
        } else {
            const item = stimulus("passive");
            if (mode === "batch") item.payload.messageIds = ["a", "b"];
            f.scheduler.noteBusyMessage("bot:group", item, 1);
        }
        f.confirmRead.get("bot:group")!(new Set(["old", "current"]));
        f.release();
        await vi.advanceTimersByTimeAsync(110);
        expect(f.calls.map((s) => s.id)).toEqual(["active", "current"]);
        expect(f.observe.mock.calls.filter(([s, stage]) => s === old && stage === "cancelled")).toEqual([[old, "cancelled", "debounce_replaced"]]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});

it.each([true, false])("does not use expired signals to satisfy a fresh trigger threshold (dedupe: %s)", async (dedupeRead) => {
    const f = setup({ busyFollowUp: { dedupeRead, minMessages: 2, minWeight: 8, maxWaitSeconds: 1 } });
    try {
        f.scheduler.schedule(incoming("active"));
        await vi.advanceTimersByTimeAsync(10);
        const previous = incoming("old"),
            current = incoming("new");
        f.scheduler.schedule(previous, { weight: 10, directed: true });
        await vi.advanceTimersByTimeAsync(600);
        f.scheduler.schedule(current, { weight: 2, directed: false });
        await vi.advanceTimersByTimeAsync(450);
        f.release();
        await vi.advanceTimersByTimeAsync(110);
        expect(f.calls.map((s) => s.id)).toEqual(["active"]);
        expect(f.observe).toHaveBeenCalledWith(current, "cancelled", "busy_below_threshold");
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        f.release();
        f.scheduler.dispose();
    }
});
