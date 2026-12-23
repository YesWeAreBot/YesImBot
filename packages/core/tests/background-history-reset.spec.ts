import memory from "@koishijs/plugin-database-memory";
import pluginMock from "@koishijs/plugin-mock";
import { Context, Schema } from "koishi";
import { expect, it, onTestFinished, vi } from "vitest";

import { Config } from "../src/config";
import type { BackgroundCompletionPayload } from "../src/extension/background-tools";
import { ToolService } from "../src/extension/service";
import { historyCoordinator } from "../src/world/history-coordinator";
import { SemanticMemoryManager } from "../src/world/l2-semantic-memory";
import { loggingStub } from "./helpers/yesimbot";

function gate() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => (open = resolve));
    return { open, wait };
}

async function fixture(maxRetained = 20) {
    const ctx = new Context();
    ctx.plugin(memory);
    const fork = ctx.plugin((pluginMock as any).default ?? pluginMock);
    const logging = loggingStub();
    const config = Config({ backgroundTools: { enabled: true, allowedTools: ["lookup"] } });
    config.backgroundTools!.maxRetained = maxRetained;
    config.backgroundTools!.maxConcurrent = 1;
    await ctx.start();
    await ctx.database.prepared();
    const history = new SemanticMemoryManager(ctx, {} as any, logging, {} as any);
    const tools = new ToolService(ctx, config, {
        logging,
        world: { l2_manager: history, isChannelAllowed: () => true, recordSystemEvent: async () => true },
    } as any);
    const checking = gate(),
        resume = gate();
    const executions: string[] = [];
    const completions: BackgroundCompletionPayload[] = [];
    ctx.on("agent/stimulus", (stimulus) => {
        if (stimulus.type === "background_task_completion" && tools.background?.acceptCompletion(stimulus.session, stimulus.payload))
            completions.push(stimulus.payload);
    });
    const running = gate(),
        finish = gate();
    let signal: AbortSignal | undefined;
    tools.registerTool({
        name: "lookup",
        description: "lookup",
        background: true,
        parameters: Schema.object({ value: Schema.string().required() }),
        execute: async ({ value, toolContext }) => {
            executions.push(value);
            if (value === "slow") {
                signal = toolContext?.signal;
                running.open();
                await finish.wait;
            }
            return { status: "success", result: value };
        },
        isResultCurrent: async () => {
            checking.open();
            await resume.wait;
            return true;
        },
    });
    tools.background!.registerCommands();
    onTestFinished(async () => {
        resume.open();
        finish.open();
        await tools.stop();
        await history.stop();
        await fork.dispose();
        await ctx.stop();
    });
    await ctx.mock.initUser("admin", 3);
    await ctx.mock.initChannel("room");
    const session = ctx.mock.session({ channel: { id: "room", type: 0 }, guild: { id: "room" }, user: { id: "admin" } });
    const background = tools.background!;
    const start = async (value: string) => {
        const task = background.start(session, "lookup", { value }, undefined, undefined, "prefetch");
        await vi.waitFor(() => expect(background.query(session, task.id)).toMatchObject({ state: "succeeded" }));
        return task.id;
    };
    const read = async (id: string, via: "command" | "model") => {
        if (via === "command") return (await ctx.mock.client("admin", "room").receive(`tool.tasks ${id}`)).join("");
        return JSON.stringify(await tools.invoke("background_task_query", { id }, session));
    };
    const other = ctx.mock.session({ channel: { id: "other", type: 0 }, guild: { id: "other" }, user: { id: "admin" } });
    const clearRoom = () => history.clearHistory({ platform: session.platform, channelId: session.channelId! }, async () => {});
    return {
        ctx,
        tools,
        session,
        history,
        start,
        read,
        checking,
        resume,
        other,
        clearRoom,
        background,
        executions,
        completions,
        running,
        finish,
        signal: () => signal,
    };
}

it.each(["command", "model"] as const)("discards a pending %s read across a history reset and a new submission", async (via) => {
    const f = await fixture();
    const id = await f.start("old-observation");
    const result = f.read(id, via);
    await f.checking.wait;
    await f.history.clearHistory({ type: "all" }, async () => {});
    const next = await f.start("new-observation");
    f.resume.open();
    const output = await result;
    expect(output).not.toContain("old-observation");
    expect(output).toMatch(/失效|清除|过期|撤销|not found/);
    expect(await f.read(next, via)).toContain("new-observation");
});

it.each(["room", "other"] as const)("honors a local clear of %s during an admin read without a new submission", async (channelId) => {
    const f = await fixture();
    const id = await f.start("current-observation");
    const result = f.read(id, "command");
    await f.checking.wait;
    await f.history.clearHistory({ platform: f.session.platform, channelId }, async () => {});
    f.resume.open();
    expect((await result).includes("current-observation")).toBe(channelId !== "room");
});

it("discards a pending admin read when the background service stops", async () => {
    const f = await fixture();
    const id = await f.start("before-stop");
    const result = f.read(id, "command");
    await f.checking.wait;
    await f.tools.stop();
    f.resume.open();
    const output = await result;
    expect(output).not.toContain("before-stop");
    expect(output.length).toBeGreaterThan(0);
});

