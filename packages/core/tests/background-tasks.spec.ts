import { afterEach, expect, it, vi } from "vitest";

import { BackgroundTaskRegistry, type BackgroundTaskSettlement } from "../src/extension/background-tasks";

function deferred<T = unknown>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
const registries: BackgroundTaskRegistry[] = [];
function fixture(
    options: Partial<ConstructorParameters<typeof BackgroundTaskRegistry>[0]> = {},
    callback?: (event: BackgroundTaskSettlement) => void | Promise<void>,
) {
    const events: BackgroundTaskSettlement[] = [];
    const registry = new BackgroundTaskRegistry(
        { maxConcurrent: 4, maxRetained: 8, timeoutMs: 120000, settlement: "request", ...options },
        callback ??
            ((event) => {
                events.push(event);
            }),
    );
    registries.push(registry);
    return { registry, events };
}
async function settle() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
}
afterEach(() => {
    for (const registry of registries.splice(0)) registry.dispose();
    vi.useRealTimers();
});

it("isolates owners and returns detached snapshots with bounded progress", async () => {
    const { registry } = fixture();
    const job = deferred();
    let report!: (progress: string) => void;
    const task = registry.start("a", "request", "read", async (_signal, progress) => {
        report = progress;
        return job.promise;
    });
    await settle();
    report("x".repeat(400));
    expect(registry.query("a", task.id).progress).toHaveLength(300);
    expect(() => registry.query("b", task.id)).toThrow(/Background/);
    expect(() => registry.cancel("b", task.id)).toThrow(/Background/);
    expect(registry.list("b")).toEqual([]);
    task.state = "failed";
    expect(registry.query("a", task.id).state).toBe("running");
    const result = { nested: { value: 1 } };
    job.resolve(result);
    await settle();
    result.nested.value = 2;
    const queried = registry.query("a", task.id);
    expect(queried.result).toEqual({ nested: { value: 1 } });
    (queried.result as typeof result).nested.value = 3;
    expect(registry.query("a", task.id).result).toEqual({ nested: { value: 1 } });
    expect(registry.list("a")[0]).not.toHaveProperty("result");
});

it("keeps noncooperative cancellation active until execution settles and discards late success", async () => {
    const { registry, events } = fixture({ maxConcurrent: 1, settlement: "task" });
    const job = deferred();
    let signal!: AbortSignal;
    const task = registry.start("a", "r", "read", async (current) => {
        signal = current;
        return job.promise;
    });
    await settle();
    expect(registry.cancel("a", task.id).state).toBe("cancelling");
    expect(signal.aborted).toBe(true);
    expect(registry.start("b", "r", "read", async () => 1).state).toBe("queued");
    expect(events).toEqual([]);
    registry.cancel("a", task.id);
    job.resolve("late secret");
    await settle();
    expect(registry.query("a", task.id).state).toBe("cancelled");
    expect(registry.query("a", task.id)).not.toHaveProperty("result");
    expect(events.filter((event) => event.owner === "a").map((event) => event.outcome)).toEqual(["cancelled"]);
    registry.cancel("a", task.id);
    expect(events.filter((event) => event.owner === "a")).toHaveLength(1);
    expect(registry.start("b", "next", "read", async () => 1).state).toBe("running");
});

it("classifies a timeout as failure only after the underlying execution settles", async () => {
    vi.useFakeTimers();
    const { registry, events } = fixture({ timeoutMs: 25, settlement: "task" });
    const job = deferred();
    const task = registry.start("a", "r", "read", async () => job.promise);
    await settle();
    await vi.advanceTimersByTimeAsync(25);
    expect(registry.query("a", task.id).state).toBe("cancelling");
    expect(events).toEqual([]);
    job.reject(new Error("abort"));
    await settle();
    expect(registry.query("a", task.id).state).toBe("failed");
    expect(registry.query("a", task.id).error).toMatch(/timeout/i);
    expect(events[0].outcome).toBe("failed");
});

