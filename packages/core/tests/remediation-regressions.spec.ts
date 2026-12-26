import { describe, expect, it, vi } from "vitest";

import { Config } from "../src/config";
import { BackgroundTaskRegistry, type BackgroundTaskSettlement } from "../src/extension/background-tasks";
import { normalizeLoggerName } from "../src/logger";
import { ModelService } from "../src/model/service";
import { InMemoryCosineVectorAdapter } from "../src/world/l2-semantic-memory";

function hasStreamActionField(node: any): boolean {
    if (!node || typeof node !== "object") return false;
    if (node.dict && "streamAction" in node.dict) return true;
    if (Array.isArray(node.list)) return node.list.some(hasStreamActionField);
    if (node.inner) return hasStreamActionField(node.inner);
    return false;
}

describe("v3-dev remediation regressions", () => {
    it("removes streamAction from Koishi user-facing Config schema", () => {
        const schema = Config as unknown as { list?: Array<{ dict?: Record<string, unknown> }> };
        expect(hasStreamActionField(schema)).toBe(false);
    });

    it("protects pending continuation background tasks from LRU eviction until released", async () => {
        const settled: BackgroundTaskSettlement[] = [];
        const registry = new BackgroundTaskRegistry({ maxConcurrent: 4, maxRetained: 1, timeoutMs: 5000, settlement: "request" }, (event) => {
            settled.push(event);
        });
        try {
            registry.start("owner-1", "req-resume", "web_search", async () => ({ ok: true }), undefined, undefined, true);
            registry.sealRequest("owner-1", "req-resume");
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(settled.map((event) => event.requestId)).toEqual(["req-resume"]);

            expect(() => registry.start("owner-1", "req-2", "web_search", async () => ({ ok: true }))).toThrow(
                "Background task retained history limit reached",
            );

            registry.releaseContinuation(settled[0]);
            const next = registry.start("owner-1", "req-2", "web_search", async () => ({ ok: true }));
            expect(next.requestId).toBe("req-2");
        } finally {
            registry.dispose();
        }
    });

    it("normalizes legacy Chinese bracket logger names into yesimbot:* hierarchy", () => {
        expect(normalizeLoggerName("[智能体核心]")).toBe("yesimbot:agent");
        expect(normalizeLoggerName("[核心记忆] [persona]")).toBe("yesimbot:memory:persona");
        expect(normalizeLoggerName("[模型组][default]")).toBe("yesimbot:model:group:default");
        expect(normalizeLoggerName("[L2-语义记忆]")).toBe("yesimbot:world:l2");
        expect(normalizeLoggerName("yesimbot")).toBe("yesimbot");
    });

    it("scores L2 semantic candidates via pluggable VectorIndexAdapter", () => {
        const adapter = new InMemoryCosineVectorAdapter();
        const now = new Date();
        const chunks = [
            { id: "c1", platform: "onebot", channelId: "g1", content: "match", startTimestamp: now, endTimestamp: now, embedding: [1, 0] },
            { id: "c2", platform: "onebot", channelId: "g1", content: "miss", startTimestamp: now, endTimestamp: now, embedding: [0, 1] },
        ] as any[];
        const hits = adapter.score([1, 0], chunks, 0.8);
        expect(hits.map((item) => item.chunk.id)).toEqual(["c1"]);
        expect(hits[0].similarity).toBeCloseTo(1, 5);
    });
});

describe("Codex round-2 regressions", () => {
    it("ModelService.useEmbeddingGroup respects resolvedTasks fallback", async () => {
        const { TaskType } = await import("../src/model/config");
        const fake: any = Object.create(ModelService.prototype);
        fake.ctx = {
            logger: () => ({
                debug: vi.fn(),
                info: vi.fn(),
                warn: vi.fn(),
                error: vi.fn(),
                extend: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
            }),
        };
        fake.config = {
            task: {},
            modelGroups: [{ name: "fallback-embed-group", models: [{ providerName: "p1", modelId: "m1" }] }],
        };
        fake.resolvedTasks = new Map([[TaskType.Embedding, "fallback-embed-group"]]);
        fake.logger = { warn: vi.fn(), error: vi.fn() };
        fake.logging = { getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
        fake.getEmbedModel = vi.fn(() => ({ id: "m1", modelId: "m1", providerName: "p1", config: {} }));

        const switcher = fake.useEmbeddingGroup(TaskType.Embedding);
        expect(fake.logger.error).not.toHaveBeenCalled();
        expect(switcher).toBeDefined();
    });

    it("BackgroundTools.readContinuation caches snapshot across multiple heartbeat reads and releaseCompletion unpins", async () => {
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
        const toolDef: any = {
            name: "slow_tool",
            parameters: (v: any) => v ?? {},
            background: true,
        };
        const tools: any = {
            registerTool: vi.fn(() => () => {}),
            getTool: () => toolDef,
            getExecutionTimeout: () => 5000,
            invoke: vi.fn(async () => ({ status: "success", result: `done-value-${++counter}` })),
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
        await new Promise((r) => setTimeout(r, 40));
        expect(emitted).toHaveLength(1);
        const payload = emitted[0].args[1].payload;

        const first = await manager.readContinuation(session, payload);
        expect(first.tasks[0].resultPreview).toBe("done-value-1");

        // Trigger LRU eviction of completed task now that continuation pin is released
        const secondStarted = manager.start(session, "slow_tool", {}, "req-evict", undefined, "prefetch");
        await new Promise((r) => setTimeout(r, 40));
        expect(secondStarted.id).not.toBe(started.id);

        // Subsequent heartbeat turn reading the same continuation payload still succeeds via cached snapshot
        const secondRead = await manager.readContinuation(session, payload);
        expect(secondRead.tasks[0].resultPreview).toBe("done-value-1");

        // Test releaseCompletion unpins discarded stimulus so LRU can evict
        emitted.length = 0;
        const discarded = manager.start(session, "slow_tool", {}, "req-discard", undefined, "resume");
        manager.sealRequest(session, "req-discard");
        await new Promise((r) => setTimeout(r, 40));
        expect(emitted).toHaveLength(1);
        const discardedPayload = emitted[0].args[1].payload;
        manager.releaseCompletion(session, discardedPayload);
        manager.start(session, "slow_tool", {}, "req-evict-2", undefined, "prefetch");
        await new Promise((r) => setTimeout(r, 40));
        expect(() => manager.query(session, discarded.id)).toThrow();
    });
});
