import { Bot, Context, Schema } from "koishi";
import { expect, it, onTestFinished, vi } from "vitest";

import { AgentCore } from "../src/agent/agent-core";
import { withReplyTurn, guardReplySession } from "../src/agent/reply-turn";
import { Config } from "../src/config";
import CoreUtilExtension from "../src/extension/builtin/core-util";
import { CoreUtilConfigSchema } from "../src/extension/builtin/core-util/config";
import { ToolService } from "../src/extension/service";
import { loggingStub } from "./helpers/yesimbot";

async function fixture(enabled = true, maxConcurrent = 4, maxRetained = 20) {
    const ctx = new Context();
    let allowed = true,
        generation = 0;
    const watchers = new Set<() => void>();
    const receipts: any[] = [],
        completions: any[] = [];
    const world = {
        isChannelAllowed: () => allowed,
        stimulusOwnerId: "instance",
        l2_manager: {
            getHistoryGeneration: () => generation,
            watchHistory: (_target: unknown, fn: () => void) => {
                watchers.add(fn);
                return () => watchers.delete(fn);
            },
        },
        recordSystemEvent: async (event: unknown, expected: number) => {
            if (expected !== undefined && expected !== generation) return false;
            receipts.push(event);
            return true;
        },
    };
    const config: any = {
        backgroundTools: {
            enabled,
            allowedTools: ["read_slow"],
            completion: "next_cycle",
            settlement: "request",
            willingness: { succeeded: 2, failed: 0, cancelled: 0 },
            maxConcurrent,
            maxRetained,
            timeoutMs: 5000,
        },
    };
    let bot!: Bot;
    const fork = ctx.plugin((scope) => {
        bot = new (class extends Bot {})(scope, {}, "telegram");
        bot.selfId = "bot";
    });
    await ctx.start();
    const session = bot.session({
        type: "message",
        channel: { id: "7", type: 0 },
        guild: { id: "-1001" },
        user: { id: "u" },
        message: { id: "m", content: "source" },
    });
    const tools = new ToolService(ctx, config, { world, logging: loggingStub() } as any);
    const stopCapture = ctx.on("agent/stimulus", (s, owner) => {
        if (s.type === "background_task_completion" && tools.background?.acceptCompletion(s.session, s.payload)) completions.push({ s, owner });
    });
    onTestFinished(async () => {
        await tools.stop();
        await fork.dispose();
        await ctx.stop();
    });
    return {
        ctx,
        world,
        stopCapture,
        tools,
        session,
        bot,
        config,
        receipts,
        completions,
        revoke: () => (allowed = false),
        clear: () => {
            generation++;
            for (const fn of [...watchers]) fn();
        },
    };
}
const deferred = () => {
    let resolve!: (x?: any) => void;
    const promise = new Promise<any>((r) => (resolve = r));
    return { promise, resolve };
};
async function drain() {
    for (let i = 0; i < 15; i++) await Promise.resolve();
}
function add(f: Awaited<ReturnType<typeof fixture>>, execute: any, background = true) {
    f.tools.registerTool({
        name: "read_slow",
        description: "read",
        parameters: Schema.object({ value: Schema.string().default("ok") }),
        execute,
        background,
    } as any);
}
it("rechecks auxiliary vision permission after background pixel reading before model dispatch", async () => {
    const f = await fixture();
    const pixels = deferred();
    const model = { isVisionModel: () => true, chat: vi.fn<() => Promise<{ text: string }>>(async () => ({ text: "description" })) };
    const read = vi.fn<() => Promise<unknown>>(() => pixels.promise);
    (f.ctx as any).yesimbot = {
        tool: f.tools,
        logging: loggingStub(),
        asset: { getInfo: async () => ({ mime: "image/png" }), read },
        model: { getChatModel: () => model, useChatModel: () => model },
    };
    const config = CoreUtilConfigSchema({ vision: { model: { providerName: "provider", modelId: "vision" }, allowAuxiliary: true } });
    const extension = new CoreUtilExtension(f.ctx, config);
    for (const definition of (extension as any).tools.values()) f.tools.registerTool(definition);
    f.config.backgroundTools.allowedTools = ["get_image_description"];
    const start = await f.tools.invoke(
        "background_task_start",
        { tool: "get_image_description", params: { image_id: "image", question: "what?" } },
        f.session,
        { attachedImageIds: ["image"] },
    );
    expect(start).toMatchObject({ status: "success" });
    await drain();
    expect(read).toHaveBeenCalledTimes(1);
    config.vision.allowAuxiliary = false;
    pixels.resolve("data:image/jpeg;base64,AA==");
    await drain();
    expect(model.chat).not.toHaveBeenCalled();
    expect(() => f.tools.background!.query(f.session, (start as any).result.id)).toThrow("Background task not found");
});