it("waits for sealing and fast siblings and emits one mixed request settlement", async () => {
    const { registry, events } = fixture();
    const first = registry.start("a", "r", "read", async () => 1);
    await settle();
    expect(events).toEqual([]);
    const second = registry.start("a", "r", "read", async () => {
        throw new Error("failed");
    });
    const thirdJob = deferred();
    const entered = deferred<void>();
    const third = registry.start("a", "r", "read", () => {
        entered.resolve();
        return thirdJob.promise;
    });
    await entered.promise;
    registry.cancel("a", third.id);
    registry.sealRequest("a", "r");
    await settle();
    expect(events).toEqual([]);
    thirdJob.resolve(1);
    await settle();
    expect(events).toEqual([{ owner: "a", requestId: "r", taskIds: [first.id, second.id, third.id], outcome: "failed" }]);
    registry.sealRequest("a", "r");
    expect(events).toHaveLength(1);
    expect(() => registry.start("a", "r", "read", async () => 1)).toThrow(/Background/);
});

it("uses cancellation ahead of success and keeps identical request ids isolated by owner", async () => {
    const { registry, events } = fixture();
    const job = deferred();
    const task = registry.start("a", "r", "read", async () => job.promise);
    registry.start("a", "r", "read", async () => 1);
    registry.start("b", "r", "read", async () => 2);
    registry.sealRequest("a", "r");
    registry.sealRequest("b", "r");
    registry.cancel("a", task.id);
    job.resolve(0);
    await settle();
    expect(events.find((event) => event.owner === "a")?.outcome).toBe("cancelled");
    expect(events.find((event) => event.owner === "b")?.outcome).toBe("succeeded");
});

it("hides invalidated history and suppresses its settlement while retaining occupied execution slots", async () => {
    const { registry, events } = fixture({ maxConcurrent: 1 });
    const job = deferred();
    let valid = true;
    let signal!: AbortSignal;
    const task = registry.start(
        "a",
        "r",
        "read",
        async (current) => {
            signal = current;
            return job.promise;
        },
        () => valid,
    );
    await settle();
    registry.sealRequest("a", "r");
    valid = false;
    expect(registry.list("a")).toEqual([]);
    expect(() => registry.query("a", task.id)).toThrow(/Background/);
    expect(signal.aborted).toBe(true);
    expect(registry.start("b", "r", "read", async () => 1).state).toBe("queued");
    valid = true;
    expect(registry.list("a")).toEqual([]);
    job.resolve("stale");
    await settle();
    expect(events).toEqual([]);
    expect(registry.start("b", "r", "read", async () => 1)).toBeDefined();
});

it("invalidates completed results and running work without emitting completion", async () => {
    const { registry, events } = fixture();
    const finished = registry.start("a", "r", "read", async () => "secret");
    const job = deferred();
    const running = registry.start("a", "r", "read", async () => job.promise);
    await settle();
    registry.invalidate("a");
    registry.sealRequest("a", "r");
    expect(() => registry.query("a", finished.id)).toThrow(/Background/);
    expect(() => registry.cancel("a", running.id)).toThrow(/Background/);
    job.resolve("stale");
    await settle();
    expect(events).toEqual([]);
});

it("bounds retained history, prunes oldest terminal tasks, and clips list errors", async () => {
    const { registry } = fixture({ maxRetained: 2, settlement: "task" });
    const first = registry.start("a", "1", "read", async () => {
        throw new Error("x".repeat(900));
    });
    await settle();
    expect(registry.list("a")[0].error).toHaveLength(500);
    expect(registry.query("a", first.id).error).toHaveLength(900);
    const second = registry.start("a", "2", "read", async () => 2);
    await settle();
    const third = registry.start("a", "3", "read", async () => 3);
    expect(() => registry.query("a", first.id)).toThrow(/Background/);
    expect(registry.list("a").map((task) => task.id)).toEqual([third.id, second.id]);
    expect(registry.list("a", 1)).toHaveLength(1);
});

