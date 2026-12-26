import { expect, it, vi } from "vitest";

import { ReplyControl } from "../src/agent/reply-control";
import { checkConfiguration, findModelConfigurationIssues } from "../src/commands/config-check";
import { sanitizeCrossProtocolToolHistory, toolId } from "../src/model/native/shared";
import { historyCoordinator } from "../src/world/history-coordinator";
import { SemanticMemoryManager } from "../src/world/l2-semantic-memory";
it("isolates guild tasks and revalidates snapshots after a revision change", async () => {
    const { BackgroundTools } = await import("../src/extension/background-tools");
    const emitted: any[] = [];
    const ctx: any = {
        filter: () => true,
        bots: [
            {
                platform: "onebot",
                selfId: "bot1",
                ctx: { scope: { isActive: true } },
                session(raw: any) {
                    return { ...raw, bot: this, toJSON: () => raw };
                },
            },
        ],
        emit: (event: string, ...args: any[]) => {
            const stimulus = args[1];
            if (manager.acceptCompletion(stimulus.session, stimulus.payload)) emitted.push({ event, args });
        },
    };
    const world: any = {
        stimulusOwnerId: "instance",
        isChannelAllowed: () => true,
        isBotMuted: () => false,
        l2_manager: {
            getHistoryGeneration: () => 1,
            watchHistory: () => () => {},
        },
        recordSystemEvent: async () => true,
    };
    let counter = 0;
    let current = true;
    const toolDef: any = {
        name: "slow_tool",
        isResultCurrent: async () => current,
        parameters: (v: any) => v ?? {},
        background: true,
    };
    const tools: any = {
        registerTool: () => () => {},
        getTool: () => toolDef,
        getExecutionTimeout: () => 5000,
        invoke: async () => ({ status: "success", result: `done-value-${++counter}` }),
    };
    const bgConfig: any = {
        enabled: true,
        allowedTools: ["slow_tool"],
        completion: "next_cycle",
        settlement: "request",
        willingness: { succeeded: 2, failed: 0, cancelled: 0 },
        maxConcurrent: 4,
        maxRetained: 1,
        timeoutMs: 5000,
    };
    const manager = new BackgroundTools(ctx, bgConfig, world, tools);
    const session: any = {
        platform: "onebot",
        selfId: "bot1",
        channelId: "ch1",
        guildId: "g1",
        isDirect: false,
        userId: "u1",
        messageId: "m1",
        content: "check status",
        toJSON: () => ({
            platform: "onebot",
            selfId: "bot1",
            channelId: "ch1",
            guildId: "g1",
            isDirect: false,
            userId: "u1",
            messageId: "m1",
            content: "check status",
        }),
    };
    const started = manager.start(session, "slow_tool", {}, "req-multi-turn", undefined, "resume");
    manager.sealRequest(session, "req-multi-turn");
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    expect(emitted).toHaveLength(1);
    const payload = emitted[0].args[1].payload;

    const first = await manager.readContinuation(session, payload);
    expect(first.tasks[0].resultPreview).toBe("done-value-1");

    expect.soft(() => manager.query({ ...session, guildId: "g2" }, started.id)).toThrow();
    current = false;
    expect(JSON.stringify(await manager.readContinuation(session, payload))).not.toContain("done-value-1");
    manager.dispose();
});
it("concurrent resume then pause keeps runtime in sync with durable rule", async () => {
    const t = { platform: "onebot", selfId: "a", channelId: "1" },
        db = new Map();
    const r = new ReplyControl(
        {
            load: async () => [],
            save: async (x) => {
                db.set(x.id, x);
            },
            remove: async (id) => {
                db.delete(id);
            },
        },
        () => {},
        async () => {},
    );
    await r.set(t, ["all"], null);
    await Promise.all([r.resume(t), r.set(t, ["text"], null)]);
    expect(r.peek(t)).toEqual([...db.values()][0]);
});
it("successful prior actions must not be reclassified as not executed", () => {
    const id = toolId("gemini-native", "1", []);
    const messages = [
        { role: "assistant", tool_calls: [{ id, function: { name: "send_message", arguments: "{}" } }] },
        { role: "tool", tool_call_id: id, content: JSON.stringify({ status: "success", executed: true }) },
    ];
    expect(JSON.stringify(sanitizeCrossProtocolToolHistory(messages, "anthropic-native"))).toContain("send_message: 已成功执行");
});
it("hot upgrade reusing same database", () => {
    const db = {};
    const before = historyCoordinator(db);
    Reflect.deleteProperty(before, "clearTimestamps");
    const coordination = historyCoordinator(db);
    expect(coordination).toBe(before);
    const m = Object.assign(Object.create(SemanticMemoryManager.prototype), { coordination, channelTypes: coordination.channelTypes });
    expect(m.getLastHistoryClearAt({ platform: "onebot", channelId: "123" })).toBeUndefined();
});
it("conf.check reports invalid extra provider", () => {
    const config: any = {
        providers: [
            { name: "a", models: [{ modelId: "m" }] },
            { name: "b", models: [] },
        ],
        modelGroups: [{ name: "g", models: [{ providerName: "a", modelId: "m" }] }],
        task: { chat: "g" },
    };
    expect(findModelConfigurationIssues(config)).toHaveLength(1);
    expect(checkConfiguration(config)).not.toContain("未发现模型引用或任务分配错误");
});

it("bounds image waiters and hands the slot to the next queued job", async () => {
    const { ImageProcessor } = await import("../src/asset/image-processor");
    const pool = new ImageProcessor({} as any, {} as any, 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const jobs = Array.from({ length: 5 }, () => pool["withSlot"](() => gate));
    await expect(pool["withSlot"](() => gate)).rejects.toThrow("队列已满");
    release();
    await Promise.all(jobs);
    expect(await pool["withSlot"](async () => 42)).toBe(42);
});
it("keeps the previous rule if a replacement cannot be saved", async () => {
    const save = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("disk"));
    const r = new ReplyControl(
        { load: async () => [], save, remove: async () => {} },
        () => {},
        async () => {},
    );
    const t = { platform: "onebot", selfId: "b", channelId: "g" };
    await r.set(t, ["all"], null);
    await expect(r.set(t, ["text"], null)).rejects.toThrow("disk");
    expect(r.peek(t)?.blocked).toEqual(["all"]);
});