it("hides background management when disabled and keeps direct execution serial", async () => {
    const f = await fixture(false),
        d = deferred();
    add(f, async () => {
        await d.promise;
        return { status: "success", result: "done" };
    });
    expect(f.tools.getAvailableTools(f.session).some((t) => t.name === "background_task_start")).toBe(false);
    let done = false;
    const p = f.tools.invoke("read_slow", {}, f.session).then(() => (done = true));
    await drain();
    expect(done).toBe(false);
    d.resolve();
    await p;
    expect(done).toBe(true);
});
it("accepts opt-in work, exposes progress and full results, and detaches from the foreground turn", async () => {
    const f = await fixture(),
        d = deferred(),
        controller = new AbortController();
    let jobSignal!: AbortSignal;
    add(f, async ({ toolContext }: any) => {
        jobSignal = toolContext.signal;
        toolContext.reportProgress("retrieving");
        await d.promise;
        return { status: "success", result: "found" };
    });
    const start: any = await withReplyTurn(
        () => !controller.signal.aborted,
        () => f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, guardReplySession(f.session)),
        controller.signal,
    );
    expect(start, JSON.stringify(start)).toMatchObject({ status: "success" });
    const id = start.result.id;
    controller.abort();
    await drain();
    expect(jobSignal.aborted).toBe(false);
    const running: any = await f.tools.invoke("background_task_query", { id }, f.session);
    expect(running.result.state).toBe("running");
    expect(running.result.progress).toBe("retrieving");
    d.resolve();
    await drain();
    const done: any = await f.tools.invoke("background_task_query", { id }, f.session);
    expect(done.result.state).toBe("succeeded");
    expect(done.result.result.result).toBe("found");
    expect(f.completions).toHaveLength(1);
    expect(f.completions[0].owner).toBe("instance");
});
it("rejects serial and management targets before execution", async () => {
    const f = await fixture();
    let calls = 0;
    add(
        f,
        async () => {
            calls++;
            return { status: "success" };
        },
        false,
    );
    for (const tool of ["read_slow", "background_task_start", "send_message"]) {
        expect((await f.tools.invoke("background_task_start", { tool, params: {} }, f.session)).status).toBe("error");
    }
    expect(calls).toBe(0);
});
it("keeps jobs isolated by Telegram parent guild and bot", async () => {
    const f = await fixture(),
        d = deferred();
    add(f, async () => {
        await d.promise;
        return { status: "success" };
    });
    const start: any = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    const other = f.bot.session({ channel: { id: "7", type: 0 }, guild: { id: "-1002" }, user: { id: "u" } });
    expect((await f.tools.invoke("background_task_query", { id: start.result.id }, other)).status).toBe("error");
    expect((await f.tools.invoke("background_task_cancel", { id: start.result.id }, other)).status).toBe("error");
    d.resolve();
    await drain();
});
it("model cancellation retains cancelling state until external work settles and ignores late success", async () => {
    const f = await fixture(),
        d = deferred();
    add(f, async () => {
        await d.promise;
        return { status: "success", result: "late" };
    });
    const start: any = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    const cancelled: any = await f.tools.invoke("background_task_cancel", { id: start.result.id }, f.session);
    expect(cancelled.result.state).toBe("cancelling");
    d.resolve();
    await drain();
    const result: any = await f.tools.invoke("background_task_query", { id: start.result.id }, f.session);
    expect(result.result.state).toBe("cancelled");
    expect(result.result.result).toBeUndefined();
});
it.each(["clear", "revoke"] as const)("invalidates task progress, results, receipts and wakeups after %s", async (change) => {
    const f = await fixture(),
        d = deferred();
    add(f, async () => {
        await d.promise;
        return { status: "success", result: "stale" };
    });
    const start: any = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    f[change]();
    d.resolve();
    await drain();
    expect((await f.tools.invoke("background_task_query", { id: start.result.id }, f.session)).status).toBe("error");
    expect(f.receipts.some((r) => r.payload.operation === "read_slow")).toBe(false);
    expect(f.completions).toEqual([]);
});
it("seals one foreground request after all sibling submissions and emits one aggregate completion", async () => {
    const f = await fixture(),
        a = deferred(),
        b = deferred();
    let n = 0;
    add(f, async () => {
        await (++n === 1 ? a.promise : b.promise);
        return { status: "success" };
    });
    const context = { requestId: "turn" };
    await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session, context);
    await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session, context);
    a.resolve();
    b.resolve();
    await drain();
    expect(f.completions).toEqual([]);
    f.tools.background!.sealRequest(f.session, "turn");
    await drain();
    expect(f.completions).toHaveLength(1);
    expect(f.completions[0].s.payload.taskIds).toHaveLength(2);
});
it("preserves trusted completion ownership across scheduler payload copies and admits the continuation once", async () => {
    const f = await fixture();
    add(f, async () => ({ status: "success", result: "done" }));
    await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await drain();
    const original = f.completions[0].s.payload;
    const copy = { ...original, taskIds: [...original.taskIds] };
    expect(f.tools.background!.isCompletionCurrent(f.session, copy)).toBe(true);
    expect(f.tools.background!.consumeCompletion(f.session, copy)).toBe(true);
    expect(f.tools.background!.consumeCompletion(f.session, original)).toBeUndefined();
    expect(f.tools.background!.isCompletionCurrent(f.session, JSON.parse(JSON.stringify(copy)))).toBe(false);
});
it("revokes completed task reads when a tool is unregistered", async () => {
    const f = await fixture();
    add(f, async () => ({ status: "success", result: "done" }));
    const start: any = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await drain();
    f.tools.unregisterTool("read_slow");
    expect((await f.tools.invoke("background_task_query", { id: start.result.id }, f.session)).status).toBe("error");
});
it("uses the trusted execution context instead of model-supplied runtime fields", async () => {
    const f = await fixture();
    let signal: unknown, progress: unknown;
    add(f, async (args: any) => {
        signal = args.toolContext.signal;
        progress = args.toolContext.reportProgress;
        return { status: "success" };
    });
    const start: any = await f.tools.invoke(
        "background_task_start",
        { tool: "read_slow", params: { session: { channelId: "forged" }, toolContext: { signal: "fake", reportProgress: "fake" } } },
        f.session,
    );
    expect(start.status).toBe("success");
    await drain();
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(progress).toBeTypeOf("function");
});
it("keeps task results scoped to one plugin service instance", async () => {
    const a = await fixture(),
        b = await fixture();
    add(a, async () => ({ status: "success", result: "private" }));
    const start: any = await a.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, a.session);
    await drain();
    expect((await b.tools.invoke("background_task_query", { id: start.result.id }, b.session)).status).toBe("error");
});
it("invalidates a queued completion when its original tool is removed", async () => {
    const f = await fixture();
    add(f, async () => ({ status: "success", result: "done" }));
    await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await drain();
    const payload = f.completions[0].s.payload;
    f.tools.unregisterTool("read_slow");
    expect(f.tools.background!.isCompletionCurrent(f.session, payload)).toBe(false);
});
it("fences management results when history changes while their receipt is being published", async () => {
    const f = await fixture();
    add(f, async () => ({ status: "success", result: "private" }));
    const start: any = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await drain();
    const late = deferred(),
        started = deferred();
    (f.tools as any).deps.world.recordSystemEvent = async (_event: unknown, generation: number) => {
        started.resolve();
        await late.promise;
        return generation === 0 ? false : true;
    };
    const result = f.tools.invoke("background_task_query", { id: start.result.id }, f.session);
    await started.promise;
    f.clear();
    late.resolve();
    expect((await result).status).toBe("error");
});
it("does not share private task results across users with the same native channel ID", async () => {
    const f = await fixture(),
        d = deferred();
    add(f, async () => {
        await d.promise;
        return { status: "success" };
    });
    const first = f.bot.session({ channel: { id: "shared-private-channel", type: 1 }, user: { id: "one" } });
    const other = f.bot.session({ channel: { id: "shared-private-channel", type: 1 }, user: { id: "two" } });
    const start: any = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, first);
    expect(start.status).toBe("success");
    expect((await f.tools.invoke("background_task_query", { id: start.result.id }, other)).status).toBe("error");
    d.resolve();
    await drain();
});
it("retains administrator attribution for a manually submitted background tool", async () => {
    const f = await fixture();
    add(f, async () => ({ status: "success", result: "done" }));
    f.session.argv = { command: { name: "tool.invoke" } } as any;
    await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await drain();
    expect(f.completions).toHaveLength(0);
    expect(f.receipts.find((receipt) => receipt.payload.operation === "read_slow").payload.actor).toBe("admin:telegram:u");
});