it("rejects retention overflow with only active work", () => {
    const { registry } = fixture({ maxRetained: 1 });
    registry.start("a", "r", "read", () => new Promise(() => {}));
    expect(() => registry.start("b", "r", "read", async () => 1)).toThrow(/Background/);
});

it("retains exact request membership until sealing and prunes settled request groups", async () => {
    const { registry, events } = fixture({ maxRetained: 2 });
    const first = registry.start("a", "r", "read", async () => 1);
    const second = registry.start("a", "r", "read", async () => 2);
    await settle();
    expect(() => registry.start("a", "other", "read", async () => 3)).toThrow(/Background/);
    registry.sealRequest("a", "r");
    expect(events[0].taskIds).toEqual([first.id, second.id]);
    registry.start("a", "next", "read", async () => 3);
    expect(registry.list("a")).toHaveLength(2);
});

it("keeps a pruned task-mode request registered when accepting a sibling", async () => {
    const { registry, events } = fixture({ maxRetained: 1, settlement: "task" });
    registry.start("a", "r", "read", async () => 1);
    await settle();
    registry.start("a", "r", "read", async () => 2);
    registry.sealRequest("a", "r");
    await settle();
    expect(events).toHaveLength(2);
    expect(() => registry.start("a", "r", "read", async () => 3)).toThrow(/Background/);
});

it("does not execute a task invalidated before its asynchronous invocation", async () => {
    const { registry, events } = fixture({ settlement: "task" });
    let calls = 0;
    const task = registry.start("a", "r", "read", async () => {
        calls++;
        return 1;
    });
    registry.invalidate("a");
    await settle();
    expect(calls).toBe(0);
    expect(registry.isCurrent("a", task.id)).toBe(false);
    expect(events).toEqual([]);
});

it.each(["sync", "async"])("consumes %s settlement callback failures", async (kind) => {
    const { registry } = fixture({ settlement: "task" }, () => {
        if (kind === "sync") throw new Error("callback");
        return Promise.reject(new Error("callback"));
    });
    const task = registry.start("a", "r", "read", async () => 1);
    await settle();
    expect(registry.query("a", task.id).state).toBe("succeeded");
});

it("disposal aborts active work and prevents subsequent starts, reports and settlements", async () => {
    const { registry, events } = fixture({ settlement: "task" });
    const job = deferred();
    let signal!: AbortSignal;
    let report!: (text: string) => void;
    registry.start("a", "r", "read", async (current, progress) => {
        signal = current;
        report = progress;
        return job.promise;
    });
    await settle();
    registry.dispose();
    expect(signal.aborted).toBe(true);
    report("late");
    job.resolve(1);
    await settle();
    expect(events).toEqual([]);
    expect(registry.list("a")).toEqual([]);
    expect(() => registry.start("a", "next", "read", async () => 1)).toThrow(/Background/);
});

it.each([
    [15, 100],
    [100, 15],
])("uses the smaller tool/background budget (%s/%s) without freeing a noncooperative slot", async (toolTimeoutMs, backgroundTimeoutMs) => {
    vi.useFakeTimers();
    const { registry, events } = fixture({ maxConcurrent: 1, timeoutMs: backgroundTimeoutMs, settlement: "task" });
    const job = deferred();
    let signal!: AbortSignal;
    const task = registry.start(
        "a",
        "request",
        "read",
        async (current) => {
            signal = current;
            return job.promise;
        },
        undefined,
        toolTimeoutMs,
    );
    await settle();
    await vi.advanceTimersByTimeAsync(16);
    expect(signal.aborted).toBe(true);
    expect(registry.query("a", task.id).state).toBe("cancelling");
    expect(registry.start("b", "other", "read", async () => "other").state).toBe("queued");
    expect(events).toEqual([]);
    job.resolve("late result");
    await settle();
    expect(registry.query("a", task.id)).toMatchObject({ state: "failed", error: "Background task timeout (15ms)" });
    expect(registry.query("a", task.id)).not.toHaveProperty("result");
});

