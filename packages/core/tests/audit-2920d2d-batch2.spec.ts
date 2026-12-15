import memory from "@koishijs/plugin-database-memory";
import { Context } from "koishi";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentCore } from "../src/agent/agent-core";
import { ReplyControl, replyKey } from "../src/agent/reply-control";
import { WillingnessManager } from "../src/agent/willing";
import { Config } from "../src/config";
import { BackgroundTaskRegistry } from "../src/extension/background-tasks";
import { ChatModel } from "../src/model/chat-model";
import { ModelAbility } from "../src/model/config";
import { createNativeFetch } from "../src/model/native-fetch";
import { sanitizeCrossProtocolToolHistory, toolId } from "../src/model/native/shared";
import { ChatModelSwitcher, ModelService } from "../src/model/service";
import { TableName } from "../src/shared/constants";
import { SemanticMemoryManager } from "../src/world/l2-semantic-memory";
import { OneBotHistoryBackfill } from "../src/world/onebot-history";
import { loggingStub, stubCtx } from "./helpers/yesimbot";

const apps: Context[] = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const app of apps.splice(0)) await app.stop();
});

describe("audit 2920d2d batch 2 (#08, #09, #10, #11, #12, #14)", () => {
    it("#08: recomputes group settlement when an invalidated sibling is removed and allows evicting remaining terminal siblings without releasing running slots early", async () => {
        const settlements: unknown[] = [];
        const registry = new BackgroundTaskRegistry({ maxConcurrent: 1, maxRetained: 2, timeoutMs: 5000, settlement: "request" }, (event) => {
            settlements.push(event);
        });

        let releaseT2!: () => void;
        let t2Valid = true;
        let t2Started = false;
        let t3Started = false;

        const t1 = registry.start(
            "owner",
            "req-1",
            "toolA",
            async () => "ok-1",
            () => true,
            5000,
            true,
        );
        const t2 = registry.start(
            "owner",
            "req-1",
            "toolB",
            async () => {
                t2Started = true;
                await new Promise<void>((resolve) => {
                    releaseT2 = resolve;
                });
                return "ok-2";
            },
            () => t2Valid,
            5000,
            true,
        );
        registry.sealRequest("owner", "req-1");

        await vi.waitFor(() => expect(registry.query("owner", t1.id).state).toBe("succeeded"));
        await vi.waitFor(() => expect(t2Started).toBe(true));

        // Invalidate T2 while T2 is still running. T2's concurrency slot must NOT be released until T2 settles.
        t2Valid = false;
        const t3 = registry.start(
            "owner",
            "req-2",
            "toolC",
            async () => {
                t3Started = true;
                return "ok-3";
            },
            () => true,
            5000,
            false,
        );
        registry.sealRequest("owner", "req-2");
        await Promise.resolve();
        expect(t3Started).toBe(false); // Concurrency slot still held by running T2

        // Now T2 finishes -> T2 is removed, req-1 settles as invalid (no settlement event), T3 launches
        releaseT2();
        await vi.waitFor(() => expect(t3Started).toBe(true));
        await vi.waitFor(() => expect(registry.query("owner", t3.id).state).toBe("succeeded"));
        expect(settlements.filter((e: any) => e.requestId === "req-1")).toHaveLength(0);

        // Retaining capacity (maxRetained=2) must be able to evict T1 cleanly when new tasks arrive
        const t4 = registry.start(
            "owner",
            "req-3",
            "toolD",
            async () => "ok-4",
            () => true,
            5000,
            false,
        );
        registry.sealRequest("owner", "req-3");
        await vi.waitFor(() => expect(registry.query("owner", t4.id).state).toBe("succeeded"));

        const t5 = registry.start(
            "owner",
            "req-4",
            "toolE",
            async () => "ok-5",
            () => true,
            5000,
            false,
        );
        registry.sealRequest("owner", "req-4");
        await vi.waitFor(() => expect(registry.query("owner", t5.id).state).toBe("succeeded"));
        registry.dispose();
    });

    it("#09: ReplyControl.resume does not mutate memory on storage failure and does not invalidate on no-op", async () => {
        const target = { platform: "onebot", selfId: "bot", channelId: "group-1" };
        const rows = new Map<string, any>();
        let failRemove = false;
        const changes: string[] = [];
        const recorded: string[] = [];
        const removeCalls: string[] = [];

        const control = new ReplyControl(
            {
                load: async () => [...rows.values()],
                save: async (rule) => {
                    rows.set(rule.id, structuredClone(rule));
                },
                remove: async (id) => {
                    removeCalls.push(id);
                    if (failRemove) throw new Error("db unavailable");
                    rows.delete(id);
                },
            },
            (_t, reason) => changes.push(reason),
            async (_t, reason) => {
                recorded.push(reason);
            },
            () => 1000,
        );

        // 1. No-op resume when no rule exists: no invalidation, no storage delete, no audit record
        const tokenBeforeNoop = control.token(target);
        expect(await control.resume(target)).toBe(false);
        expect(control.token(target)).toBe(tokenBeforeNoop);
        expect(changes).toEqual([]);
        expect(removeCalls).toEqual([]);
        expect(recorded).toEqual([]);

        // 2. Active rule + storage.remove failure: memory & generation stay unchanged
        await control.set(target, ["all"], 60_000);
        const tokenAfterSet = control.token(target);
        expect(changes).toEqual(["pause"]);
        failRemove = true;
        await expect(control.resume(target)).rejects.toThrow("db unavailable");
        expect(control.get(target)).toBeDefined();
        expect(control.allowed(target, ["text"])).toEqual([]);
        expect(control.token(target)).toBe(tokenAfterSet);
        expect(changes).toEqual(["pause"]);

        // 3. Subsequent resume succeeds once DB recovers
        failRemove = false;
        expect(await control.resume(target)).toBe(true);
        expect(control.get(target)).toBeUndefined();
        expect(changes).toEqual(["pause", "resume"]);
        expect(recorded).toEqual(["pause", "resume"]);
    });

    it("#10: sanitizes Gemini native tool correction history when failing over to Anthropic native model", async () => {
        const geminiCallId = toolId("gemini-native", "gem-call-1", [{ thoughtSignature: "sig-xyz", functionCall: { name: "lookup", args: {} } }]);
        const messages: any[] = [
            { role: "system", content: "You are helpful." },
            { role: "user", content: "Check weather" },
            {
                role: "assistant",
                content: "",
                tool_calls: [{ id: geminiCallId, type: "function", function: { name: "lookup", arguments: "{}" } }],
            },
            {
                role: "tool",
                tool_call_id: geminiCallId,
                content: JSON.stringify({ status: "error", executed: false, error: { reason: "invalid_arguments", path: ["city"] } }),
            },
            { role: "system", content: "上一轮工具调用校验失败" },
        ];

        // Same-protocol Gemini preserves native history untouched
        const forGemini = sanitizeCrossProtocolToolHistory(messages, "gemini-native");
        expect(forGemini.some((m) => m.role === "assistant" && m.tool_calls?.[0]?.id === geminiCallId)).toBe(true);
        expect(forGemini.some((m) => m.role === "tool" && m.tool_call_id === geminiCallId)).toBe(true);

        // Cross-protocol Anthropic strips Gemini native pairs and injects neutral summary
        const forAnthropic = sanitizeCrossProtocolToolHistory(messages, "anthropic-native");
        expect(forAnthropic.some((m) => m.role === "tool")).toBe(false);
        expect(forAnthropic.some((m) => m.tool_calls?.length)).toBe(false);
        expect(JSON.stringify(forAnthropic)).not.toContain("yib-native:");
        expect(forAnthropic.some((m) => m.role === "system" && String(m.content).includes("lookup"))).toBe(true);

        // End-to-end failover through ChatModelSwitcher from Gemini native (500) -> Anthropic native (200)
        const logger: any = { extend: () => logger, debug() {}, info() {}, warn() {}, error() {}, success() {} };
        const ctx: any = stubCtx({ logging: { getLogger: () => logger } });
        const geminiFetch = createNativeFetch(
            { name: "gem", type: "Google Gemini", apiKey: "g-key", baseURL: "https://gem.invalid/v1beta", models: [] } as any,
            async () => new Response("upstream error", { status: 500 }),
        );
        let anthropicPayload: any;
        const anthropicFetch = createNativeFetch(
            { name: "ant", type: "Anthropic", apiKey: "a-key", baseURL: "https://ant.invalid/v1", models: [] } as any,
            async (_url, init) => {
                anthropicPayload = JSON.parse(String(init?.body));
                return new Response(
                    JSON.stringify({
                        id: "msg_1",
                        type: "message",
                        role: "assistant",
                        stop_reason: "tool_use",
                        content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { city: "Tokyo" } }],
                        usage: { input_tokens: 10, output_tokens: 5 },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            },
        );
        const gemModel = new ChatModel(
            ctx,
            (m) => ({ model: m, baseURL: "https://gem.invalid/v1beta/", apiKey: "g-key" }),
            { providerName: "gem", modelId: "gemini-2.5", abilities: [ModelAbility.Chat], parameters: { stream: false }, retryPolicy: { maxRetries: 0 } },
            geminiFetch,
            loggingStub(logger),
        );
        const antModel = new ChatModel(
            ctx,
            (m) => ({ model: m, baseURL: "https://ant.invalid/v1/", apiKey: "a-key" }),
            { providerName: "ant", modelId: "claude-4", abilities: [ModelAbility.Chat], parameters: { stream: false }, retryPolicy: { maxRetries: 0 } },
            anthropicFetch,
            loggingStub(logger),
        );
        const switcher = new ChatModelSwitcher(
            ctx,
            {
                name: "mixed",
                models: [
                    { providerName: "gem", modelId: "gemini-2.5" },
                    { providerName: "ant", modelId: "claude-4" },
                ],
            },
            (p) => (p === "gem" ? gemModel : antModel),
            loggingStub(logger),
        );

        const res = await switcher.chat({
            messages,
            tools: [
                {
                    type: "function",
                    function: { name: "lookup", description: "lookup", parameters: { type: "object", properties: { city: { type: "string" } } } },
                } as any,
            ],
            toolChoice: "required",
            singleStep: true,
            stream: false,
        });
        expect(res.toolCalls).toHaveLength(1);
        expect(res.toolCalls[0].toolName).toBe("lookup");
        expect(JSON.stringify(anthropicPayload)).not.toContain("yib-native:");
    });

    it("#11: ModelService.useChatModel reuses circuit breaker state per (provider, model) while isolating instances", async () => {
        const makeService = () => {
            const logger: any = { extend: () => logger, debug() {}, info() {}, warn() {}, error() {}, success() {} };
            const ctx: any = stubCtx({ logging: { getLogger: () => logger } }, { notifier: { create: vi.fn() }, schema: { set: vi.fn() } });
            const config = Config({
                providers: [
                    {
                        name: "p1",
                        type: "OpenAI",
                        apiKey: "k",
                        baseURL: "https://breaker.invalid/v1",
                        models: [
                            {
                                modelId: "m1",
                                abilities: [ModelAbility.Chat],
                                parameters: { stream: false },
                                retryPolicy: { maxRetries: 0 },
                                circuitBreakerPolicy: { failureThreshold: 2, cooldownSeconds: 60 },
                            },
                        ],
                    },
                ],
                modelGroups: [{ name: "g1", models: [{ providerName: "p1", modelId: "m1" }] }],
                task: { chat: "g1" },
            } as any);
            const service = new ModelService(ctx, config, loggingStub(logger));
            let attempts = 0;
            const underlying = service.getChatModel("p1", "m1")!;
            (underlying as any).chat = async () => {
                attempts++;
                throw new Error("upstream down");
            };
            // Replace provider's getChatModel to return our spy model
            const provider = (service as any).providerInstances.get("p1");
            provider.getChatModel = () => underlying;
            return { service, getAttempts: () => attempts };
        };

        const s1 = makeService();
        // Each call goes through a fresh useChatModel(...) handle; failures must accumulate
        await expect(s1.service.useChatModel("p1", "m1")!.chat({ messages: [{ role: "user", content: "1" }] })).rejects.toThrow();
        await expect(s1.service.useChatModel("p1", "m1")!.chat({ messages: [{ role: "user", content: "2" }] })).rejects.toThrow();
        expect(s1.getAttempts()).toBe(2);

        // 3rd call must be short-circuited by the open breaker without calling underlying model again
        await expect(s1.service.useChatModel("p1", "m1")!.chat({ messages: [{ role: "user", content: "3" }] })).rejects.toThrow();
        expect(s1.getAttempts()).toBe(2);

        // A separate ModelService instance remains completely isolated (breaker closed)
        const s2 = makeService();
        await expect(s2.service.useChatModel("p1", "m1")!.chat({ messages: [{ role: "user", content: "1" }] })).rejects.toThrow();
        expect(s2.getAttempts()).toBe(1);
    });

    it("#12: OneBotHistoryBackfill anchors post-clear floor to clear completion time rather than first sync time", async () => {
        const ctx = new Context();
        apps.push(ctx);
        ctx.plugin(memory);
        await ctx.start();

        let nowMs = 100_000;
        vi.spyOn(Date, "now").mockImplementation(() => nowMs);

        const l2 = new SemanticMemoryManager(
            ctx,
            Config({}).l2_memory ? ({ l2_memory: { enabled: false } } as any) : ({ l2_memory: { enabled: false } } as any),
            loggingStub(),
            { useEmbeddingGroup: () => undefined } as any,
        );
        const snapshot = new Map<string, any>();
        const world: any = {
            isChannelAllowed: () => true,
            config: { ignoreSelfMessage: false },
            l2_manager: l2,
            recordMessage: vi.fn(async (row: any, gen: number) => {
                if (gen !== l2.getHistoryGeneration(row)) return "invalidated";
                snapshot.set(row.id, row);
                return "stored";
            }),
        };
        const get = vi.fn(async (): Promise<unknown> => ({ messages: [] }));
        const manager = new OneBotHistoryBackfill(
            {
                on: () => () => {},
                filter: () => true,
                setInterval: () => () => {},
                database: { get: async (_table: string, query: { id: { $in: string[] } }) => query.id.$in.flatMap((id) => snapshot.get(id) ?? []) },
                $commander: { inferCommand: vi.fn() },
            } as any,
            { enabled: true, intervalSeconds: 60 },
            world,
            { transform: async (value: string) => value } as any,
            { debug: vi.fn() } as any,
        );
        const session: any = {
            platform: "onebot",
            selfId: "100",
            isDirect: false,
            guildId: "123",
            channelId: "123",
            event: { channel: { id: "123" }, guild: { id: "123" } },
            bot: {
                status: 1,
                config: { advanced: {} },
                internal: { _get: get },
                session: ({ message }: any) => ({ platform: "onebot", content: message.content, stripped: { content: message.content, appel: false } }),
            },
        };
        manager.start();
        manager.observe(session); // observed at t=100s

        // Clear history at t=110.5s
        nowMs = 110_500;
        await l2.clearHistory({ platform: "onebot", channelId: "123" }, async () => {
            snapshot.clear();
        });

        // First post-clear sync runs much later at t=170s
        nowMs = 170_000;
        get.mockResolvedValueOnce({
            messages: [
                {
                    message_id: 1,
                    message_type: "group",
                    group_id: 123,
                    sender: { user_id: 73, nickname: "u" },
                    time: 105,
                    message: [{ type: "text", data: { text: "before clear" } }],
                },
                {
                    message_id: 2,
                    message_type: "group",
                    group_id: 123,
                    sender: { user_id: 73, nickname: "u" },
                    time: 110,
                    message: [{ type: "text", data: { text: "same second as clear" } }],
                },
                {
                    message_id: 3,
                    message_type: "group",
                    group_id: 123,
                    sender: { user_id: 73, nickname: "u" },
                    time: 112,
                    message: [{ type: "text", data: { text: "after clear before sync" } }],
                },
            ],
        });

        const res = await manager.refresh(session);
        expect(res).toMatchObject({ fetched: 3, stored: 1, skipped: 2, failed: 0, messageIds: ["3"] });
        expect(snapshot.has("1")).toBe(false);
        expect(snapshot.has("2")).toBe(false);
        expect(snapshot.has("3")).toBe(true);
        manager.stop();
    });

    it("#14: targeted history clear resets willingness of a cold conversation evicted from the 1024-entry historyTargets index", async () => {
        const logger: any = { debug() {}, info() {}, warn() {}, error() {}, success() {} };
        const ctx: any = stubCtx({}, { on: () => () => {}, filter: () => true });
        const willing = new WillingnessManager(ctx, Config({}), loggingStub(logger));

        const coldSession: any = {
            platform: "onebot",
            selfId: "bot-1",
            channelId: "cold-group",
            guildId: "cold-group",
            isDirect: false,
            content: "hello",
            bot: { selfId: "bot-1" },
            stripped: { atSelf: false, content: "hello" },
            elements: [],
            resolve: (v: unknown) => v,
        };
        const hotSession: any = { ...coldSession, channelId: "hot-group", guildId: "hot-group" };
        const coldKey = replyKey({ platform: "onebot", selfId: "bot-1", channelId: "cold-group", isDirect: false });
        const hotKey = replyKey({ platform: "onebot", selfId: "bot-1", channelId: "hot-group", isDirect: false });

        willing.addBackgroundWillingness(coldSession, coldKey, 45);
        willing.addBackgroundWillingness(hotSession, hotKey, 45);
        expect(willing.getCurrentWillingness(coldKey)).toBeGreaterThan(0);
        expect(willing.getCurrentWillingness(hotKey)).toBeGreaterThan(0);

        const agent = Object.create(AgentCore.prototype);
        const historyTargets = new Map<string, { platform: string; channelId: string; channelType: "guild" | "private" }>();
        // Fill historyTargets with 1024 unrelated channels so coldKey is NOT present in historyTargets
        for (let i = 0; i < 1024; i++) {
            const k = replyKey({ platform: "onebot", selfId: "bot-1", channelId: `other-${i}`, isDirect: false });
            historyTargets.set(k, { platform: "onebot", channelId: `other-${i}`, channelType: "guild" });
        }
        Object.assign(agent, {
            ctx,
            logger,
            willing,
            historyTargets,
            pendingAssessments: new Map(),
            activeTurns: new Map(),
            activeTurnSettlements: new Map(),
            activeDecisionIds: new Map(),
            topicScores: new Map(),
            continuationReads: new Map(),
            continuationEpochs: new Map(),
            startupStimuli: [],
            scheduler: { cancelMatching: vi.fn() },
            decisions: { update: vi.fn() },
            worldState: { l2_manager: { getChannelType: () => "guild" } },
            cancelAssessment: vi.fn(),
        });

        await agent.resetHistory({ platform: "onebot", channelId: "cold-group" });
        expect(willing.getCurrentWillingness(coldKey)).toBe(0);
        expect(willing.getCurrentWillingness(hotKey)).toBeGreaterThan(0);
    });
});