it("blocks unselected background tools without changing direct calls", async () => {
    const f = await fixture();
    let calls = 0;
    add(f, async () => {
        calls++;
        return { status: "success", result: "done" };
    });
    f.config.backgroundTools.allowedTools = [];
    expect((f.tools.background!.query(f.session) as any).tools).toEqual([]);
    expect(() => f.tools.background!.start(f.session, "read_slow", {})).toThrow("该工具不允许后台执行");
    expect(calls).toBe(0);
    expect((await f.tools.invoke("read_slow", {}, f.session)).status).toBe("success");
    expect(calls).toBe(1);
});
it("does not let selection authorize a tool without background support", async () => {
    const f = await fixture();
    add(f, async () => ({ status: "success" }), false);
    expect((f.tools.background!.query(f.session) as any).tools).toEqual([]);
    expect(() => f.tools.background!.start(f.session, "read_slow", {})).toThrow("该工具不允许后台执行");
});
it("invalidates a running task result when its background permission is revoked", async () => {
    const f = await fixture(),
        d = deferred();
    add(f, async () => {
        await d.promise;
        return { status: "success", result: "stale" };
    });
    const task = f.tools.background!.start(f.session, "read_slow", {});
    await drain();
    f.config.backgroundTools.allowedTools = [];
    d.resolve();
    await drain();
    expect(f.completions).toEqual([]);
    expect(() => f.tools.background!.query(f.session, task.id)).toThrow("Background task not found");
});
it("refreshes selectable tools on registration, replacement and disposal", async () => {
    const f = await fixture(false);
    const definition = {
        name: "extra_read",
        description: "Extra read",
        background: true,
        parameters: Schema.object({}),
        execute: async () => ({ status: "success" as const }),
    };
    const removeOld = f.tools.registerTool(definition);
    const names = () => f.tools.ctx.schema.get("toolService.backgroundEligibleTools")?.inner?.list?.map((choice: any) => choice.value) ?? [];
    expect(names()).toContain("extra_read");
    const rendered = f.tools.ctx.schema.get("toolService.backgroundEligibleTools");
    expect(rendered.type).toBe("array");
    expect(rendered.meta.role).toBe("checkbox");
    expect(rendered.meta.default).toEqual(["web_search", "fetch_webpage", "get_image_description"]);
    f.tools.registerTool({ ...definition, background: false });
    expect(names()).not.toContain("extra_read");
    const removeNew = f.tools.registerTool({ ...definition });
    removeOld();
    expect(names()).toContain("extra_read");
    removeNew();
    expect(names()).not.toContain("extra_read");
});