it("drains queued owners round robin while preserving each owner's submission order", async () => {
    const { registry } = fixture({ maxConcurrent: 1 });
    const gate = deferred();
    registry.start("first", "r", "read", () => gate.promise);
    const order: string[] = [];
    for (const owner of ["a", "a", "a", "b", "b"]) expect(registry.start(owner, "r", "read", async () => order.push(owner)).state).toBe("queued");
    gate.resolve(null);
    await vi.waitFor(() => expect(order).toEqual(["a", "b", "a", "b", "a"]));
});

it("cancels, expires and invalidates queued work before executing it", async () => {
    vi.useFakeTimers();
    const { registry, events } = fixture({ maxConcurrent: 1, settlement: "task" });
    const gate = deferred();
    registry.start("first", "r", "read", () => gate.promise);
    const read = vi.fn(async () => 0);
    const cancelled = registry.start("a", "r", "read", read);
    const expired = registry.start("b", "r", "read", read, undefined, 10);
    registry.start("c", "r", "read", read);
    registry.invalidate("c");
    expect(registry.cancel("a", cancelled.id).state).toBe("cancelled");
    await vi.advanceTimersByTimeAsync(10);
    expect(registry.query("b", expired.id).state).toBe("failed");
    expect(events.map((event) => event.owner)).toEqual(["a", "b"]);
    gate.resolve(null);
    await settle();
    expect(read).not.toHaveBeenCalled();
});

it("quarantines ignored aborts once and never publishes the late result", async () => {
    vi.useFakeTimers();
    const { registry, events } = fixture({ maxConcurrent: 1, timeoutMs: 20000, settlement: "task" });
    const slow = deferred();
    const t = registry.start("a", "one", "read", async () => slow.promise, undefined, 20);
    await settle();
    const next = registry.start("b", "two", "read", async () => "ok");
    await vi.advanceTimersByTimeAsync(5021);
    expect(registry.query("a", t.id).state).toBe("failed");
    expect(registry.query("b", next.id).state).toBe("succeeded");
    slow.resolve("late");
    await settle();
    expect(events.map((e) => e.outcome)).toEqual(["failed", "succeeded"]);
    expect(registry.query("a", t.id).result).toBeUndefined();
});

it("skips work cancelled after slot assignment but before the launch microtask", async () => {
    const { registry, events } = fixture({ maxConcurrent: 1 });
    const execute = vi.fn<() => Promise<number>>(async () => 1);
    const task = registry.start("a", "turn", "read", execute);
    expect(task.state).toBe("running");
    registry.cancel("a", task.id);
    registry.sealRequest("a", "turn");
    const next = registry.start("b", "turn", "read", async () => 2);
    await settle();
    await settle();
    expect(execute).not.toHaveBeenCalled();
    expect(events).toEqual([{ owner: "a", requestId: "turn", taskIds: [task.id], outcome: "cancelled" }]);
    expect(registry.query("b", next.id)).toMatchObject({ state: "succeeded", result: 2 });
});

it.each(["oldest", "newest"])("restores capacity when the %s ignored abort unwinds first", async (order) => {
    vi.useFakeTimers();
    const { registry, events } = fixture({ maxConcurrent: 1, settlement: "task" });
    const first = deferred();
    const second = deferred();
    registry.start("a", "r", "read", () => first.promise, undefined, 10);
    registry.start("b", "r", "read", () => second.promise, undefined, 6000);
    const run = vi.fn<() => Promise<number>>(async () => 3);
    const third = registry.start("c", "r", "read", run);
    await vi.advanceTimersByTimeAsync(11001);
    expect(events.map((e) => e.outcome)).toEqual(["failed", "failed"]);
    expect(run).not.toHaveBeenCalled();
    const [early, late] = order === "oldest" ? [first, second] : [second, first];
    early.resolve("ignored");
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.query("c", third.id)).toMatchObject({ state: "succeeded", result: 3 });
    late.reject(new Error("also ignored"));
    await vi.advanceTimersByTimeAsync(0);
    expect(events.map((e) => e.outcome)).toEqual(["failed", "failed", "succeeded"]);
    expect(run).toHaveBeenCalledTimes(1);
});
