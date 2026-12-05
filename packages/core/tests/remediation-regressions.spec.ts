import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { BackgroundTaskRegistry } from "../src/extension/background-tasks";
import { normalizeLoggerName } from "../src/logger";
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
        const settled: string[] = [];
        const registry = new BackgroundTaskRegistry({ maxConcurrent: 4, maxRetained: 1, timeoutMs: 5000, settlement: "request" }, (event) => {
            settled.push(event.requestId);
        });
        try {
            registry.start("owner-1", "req-resume", "web_search", async () => ({ ok: true }), undefined, undefined, true);
            registry.sealRequest("owner-1", "req-resume");
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(settled).toEqual(["req-resume"]);

            expect(() => registry.start("owner-1", "req-2", "web_search", async () => ({ ok: true }))).toThrow(
                "Background task retained history limit reached",
            );

            registry.releaseContinuation("owner-1", "req-resume");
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
