import { Bot, Context, h } from "koishi";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentCore } from "../src/agent/agent-core";
import { matchContinuation } from "../src/agent/continuation";
import { HeartbeatProcessor } from "../src/agent/heartbeat-processor";
import { extractSessionMentions, isBotMention } from "../src/agent/mention";
import { messageCategories } from "../src/agent/reply-control";
import { WillingnessManager } from "../src/agent/willing";
import * as ConfigCommands from "../src/commands/config";
import { findModelConfigurationIssues } from "../src/commands/config-check";
import { Config } from "../src/config";
import { ChatModel } from "../src/model/chat-model";
import { ModelAbility } from "../src/model/config";
import { ChatModelSwitcher, ModelService } from "../src/model/service";
import { AppError, ErrorDefinitions } from "../src/shared/errors";
import { EventListenerManager } from "../src/world/event-listener";
import { loggingStub, stubCtx } from "./helpers/yesimbot";

const apps: Context[] = [];
afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
});

function createApp() {
    const ctx = new Context();
    apps.push(ctx);
    return ctx;
}

describe("audit 2920d2d batch 1 (#02, #03, #04, #06, #07)", () => {
    it("#02: drops stale user_message stimulus when history generation advances during before-user-stimulus hooks", async () => {
        const ctx = createApp();
        let generation = 0;
        let releaseHook!: () => void;
        const hookStarted = new Promise<void>((resolve) => {
            (ctx as any).on("yesimbot/before-user-stimulus", async () => {
                resolve();
                await new Promise<void>((done) => {
                    releaseHook = done;
                });
            });
        });
        const emitted: unknown[] = [];
        (ctx as any).on("agent/stimulus", (stimulus: unknown) => {
            emitted.push(stimulus);
        });

        const service: any = {
            stimulusOwnerId: "owner-1",
            isChannelAllowed: () => true,
            observeChannel: async () => {},
            recordMessage: async () => "stored",
            l2_manager: { getHistoryGeneration: () => generation },
        };
        const asset: any = { transform: async (value: string) => value };
        let middleware!: (session: any, next: any) => Promise<any>;
        const origMiddleware = ctx.middleware.bind(ctx);
        (ctx as any).middleware = (cb: any, prepend?: boolean) => {
            middleware = cb;
            return origMiddleware(cb, prepend);
        };
        const listener = new EventListenerManager(ctx, service, Config({}), loggingStub(), asset);
        listener.start();
        await ctx.start();

        const bot = Object.create(Bot.prototype);
        Object.assign(bot, { ctx, context: ctx, config: {}, platform: "onebot", selfId: "bot-1", user: { id: "bot-1" }, callbacks: {} });
        const session = bot.session({
            type: "message",
            channel: { id: "g1" },
            guild: { id: "g1" },
            user: { id: "u1", name: "Alice" },
            member: { nick: "Alice" },
            message: { id: "m1", content: "hi", elements: [h.text("hi")] },
            timestamp: Date.now(),
        });

        expect(middleware).toBeTypeOf("function");
        const pending = middleware(session, async () => undefined);
        await hookStarted;
        generation = 1;
        releaseHook();
        await pending;

        expect(emitted).toHaveLength(0);
        listener.stop();
    });

    it("passes the pre-middleware ingress timestamp to before-user-stimulus hooks", async () => {
        const ctx = createApp();
        let observedAt: number | undefined;
        (ctx as any).on("yesimbot/before-user-stimulus", (_session: unknown, timestamp?: number) => {
            observedAt = timestamp;
        });

        const service: any = {
            stimulusOwnerId: "owner-1",
            isChannelAllowed: () => true,
            observeChannel: async () => {},
            recordMessage: async () => "stored",
            l2_manager: { getHistoryGeneration: () => 0 },
        };
        const asset: any = { transform: async (value: string) => value };
        let middleware!: (session: any, next: any) => Promise<any>;
        const origMiddleware = ctx.middleware.bind(ctx);
        (ctx as any).middleware = (cb: any, prepend?: boolean) => {
            middleware = cb;
            return origMiddleware(cb, prepend);
        };
        const listener = new EventListenerManager(ctx, service, Config({}), loggingStub(), asset);
        listener.start();
        await ctx.start();

        const bot = Object.create(Bot.prototype);
        Object.assign(bot, { ctx, context: ctx, config: {}, platform: "onebot", selfId: "bot-1", user: { id: "bot-1" }, callbacks: {} });
        const session = bot.session({
            type: "message",
            channel: { id: "g1" },
            guild: { id: "g1" },
            user: { id: "u1", name: "Alice" },
            member: { nick: "Alice" },
            message: { id: "m-ingress", content: "hi", elements: [h.text("hi")] },
            timestamp: Date.now(),
        });

        const startedAt = Date.now();
        let afterDelayAt = 0;
        await middleware(session, async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 30));
            afterDelayAt = Date.now();
            return undefined;
        });

        expect(observedAt).toBeTypeOf("number");
        expect(observedAt!).toBeGreaterThanOrEqual(startedAt);
        expect(observedAt!).toBeLessThan(afterDelayAt);
        listener.stop();
    });

    it("#02: AgentCore refuses stimuli whose captured historyGeneration is already stale", () => {
        const ctx = stubCtx({}, { on: () => () => {}, filter: () => true });
        const agent = Object.create(AgentCore.prototype);
        const generation = 1;
        const assessed: unknown[] = [];
        Object.assign(agent, {
            ctx,
            stopped: false,
            resettingHistory: new Set(),
            historyTargets: new Map(),
            worldState: { l2_manager: { getHistoryGeneration: () => generation } },
            releaseDiscardedCompletion: vi.fn<() => void>(),
            assessStimulus: (s: unknown) => assessed.push(s),
            replyTarget: () => ({ platform: "onebot", selfId: "bot-1", channelId: "g1", isDirect: false }),
        });

        agent.receiveStimulus({
            type: "user_message",
            channelCid: "onebot:g1",
            priority: 5,
            historyGeneration: 0,
            session: { platform: "onebot", selfId: "bot-1", channelId: "g1", isDirect: false },
        });
        expect(assessed).toHaveLength(0);
        expect(agent.releaseDiscardedCompletion).toHaveBeenCalledOnce();
    });

    it("#03: conf.set rejects duplicate modelGroup names and ModelService marks fatal config error", async () => {
        const provider = {
            name: "main",
            type: "OpenAI",
            apiKey: "k",
            models: [{ modelId: "m1", abilities: [ModelAbility.Chat] }],
        };
        const baseConfig = Config({
            providers: [provider],
            modelGroups: [
                { name: "primary", models: [{ providerName: "main", modelId: "m1" }] },
                { name: "backup", models: [{ providerName: "main", modelId: "m1" }] },
            ],
            task: { chat: "primary" },
        } as any);

        const dupIssues = findModelConfigurationIssues({
            ...baseConfig,
            modelGroups: [
                { name: "primary", models: [{ providerName: "main", modelId: "m1" }] },
                { name: "primary", models: [{ providerName: "main", modelId: "m1" }] },
            ],
        } as any);
        expect(dupIssues.some((i) => i.message.includes("模型组名称重复"))).toBe(true);

        const ctx = createApp();
        let updateCount = 0;
        function Parent(c: Context, cfg: Config) {
            updateCount++;
            c.plugin(ConfigCommands, cfg);
        }
        ctx.plugin(Parent, baseConfig);
        await ctx.start();

        const bot = Object.create(Bot.prototype);
        Object.assign(bot, { ctx, context: ctx, config: {}, platform: "test", user: { id: "bot" }, callbacks: {} });
        const session = bot.session({ type: "message", channel: { id: "g" }, user: { id: "admin" } });
        session.user = { authority: 3 };
        session.text = (key: string) => key;

        const cmd = ctx.$commander.get("conf.set")!;
        const argv = cmd.parse("modelGroups[1].name primary");
        argv.session = session;
        const reply = await cmd.execute(argv);
        expect(reply).toContain("未应用");
        expect(reply).toContain("模型组名称重复");
        expect(updateCount).toBe(1);

        const fakeCtx: any = stubCtx({}, { notifier: { create: vi.fn<() => void>() }, schema: { set: vi.fn<() => void>() } });
        const brokenService = new ModelService(
            fakeCtx,
            {
                ...baseConfig,
                modelGroups: [
                    { name: "primary", models: [{ providerName: "main", modelId: "m1" }] },
                    { name: "primary", models: [{ providerName: "main", modelId: "m1" }] },
                ],
            } as any,
            loggingStub(),
        );
        expect(brokenService.hasFatalConfigError).toBe(true);
    });

    it("#04: rejects content_filter finishReason on generic streaming JSON responses without executing actions", async () => {
        const logger: any = { extend: () => logger, debug() {}, info() {}, warn() {}, error() {}, success() {} };
        const ctx: any = stubCtx({ logging: { getLogger: () => logger } });
        const jsonReply = JSON.stringify({
            thoughts: { observe: "o", analyze_infer: "a", plan: "p" },
            actions: [{ function: "send_message", params: { message: "filtered content" } }],
            request_heartbeat: false,
        });
        const sseBody =
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: jsonReply }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] })}\n\n` +
            "data: [DONE]\n\n";
        const fetch = (async () => new Response(sseBody, { headers: { "content-type": "text/event-stream" } })) as typeof globalThis.fetch;
        const model = new ChatModel(
            ctx,
            (m) => ({ model: m, baseURL: "https://filter.invalid/v1/", apiKey: "test" }),
            { modelId: "m1", abilities: [ModelAbility.Chat], parameters: { stream: true }, retryPolicy: { maxRetries: 0 } },
            fetch,
            loggingStub(logger),
        );
        const switcher = new ChatModelSwitcher(ctx, { name: "g", models: [{ providerName: "p", modelId: "m1" }] }, () => model, loggingStub(logger));
        const invoke = vi.fn<() => Promise<any>>();
        const processor = new HeartbeatProcessor(ctx, { heartbeat: 1, nativeToolCalling: false, streamAction: true } as any, {
            logging: loggingStub(logger),
            world: { getHistoryGeneration: () => 0 } as any,
            model: switcher,
            prompt: {} as any,
            tool: { invoke, getAvailableTools: () => [] } as any,
            asset: {} as any,
            memory: {} as any,
        });
        (processor as any)._prepareLlmRequest = async () => ({
            messages: [{ role: "user", content: "hi" }],
            manualRecallIds: [],
            consumedSourceIds: [],
        });
        (processor as any).contextBuilder = { getAttachedImageIds: () => [], commitMultimodalUsage: () => {} };
        (processor as any).interactionManager = { recordThought: vi.fn<() => Promise<void>>() };

        await expect(
            (processor as any).performJsonHeartbeat("turn-1", { session: { platform: "onebot", selfId: "1", channelId: "g1" } }, () => {}, true),
        ).rejects.toThrow(AppError);
        expect(invoke).not.toHaveBeenCalled();

        await expect(model.chat({ messages: [{ role: "user", content: "hi" }], stream: true })).rejects.toMatchObject({
            code: ErrorDefinitions.LLM.REQUEST_FAILED.code,
        });
    });

    it("#06: unifies OneBot Markdown @ with standard @ across mention, reply-control, willingness, and continuation", () => {
        const mdSelf = h("markdown", { content: "[@bot](mqqapi://markdown/mention?at_type=1&at_tinyid=42) hi" });
        const mdOther = h("markdown", { content: "[@alice](mqqapi://markdown/mention?at_type=1&at_tinyid=99) hi" });

        const selfSession = makeSession([mdSelf]);
        const otherSession = makeSession([mdOther]);

        expect(isBotMention(selfSession)).toBe(true);
        expect(extractSessionMentions(selfSession)).toMatchObject({ hasAny: true, mentionsSelf: true, mentionsOther: false });
        expect(messageCategories(selfSession)).toContain("at");

        expect(isBotMention(otherSession)).toBe(false);
        expect(extractSessionMentions(otherSession)).toMatchObject({ hasAny: true, mentionsSelf: false, mentionsOther: true });
        expect(messageCategories(otherSession)).toContain("at");

        const logger: any = { debug() {}, info() {}, warn() {}, error() {}, success() {} };
        const wm = new WillingnessManager(stubCtx({}, { on: () => () => {} }), Config({}), loggingStub(logger));
        const res = wm.shouldReply(selfSession, "onebot:g1");
        expect(res.calculation.gains.at).toBeGreaterThan(0);

        const now = Date.now();
        const stateResult: any = {
            unknown: false,
            state: {
                revision: 1,
                updatedAt: new Date(now - 1000).toISOString(),
                sourceMessageIds: ["m0"],
                followUp: { userIds: ["u1"], expiresAt: now + 60_000 },
            },
        };
        const contConfig = { enabled: true, mode: "trigger" as const, willingnessGain: 35, maxDurationSeconds: 300 };
        expect(matchContinuation(otherSession, contConfig, stateResult, now)).toBeUndefined();
        expect(matchContinuation(selfSession, contConfig, stateResult, now)).toBeDefined();
    });

    it("#07: respects explicit model parameters.stream=false in JSON main path and native fallback", async () => {
        const logger: any = { extend: () => logger, debug() {}, info() {}, warn() {}, error() {}, success() {} };
        const ctx: any = stubCtx({ logging: { getLogger: () => logger } });
        const jsonReply = JSON.stringify({
            thoughts: { observe: "o", analyze_infer: "a", plan: "p" },
            actions: [],
            request_heartbeat: false,
        });
        const observedStreams: boolean[] = [];
        const fetch = (async (_url: any, init: any) => {
            const body = JSON.parse(init.body);
            observedStreams.push(Boolean(body.stream));
            if (body.stream) {
                throw new Error("Non-streaming endpoint rejects stream=true");
            }
            return new Response(
                JSON.stringify({
                    choices: [{ index: 0, message: { role: "assistant", content: jsonReply }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
                }),
                { headers: { "content-type": "application/json" } },
            );
        }) as typeof globalThis.fetch;

        const model = new ChatModel(
            ctx,
            (m) => ({ model: m, baseURL: "https://nonstream.invalid/v1/", apiKey: "test" }),
            {
                modelId: "nonstream-model",
                abilities: [ModelAbility.Chat],
                parameters: { stream: false },
                disableNativeToolCalling: true,
                retryPolicy: { maxRetries: 0 },
            },
            fetch,
            loggingStub(logger),
        );
        const switcher = new ChatModelSwitcher(
            ctx,
            { name: "g", models: [{ providerName: "p", modelId: "nonstream-model" }] },
            () => model,
            loggingStub(logger),
        );
        const processor = new HeartbeatProcessor(ctx, { heartbeat: 1, nativeToolCalling: false } as any, {
            logging: loggingStub(logger),
            world: { getHistoryGeneration: () => 0 } as any,
            model: switcher,
            prompt: {} as any,
            tool: { invoke: vi.fn<() => Promise<any>>(), getAvailableTools: () => [] } as any,
            asset: {} as any,
            memory: {} as any,
        });
        (processor as any)._prepareLlmRequest = async () => ({
            messages: [{ role: "user", content: "hi" }],
            fallbackMessages: [{ role: "user", content: "hi" }],
            manualRecallIds: [],
            consumedSourceIds: [],
        });
        (processor as any).contextBuilder = { getAttachedImageIds: () => [], commitMultimodalUsage: () => {} };
        (processor as any).interactionManager = { recordThought: vi.fn<() => Promise<void>>() };

        const session: any = { platform: "onebot", selfId: "1", channelId: "g1" };
        const r1 = await (processor as any).performJsonHeartbeat("turn-1", { session }, () => {}, true);
        expect(r1).toMatchObject({ continue: false, replySent: false });

        const r2 = await (processor as any).performNativeHeartbeat("turn-2", { session }, () => {});
        expect(r2).toMatchObject({ continue: false, replySent: false });

        expect(observedStreams).toEqual([false, false]);
    });
});

const makeSession = (elements: h[]) =>
    ({
        platform: "onebot",
        selfId: "42",
        userId: "u1",
        channelId: "g1",
        isDirect: false,
        content: "hi",
        bot: { selfId: "42" },
        stripped: { atSelf: false, content: "hi" },
        elements,
        resolve: (value: unknown) => value,
    }) as any;