it.each([
    ["room", false],
    ["other", true],
    ["guild", false],
    ["private", true],
] as const)("keeps only unaffected admin reads after clearing %s and starting another task", async (scope, keep) => {
    const f = await fixture();
    const id = await f.start("previous-result");
    const result = f.read(id, "command");
    await f.checking.wait;
    await f.history.clearHistory(
        scope === "guild" || scope === "private" ? { type: scope } : { platform: f.session.platform, channelId: scope },
        async () => {},
    );
    const next = await f.start("fresh-result");
    f.resume.open();
    const output = await result;
    expect(output.length).toBeGreaterThan(0);
    expect(output.includes("previous-result")).toBe(keep);
    expect(await f.read(next, "command")).toContain("fresh-result");
});

it("allows an already captured read through ordinary history eviction without a reset", async () => {
    const f = await fixture(1);
    const id = await f.start("captured-result");
    const result = f.read(id, "command");
    await f.checking.wait;
    await f.start("replacement");
    await f.start("prunes-evicted-context");
    expect(() => f.tools.background!.query(f.session, id)).toThrow(/not found/);
    f.resume.open();
    expect(await result).toContain("captured-result");
});

it.each(["running", "queued"] as const)("clears only the %s owner and lets the other channel finish", async (state) => {
    const f = await fixture(2);
    const clearRunning = state === "running";
    const active = f.background.start(clearRunning ? f.session : f.other, "lookup", { value: "slow" });
    await f.running.wait;
    const queued = f.background.start(clearRunning ? f.other : f.session, "lookup", { value: "queued" });
    expect(queued.state).toBe("queued");
    await f.clearRoom();
    expect(f.signal()?.aborted).toBe(clearRunning);
    expect(f.executions).toEqual(["slow"]);
    // Querying an invalidated task can itself remove it. Let the queue drain first.
    f.finish.open();
    await vi.waitFor(() => expect(f.completions).toHaveLength(1));
    expect(f.completions[0].taskIds).toEqual([clearRunning ? queued.id : active.id]);
    expect(f.executions).toEqual(clearRunning ? ["slow", "queued"] : ["slow"]);
    expect(() => f.background.query(f.session, clearRunning ? active.id : queued.id)).toThrow(/not found/);
    expect(f.background.consumeCompletion(f.other, f.completions[0])).toBe(true);
    await f.start("new-generation");
    expect(f.completions).toHaveLength(1);
});

it("reclaims only the cleared continuation pin at capacity and keeps its sibling readable", async () => {
    const f = await fixture(2);
    const old = f.background.start(f.session, "lookup", { value: "old" });
    const kept = f.background.start(f.other, "lookup", { value: "kept" });
    await vi.waitFor(() => expect(f.completions).toHaveLength(2));
    const [discarded, current] = f.completions;
    expect(discarded.taskIds).toEqual([old.id]);
    expect(current.taskIds).toEqual([kept.id]);
    expect(() => f.background.start(f.session, "lookup", { value: "blocked" })).toThrow(/retained history limit/);
    await f.clearRoom();
    await f.start("new-generation");
    expect(f.background.consumeCompletion(f.session, discarded)).toBeUndefined();
    expect(f.background.consumeCompletion(f.other, current)).toBe(true);
    f.resume.open();
    expect((await f.background.readContinuation(f.other, current)).tasks[0].resultPreview).toBe("kept");
    expect(f.executions).toEqual(["old", "kept", "new-generation"]);
});

it("honors a reset from another manager on the same database without invalidating an independent core", async () => {
    const left = await fixture();
    const right = await fixture();
    const peer = new SemanticMemoryManager(left.ctx.extend(), {} as any, loggingStub(), {} as any);
    onTestFinished(() => peer.stop());
    const leftRead = left.read(await left.start("left-old"), "command");
    const rightRead = right.read(await right.start("right-current"), "command");
    await Promise.all([left.checking.wait, right.checking.wait]);
    await peer.clearHistory({ type: "all" }, async () => {});
    await Promise.all([left.start("left-new"), right.start("right-new")]);
    left.resume.open();
    right.resume.open();
    const [cleared, kept] = await Promise.all([leftRead, rightRead]);
    expect(cleared).not.toContain("left-old");
    expect(cleared).toContain("清除");
    expect(kept).toContain("right-current");
});

it.each(["cancel", "timeout", "clear", "stop", "return"])("detaches only the current history watcher on %s without waiting for ignored work", async (end) => {
    const f = await fixture();
    const invalidations = historyCoordinator(f.ctx.database).invalidations;
    const unwatch = f.history.watchHistory({ platform: f.other.platform, channelId: f.other.channelId! }, () => {});
    const before = new Set(invalidations);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const task = f.background.start(f.session, "lookup", { value: "slow" }, undefined, undefined, "prefetch");
        await f.running.wait;
        expect(invalidations.size).toBe(before.size + 1);
        if (end === "cancel") f.background.cancel(f.session, task.id);
        if (end === "timeout") await vi.advanceTimersByTimeAsync(f.tools.config.backgroundTools!.timeoutMs + 1);
        if (end === "clear") await f.clearRoom();
        if (end === "stop") await Promise.all([f.tools.stop(), f.tools.stop()]);
        if (end === "return") {
            f.finish.open();
            await vi.advanceTimersByTimeAsync(0);
        }
        expect(f.signal()?.aborted).toBe(end !== "return");
        expect.soft(invalidations.size).toBe(before.size);
        await vi.advanceTimersByTimeAsync(5001);
        expect.soft([...invalidations]).toEqual([...before]);
        f.finish.open();
        await vi.advanceTimersByTimeAsync(0);
        expect([...invalidations]).toEqual([...before]);
        expect(f.completions).toHaveLength(0);
    } finally {
        f.finish.open();
        unwatch();
        vi.useRealTimers();
    }
});