it("keeps other instances' tool choices when a shared schema owner stops", async () => {
    const f = await fixture(false);
    let other!: ToolService;
    const fork = f.tools.ctx.plugin((scope) => {
        other = new ToolService(scope, { backgroundTools: { enabled: false } } as any, { logging: loggingStub() } as any);
        scope.on("dispose", () => other.stop());
    });
    onTestFinished(() => fork.dispose());
    add(f, async () => ({ status: "success" }));
    other.registerTool({
        name: "other_read",
        description: "Other read",
        background: true,
        parameters: Schema.object({}),
        execute: async () => ({ status: "success" }),
    });
    const names = () => f.tools.ctx.schema.get("toolService.backgroundEligibleTools").inner!.list!.map((choice) => choice.value);
    expect(names()).toContain("other_read");
    expect(names()).toContain("read_slow");
    await fork.dispose();
    expect(names()).not.toContain("other_read");
    expect(names()).toContain("read_slow");
});
it("transforms background input exactly once through the ordinary invocation path", async () => {
    const f = await fixture();
    let calls = 0;
    f.tools.registerTool({
        name: "read_slow",
        description: "read",
        background: true,
        parameters: Schema.object({ value: Schema.transform(Schema.string(), JSON.parse) }),
        execute: async ({ value }) => {
            calls++;
            return { status: "success", result: value };
        },
    });
    const started = await f.tools.invoke("background_task_start", { tool: "read_slow", params: { value: '{"answer":42}' } }, f.session);
    await drain();
    const task: any = await f.tools.invoke("background_task_query", { id: started.result.id }, f.session);
    expect(task.result).toMatchObject({ state: "succeeded", result: { result: { answer: 42 } } });
    expect(calls).toBe(1);
});

it("rechecks an extension owner's filter for discovery, execution and completed background reads", async () => {
    const f = await fixture(),
        d = deferred();
    let allowed = true,
        calls = 0;
    f.tools.registerTool(
        {
            name: "read_slow",
            description: "read",
            background: true,
            parameters: Schema.object({}),
            execute: async () => {
                calls++;
                return d.promise;
            },
        },
        f.bot.ctx.intersect(() => allowed),
    );
    const task = f.tools.background!.start(f.session, "read_slow", {});
    await drain();
    allowed = false;
    expect(f.tools.getAvailableTools(f.session).some((tool) => tool.name === "read_slow")).toBe(false);
    expect((await f.tools.invoke("read_slow", {}, f.session)).status).toBe("error");
    d.resolve({ status: "success", result: "restricted" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await drain();
    expect(calls).toBe(1);
    expect(() => f.tools.background!.query(f.session, task.id)).toThrow(Error);
    expect(f.completions).toHaveLength(0);
});

it("rejects stale background result reads while keeping result-free task listings", async () => {
    const f = await fixture();
    let current = true;
    f.tools.registerTool({
        name: "read_slow",
        description: "read",
        background: true,
        parameters: Schema.object({}),
        isResultCurrent: async () => current,
        execute: async () => ({ status: "success", result: "restricted", metadata: { personMemorySnapshot: "old" } }),
    });
    const start = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await vi.waitFor(() => expect(f.tools.background!.query(f.session, start.result.id)).toMatchObject({ state: "succeeded" }));
    expect((await f.tools.invoke("background_task_query", { id: start.result.id }, f.session)).status).toBe("success");
    current = false;
    const read = await f.tools.invoke("background_task_query", { id: start.result.id }, f.session);
    expect(read.status).toBe("error");
    expect(JSON.stringify(read)).not.toContain("restricted");
    const list = await f.tools.invoke("background_task_query", {}, f.session);
    expect(list.status).toBe("success");
    expect(JSON.stringify(list)).not.toContain("restricted");
});

it("invalidates an already published completion after its extension owner is filtered out", async () => {
    const f = await fixture();
    let allowed = true;
    f.tools.registerTool(
        {
            name: "read_slow",
            description: "read",
            background: true,
            parameters: Schema.object({}),
            execute: async () => ({ status: "success", result: "private result" }),
        },
        f.bot.ctx.intersect(() => allowed),
    );
    const task = f.tools.background!.start(f.session, "read_slow", {});
    await vi.waitFor(() => expect(f.completions).toHaveLength(1));
    const payload = f.completions[0].s.payload;
    expect(f.tools.background!.isCompletionCurrent(f.session, payload)).toBe(true);
    allowed = false;
    expect(f.tools.background!.isCompletionCurrent(f.session, payload)).toBe(false);
    expect(f.tools.background!.consumeCompletion(f.session, payload)).toBeUndefined();
    expect(() => f.tools.background!.query(f.session, task.id)).toThrow(/permission|authorization|not found|权限|失效|不存在/i);
});

it("preserves attached-image evidence without inheriting a foreground cancellation signal", async () => {
    const f = await fixture();
    const job = deferred();
    let signal!: AbortSignal, imageIds: readonly string[] | undefined;
    const foreground = new AbortController();
    f.tools.registerTool({
        name: "read_slow",
        description: "read",
        background: true,
        parameters: Schema.object({}),
        execute: async (args) => {
            signal = args.toolContext!.signal!;
            imageIds = args.toolContext?.attachedImageIds;
            return job.promise;
        },
    });
    const receipt = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session, {
        attachedImageIds: ["actual-image"],
        signal: foreground.signal,
    });
    await drain();
    foreground.abort();
    expect(signal.aborted).toBe(false);
    expect(imageIds).toEqual(["actual-image"]);
    job.resolve({ status: "success", result: "done" });
    await vi.waitFor(() => expect(f.tools.background!.query(f.session, receipt.result.id)).toMatchObject({ state: "succeeded" }));
});

it("cannot bypass a request-specific vision policy through background_task_start or its tool listing", async () => {
    const f = await fixture();
    let calls = 0;
    f.tools.registerTool({
        name: "read_slow",
        description: "read",
        background: true,
        parameters: Schema.object({}),
        isAvailable: (context) => !context?.attachedImageIds?.length,
        execute: async () => {
            calls++;
            return { status: "success" };
        },
    });
    const context = { attachedImageIds: ["actual-image"] };
    expect((await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session, context)).status).toBe("error");
    const listing = await f.tools.invoke("background_task_query", {}, f.session, context);
    expect(listing.result.tools).not.toContain("read_slow");
    expect(calls).toBe(0);
});

it("applies a dedicated background budget while retaining the occupied execution slot", async () => {
    const f = await fixture(true, 1);
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    f.config.advanced = { toolTimeouts: { read_slow: 15 } };
    const job = deferred();
    let signal!: AbortSignal;
    add(f, async (args: any) => {
        signal = args.toolContext.signal;
        return job.promise;
    });
    const receipt = await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session);
    await vi.advanceTimersByTimeAsync(16);
    expect(signal.aborted).toBe(true);
    expect(f.tools.background!.query(f.session, receipt.result.id)).toMatchObject({ state: "cancelling" });
    expect((await f.tools.invoke("background_task_start", { tool: "read_slow", params: {} }, f.session)).result.state).toBe("queued");
    job.resolve({ status: "success", result: "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tools.background!.query(f.session, receipt.result.id)).toMatchObject({ state: "failed", error: "Background task timeout (15ms)" });
});

it("resumes with the original caller and scoped results while an independent prefetch remains pending", async () => {
    const f = await fixture();
    const wait = deferred();
    add(f, async ({ value }: { value: string }) => {
        if (value === "prefetch") await wait.promise;
        return { status: "success", result: value };
    });
    const context = { requestId: "turn" };
    await f.tools.invoke("background_task_start", { tool: "read_slow", purpose: "prefetch", params: { value: "prefetch" } }, f.session, context);
    await f.tools.invoke("background_task_start", { tool: "read_slow", params: { value: "answer" } }, f.session, context);
    f.tools.background!.sealRequest(f.session, "turn");
    await vi.waitFor(() => expect(f.completions).toHaveLength(1));
    expect(await f.tools.background!.readContinuation(f.session, f.completions[0].s.payload)).toMatchObject({
        requestId: "turn",
        originalMessageId: "m",
        requesterId: "u",
        tasks: [{ tool: "read_slow", state: "succeeded", resultPreview: "answer" }],
    });
    wait.resolve();
    await drain();
    expect(f.completions).toHaveLength(1);
});

it.each(["serialized", "wrong-session", "old-request"])("protects a pending continuation against release via %s", async (mode) => {
    const f = await fixture(true, 1, 1);
    add(f, async ({ value }: { value: string }) => ({ status: "success", result: value }));
    const background = f.tools.background!;
    const complete = async (value: string) => {
        background.start(f.session, "read_slow", { value }, "same");
        background.sealRequest(f.session, "same");
        await vi.waitFor(() => expect(f.completions).toHaveLength(1));
        return f.completions.shift().s.payload;
    };
    const readThenEvict = async () => {
        const old = await complete("old");
        expect((await background.readContinuation(f.session, old)).tasks[0].resultPreview).toBe("old");
        const spacer = background.start(f.session, "read_slow", {}, undefined, undefined, "prefetch");
        await vi.waitFor(() => expect(background.query(f.session, spacer.id)).toMatchObject({ state: "succeeded" }));
        return old;
    };
    const previous = mode === "old-request" ? await readThenEvict() : undefined;
    const current = await complete("new");
    if (mode === "wrong-session") {
        const other = f.bot.session({ type: "message", channel: { id: "7", type: 0 }, guild: { id: "-2002" }, user: { id: "u" } });
        background.consumeCompletion(other, current);
    } else {
        background.releaseCompletion(f.session, previous ?? JSON.parse(JSON.stringify(current)));
    }
    expect(() => background.start(f.session, "read_slow", {}, undefined, undefined, "prefetch")).toThrow(/retained history limit/);
    expect(background.consumeCompletion(f.session, current)).toBe(true);
    expect((await background.readContinuation(f.session, current)).tasks[0].resultPreview).toBe("new");
    expect(background.start(f.session, "read_slow", {}, undefined, undefined, "prefetch").id).toBeTruthy();
});

it("does not readmit a discarded completion from a scheduler copy", async () => {
    const f = await fixture(true, 1, 1);
    add(f, async () => ({ status: "success" }));
    const background = f.tools.background!;
    background.start(f.session, "read_slow", {});
    await vi.waitFor(() => expect(f.completions).toHaveLength(1));
    const original = f.completions[0].s.payload;
    background.releaseCompletion(f.session, { ...original });
    expect(background.consumeCompletion(f.session, original)).toBeUndefined();
    expect(background.isCompletionCurrent(f.session, original)).toBe(false);
    expect(background.start(f.session, "read_slow", {}).id).toBeTruthy();
});

it("retires an admitted completion if discarded while validating the result", async () => {
    const f = await fixture(true, 1, 1);
    const revision = deferred();
    const check = vi.fn<() => Promise<boolean>>(() => revision.promise);
    f.tools.registerTool({
        name: "read_slow",
        description: "read",
        parameters: Schema.object({}),
        execute: async () => ({ status: "success", result: "done" }),
        isResultCurrent: check,
        background: true,
    });
    const background = f.tools.background!;
    background.start(f.session, "read_slow", {});
    await vi.waitFor(() => expect(f.completions).toHaveLength(1));
    const payload = f.completions[0].s.payload;
    expect(background.consumeCompletion(f.session, payload)).toBe(true);
    const reading = background.readContinuation(f.session, payload);
    expect(check).toHaveBeenCalled();
    background.releaseCompletion(f.session, { ...payload });
    revision.resolve(true);
    await expect(reading).rejects.toThrow(/续接已失效/);
    expect(background.isCompletionCurrent(f.session, payload)).toBe(false);
    expect(background.start(f.session, "read_slow", {}).id).toBeTruthy();
});

async function delivery(maxRetained: number) {
    const f = await fixture(true, 1, maxRetained);
    f.stopCapture();
    add(f, async () => ({ status: "success", result: "done" }));
    const bg = f.tools.background!;
    const complete = async () => {
        const task = bg.start(f.session, "read_slow", {});
        await vi.waitFor(() => expect(bg.query(f.session, task.id)).toMatchObject({ state: "succeeded" }));
        return task.id;
    };
    const prefetch = () => bg.start(f.session, "read_slow", {}, undefined, undefined, "prefetch");
    const listen = (owner = "instance") => {
        const config = Config({});
        config.pendingTriggerCapacity = 1;
        config.backgroundTools = { ...f.config.backgroundTools, completionQueueCapacity: 1 };
        const core = new AgentCore(f.ctx, config, {
            logging: loggingStub(),
            world: { ...f.world, stimulusOwnerId: owner, isBotMuted: () => false } as any,
            model: { useChatGroup: () => ({}) } as any,
            prompt: {} as any,
            tool: f.tools,
            asset: {} as any,
            memory: {} as any,
        });
        onTestFinished(() => core.stop());
        return core;
    };
    return { ...f, bg, complete, prefetch, listen };
}

it.each(["absent", "observer", "foreign", "stopped", "throws"])("releases a completion without an owner: %s", async (mode) => {
    const f = await delivery(1);
    if (mode === "foreign") f.listen("another-instance");
    if (mode === "stopped") await f.listen().stop();
    if (mode !== "absent")
        f.ctx.on("agent/stimulus", (s) => {
            f.completions.push(s);
            if (mode === "throws") throw new Error("listener failed before handoff");
        });
    const id = await f.complete();
    expect(f.completions).toHaveLength(mode === "absent" ? 0 : 1);
    expect(f.bg.query(f.session, id)).toMatchObject({ state: "succeeded" });
    expect(f.prefetch().id).toBeTruthy();
    expect(f.bg.isCompletionCurrent(f.session, f.completions[0]?.payload)).toBe(false);
});

it("keeps the accepted startup completion and evicts only the overflow", async () => {
    const f = await delivery(2);
    const core = f.listen();
    f.ctx.on("agent/stimulus", (s) => {
        f.completions.push(s);
    });
    const first = await f.complete();
    const second = await f.complete();
    expect(f.bg.isCompletionCurrent(f.session, f.completions[0].payload)).toBe(true);
    expect(f.bg.isCompletionCurrent(f.session, f.completions[1].payload)).toBe(false);
    f.prefetch();
    expect(f.bg.query(f.session, first)).toMatchObject({ state: "succeeded" });
    expect(() => f.bg.query(f.session, second)).toThrow(/not found/);
    await core.stop();
    expect(f.bg.isCompletionCurrent(f.session, f.completions[0].payload)).toBe(false);
});

it("does not discard the original when a startup queue receives a copy at capacity", async () => {
    const f = await delivery(1);
    f.listen();
    f.ctx.on("agent/stimulus", (s) => {
        f.completions.push(s);
    });
    await f.complete();
    const original = f.completions[0];
    f.ctx.emit(f.session, "agent/stimulus", { ...original, payload: { ...original.payload } }, "instance");
    expect(f.bg.isCompletionCurrent(f.session, original.payload)).toBe(true);
    expect(f.prefetch).toThrow(/retained history limit/);
});

it("keeps scheduled completions through overflow and a failing observer after handoff", async () => {
    const f = await delivery(3);
    const core = f.listen();
    const hold = deferred();
    onTestFinished(() => hold.resolve());
    const cycles: string[] = [];
    (core as any).stimulusReady = true;
    (core as any).processor.runCycle = async ({ payload }: { payload: { taskIds: string[] } }) => {
        cycles.push(payload.taskIds[0]);
        await hold.promise;
        return false;
    };
    f.ctx.on("agent/stimulus", (s) => {
        f.completions.push(s);
        throw new Error("listener failed after handoff");
    });
    const first = await f.complete();
    const second = await f.complete();
    const overflow = await f.complete();
    expect(cycles).toEqual([first]);
    expect(f.completions.map((s) => f.bg.isCompletionCurrent(f.session, s.payload))).toEqual([true, true, false]);
    f.prefetch();
    expect(() => f.bg.query(f.session, overflow)).toThrow(/not found/);
    hold.resolve();
    await vi.waitFor(() => expect(cycles).toEqual([first, second]));
    await vi.waitFor(() => expect(f.completions.every((s) => !f.bg.isCompletionCurrent(f.session, s.payload))).toBe(true));
});

it("releases the pin when owner admission before scheduling fails", async () => {
    const f = await delivery(1);
    const core = f.listen();
    (core as any).stimulusReady = true;
    const check = vi.fn<() => boolean>(() => {
        throw new Error("failed mute lookup");
    });
    (core as any).worldState.isBotMuted = check;
    await f.complete();
    expect(check).toHaveBeenCalledOnce();
    expect(f.prefetch().id).toBeTruthy();
});

it("ignores a stale duplicate instead of retiring the running completion", async () => {
    const f = await delivery(1);
    const core = f.listen();
    const hold = deferred();
    onTestFinished(() => hold.resolve());
    const run = vi.fn<() => Promise<boolean>>(async () => {
        await hold.promise;
        return true;
    });
    (core as any).stimulusReady = true;
    (core as any).processor.runCycle = run;
    f.ctx.on("agent/stimulus", (s) => {
        f.completions.push(s);
    });
    await f.complete();
    expect(run).toHaveBeenCalledOnce();
    const original = f.completions[0];
    f.ctx.emit(f.session, "agent/stimulus", { ...original, historyGeneration: -1, payload: { ...original.payload } }, "instance");
    expect(f.bg.isCompletionCurrent(f.session, original.payload)).toBe(true);
    expect(f.prefetch).toThrow(/retained history limit/);
    hold.resolve();
    await vi.waitFor(() => expect(f.bg.isCompletionCurrent(f.session, original.payload)).toBe(false));
    expect(run).toHaveBeenCalledOnce();
    expect(f.prefetch().id).toBeTruthy();
});

it.each(["generation", "mute"])("continues startup replay and frees a rejected completion on %s lookup failure", async (lookup) => {
    const f = await delivery(2);
    const core = f.listen();
    (core as any).config.pendingTriggerCapacity = 2;
    const cycles: string[] = [];
    (core as any).processor.runCycle = async ({ payload }: { payload: { taskIds: string[] } }) => {
        cycles.push(payload.taskIds[0]);
        return false;
    };
    f.ctx.on("agent/stimulus", (s) => {
        f.completions.push(s);
    });
    await f.complete();
    const kept = await f.complete();
    expect(f.prefetch).toThrow(/retained history limit/);
    const fail = () => {
        throw new Error("first buffered completion failed: " + lookup);
    };
    if (lookup === "generation") vi.spyOn(f.world.l2_manager, "getHistoryGeneration").mockImplementationOnce(fail);
    else vi.spyOn((core as any).worldState, "isBotMuted").mockImplementationOnce(fail);
    (core as any).stimulusReady = true;
    (core as any).drainBufferedStimuli();
    await vi.waitFor(() => expect(cycles).toEqual([kept]));
    await vi.waitFor(() => expect(f.completions.every((s) => !f.bg.isCompletionCurrent(f.session, s.payload))).toBe(true));
    expect(f.prefetch().id).toBeTruthy();
});
