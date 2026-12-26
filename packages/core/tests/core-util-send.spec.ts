import { readFileSync } from "node:fs";

import memory from "@koishijs/plugin-database-memory";
import { Bot, Context, MessageEncoder, h } from "koishi";
import { OneBotMessageEncoder } from "koishi-plugin-adapter-onebot";
import { describe, expect, it, vi } from "vitest";

import { HeartbeatProcessor } from "../src/agent/heartbeat-processor";
import { withReplyTurn } from "../src/agent/reply-turn";
import CoreUtilExtension from "../src/extension/builtin/core-util";
import { PromptService } from "../src/prompt/service";
import { TableName } from "../src/shared/constants";
import { MessageDeliveryError } from "../src/shared/message-delivery";
import { EventListenerManager } from "../src/world/event-listener";
import { readMessageWindowPage } from "../src/world/message-window";
import { WorldStateService } from "../src/world/service";
import { botFixture, loggingStub, stubCtx } from "./helpers/yesimbot";

function setup(send: (...args: any[]) => Promise<string[]> = async () => ["sent"]) {
    const events: any[] = [];
    const disposers: Array<() => void> = [];
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const bot: any = { platform: "qq", selfId: "bot", user: { name: "bot" }, sendMessage: send, session: (event: any) => ({ event }) };
    const ctx: any = {
        bots: [bot],
        on(name: string, callback: () => void) {
            if (name === "dispose") disposers.push(callback);
        },
        logger: () => logger,
        emit: (...args: any[]) => events.push(args),
        yesimbot: {
            logging: { getLogger: () => logger },
            asset: { encode: async (message: string) => message },
        },
    };
    const tool = new CoreUtilExtension(ctx, { typing: { baseDelay: 0, minDelay: 0, maxDelay: 0, charPerSecond: 5 } } as any);
    const session: any = {
        bot,
        platform: "qq",
        selfId: "bot",
        channelId: "group",
        event: { channel: { id: "group" }, referrer: { source: "original" } },
    };
    tool.config.destinationGrants = [
        ["qq", "bot", "other", false],
        ["onebot", "bot", "group", false],
        ["qq", "second-bot", "group", false],
        ["qq", "bot", "recipient", true],
        ["qq", "bot", "private:recipient", true],
    ].map(([platform, selfId, channelId, direct]) => ({
        sourcePlatform: "qq",
        sourceSelfId: "bot",
        sourceChannelId: "group",
        sourceDirect: false,
        platform,
        selfId,
        channelId,
        direct,
    })) as any;
    return { tool, session, bot, ctx, events, dispose: () => disposers.forEach((callback) => callback()) };
}

describe("send_message delivery", () => {
    it("does not report delivery when disposed during the typing delay", async () => {
        let deliveries = 0;
        const { tool, session, dispose } = setup(async () => {
            deliveries++;
            return ["sent"];
        });
        const result = tool.sendMessage({ session, message: "hello" } as any);
        dispose();
        expect((await result).status).toBe("error");
        expect(deliveries).toBe(0);
    });
    for (const channelId of ["group", "private:user"]) {
        it(`preserves passive reply context for ${channelId}`, async () => {
            const received: any[] = [];
            const { tool, session } = setup(async (...args) => {
                received.push(args);
                return ["sent"];
            });
            session.channelId = channelId;
            session.event.channel.id = channelId;
            const result = await tool.sendMessage({ session, message: '<at id="user"/> hello', target: `qq:${channelId}` } as any);
            expect(result.status).toBe("success");
            expect(received[0]).toEqual([channelId, '<at id="user"/> hello', session.event.referrer, { session }]);
        });
    }

    it("shares original reply context across separate paragraphs", async () => {
        const sequences: number[] = [];
        const { tool, session } = setup(async (_channel, _content, _referrer, options) => {
            if (!options?.session?.messageId) throw new Error("missing passive reply id");
            sequences.push((options.session.seq = (options.session.seq || 0) + 1));
            return [`sent-${sequences.length}`];
        });
        session.messageId = "incoming";
        const result = await tool.sendMessage({ session, message: "first<sep/>second" } as any);
        expect(result.status).toBe("success");
        expect(sequences).toEqual([1, 2]);
    });

    for (const target of ["qq:other", "onebot:group"]) {
        it(`does not reuse passive context for ${target}`, async () => {
            const calls: any[] = [];
            const { tool, session, bot, ctx } = setup(async (...args) => {
                calls.push(args);
                return ["sent"];
            });
            ctx.bots.push({ ...bot, platform: "onebot" });
            expect((await tool.sendMessage({ session, message: "hello", target } as any)).status).toBe("success");
            expect(calls[0].slice(0, 2)).toEqual([target.split(":").slice(1).join(":"), "hello"]);
            expect(calls[0][3]?.session).not.toBe(session);
            expect(calls[0][3]?.session?.messageId).toBeUndefined();
            expect(calls[0][2]).toBeUndefined();
        });
    }

    it("reports inner QQ errors instead of an empty aggregate message", async () => {
        const error = Object.assign(new Error(""), { errors: [new Error("QQ 消息发送失败 [40054005] duplicate sequence")] });
        const { tool, session, events } = setup(async () => {
            throw error;
        });
        const result = await tool.sendMessage({ session, message: "hello" } as any);
        expect(result.status).toBe("error");
        expect(result.error?.message).toContain("40054005");
        expect(result.error?.message).toContain("duplicate sequence");
        expect(events).toEqual([]);
    });

    it("retains HTTP status and QQ error details without serializing request credentials", async () => {
        const error = Object.assign(new Error("request failed"), {
            code: "ERR_BAD_RESPONSE",
            response: { status: 400, data: { code: 40054005, message: "duplicate sequence", trace_id: "qq-trace" }, headers: { authorization: "secret" } },
            config: { headers: { Authorization: "secret" } },
        });
        const { tool, session } = setup(async () => {
            throw error;
        });
        const result = await tool.sendMessage({ session, message: "hello" } as any);
        expect(result.error?.message).toContain("40054005");
        expect(result.error?.message).toContain("duplicate sequence");
        expect(result.error?.message).toContain("400");
        expect(result.error?.message).toContain("qq-trace");
        expect(result.error?.message).not.toContain("secret");
    });

    it("does not accept empty message IDs as confirmed delivery", async () => {
        const { tool, session, events } = setup(async () => [""]);
        expect((await tool.sendMessage({ session, message: "hello" } as any)).status).toBe("error");
        expect(events).toEqual([]);
    });

    it("records encoder-confirmed messages even when the same send rejects", async () => {
        const { tool, session, events } = setup(async () => {
            throw new MessageDeliveryError(new AggregateError([new Error("image refused")]), [{ id: "text-sent", content: "text only" }]);
        });
        const result = await tool.sendMessage({ session, message: 'text only<img src="file:///image.png"/>' } as any);
        expect(result.status).toBe("error");
        expect(result.error?.message).toContain("image refused");
        expect(result.error?.retryable).toBe(false);
        expect(result.metadata?.delivery.messageIds).toEqual(["text-sent"]);
        expect(events).toHaveLength(1);
        expect(events[0][2].event.message).toMatchObject({ id: "text-sent", content: "text only" });
    });

    it("does not record the full attempted body when a partial encoder receipt has no content", async () => {
        const { tool, session, events } = setup(async () => {
            throw new MessageDeliveryError(new Error("image refused"), [{ id: "text-sent" }]);
        });
        const result = await tool.sendMessage({ session, message: 'text<img src="file:///not-sent.png"/>' } as any);
        expect(result.metadata?.delivery.messageIds).toEqual(["text-sent"]);
        expect(events[0][2].event.message.content).toBe("");
    });

    it("retains nested errors and ordinary errors", async () => {
        const nested = Object.assign(new Error("aggregate"), {
            errors: [Object.assign(new Error(""), { errors: [new Error("inner reason")] }), new Error("second reason")],
        });
        const { tool, session } = setup(async () => {
            throw nested;
        });
        const result = await tool.sendMessage({ session, message: "hello" } as any);
        expect(result.error?.message).toContain("inner reason");
        expect(result.error?.message).toContain("second reason");
    });

    it("does not report delivery when the adapter returns no message IDs", async () => {
        const { tool, session, events } = setup(async () => []);
        const result = await tool.sendMessage({ session, message: "hello" } as any);
        expect(result.status).toBe("error");
        expect(result.error?.message).toBeTruthy();
        expect(events).toEqual([]);
    });

    it("does not reuse passive context for another bot on the same platform", async () => {
        const calls: any[] = [];
        const { tool, session, bot } = setup();
        const otherBot = {
            ...bot,
            selfId: "other-bot",
            sendMessage: async (...args: any[]) => {
                calls.push(args);
                return ["sent"];
            },
        };
        await (tool as any).sendMessagesWithHumanLikeDelay(["hello"], otherBot, "group", session);
        expect(calls).toHaveLength(1);
        expect(calls[0].slice(0, 2)).toEqual(["group", "hello"]);
        expect(calls[0][3]?.session).not.toBe(session);
        expect(calls[0][3]?.session?.messageId).toBeUndefined();
    });

    it("keeps the delivered paragraph but does not retry when a later paragraph fails", async () => {
        const attempted: string[] = [];
        const { tool, session, events } = setup(async (_channel, content) => {
            attempted.push(content);
            if (content === "second") throw new Error("later paragraph refused");
            return ["first-sent"];
        });
        const result = await tool.sendMessage({ session, message: "first<sep/>second<sep/>third" } as any);
        expect(result.status).toBe("error");
        expect(result.error?.message).toContain("later paragraph refused");
        expect(attempted).toEqual(["first", "second"]);
        expect(result.metadata?.delivery).toMatchObject({ messageIds: ["first-sent"], sentMessages: 1, totalMessages: 3 });
        expect(result.error?.retryable).toBe(false);
        expect(result.error?.message).toContain("已完整发送 1/3 段");
        expect(events.length).toBe(1);
        expect(events[0][2].event.message.id).toBe("first-sent");
    });

    for (const error of ["plain rejection", new Error("ordinary error"), Object.assign(new Error("wrapper"), { cause: new Error("root cause") }), null]) {
        it(`provides a readable reason for ${String(error)}`, async () => {
            const { tool, session } = setup(async () => {
                throw error;
            });
            const result = await tool.sendMessage({ session, message: "hello" } as any);
            expect(result.status).toBe("error");
            expect(result.error?.message).toMatch(/plain rejection|ordinary error|root cause|未知发送错误/);
        });
    }

    it("handles circular nested errors without losing the reason", async () => {
        const error: any = new Error("root reason");
        error.errors = [error];
        const { tool, session } = setup(async () => {
            throw error;
        });
        const result = await tool.sendMessage({ session, message: "hello" } as any);
        expect(result.error?.message).toContain("root reason");
    });
});

describe("send_message adapter routing", () => {
    it("keeps the current account for another channel on the same platform", async () => {
        const calls: string[] = [];
        const f = setup(async () => {
            calls.push("current");
            return ["sent"];
        });
        f.ctx.bots.unshift({
            ...f.bot,
            selfId: "first-bot",
            sendMessage: async () => {
                calls.push("first");
                return ["wrong"];
            },
        });
        const result = await f.tool.sendMessage({ session: f.session, message: "hello", target: "qq:other" } as any);
        expect(result.status).toBe("success");
        expect(calls).toEqual(["current"]);
    });

    it("rejects an ambiguous platform instead of selecting its first account", async () => {
        let sent = 0;
        const f = setup();
        for (const selfId of ["a", "b"])
            f.ctx.bots.push({
                ...f.bot,
                platform: "discord",
                selfId,
                sendMessage: async () => {
                    sent++;
                    return ["sent"];
                },
            });
        const result = await f.tool.sendMessage({ session: f.session, message: "hello", target: "discord:channel" } as any);
        expect(result.status).toBe("error");
        expect(result.error?.message).toMatch(/self_id|多个/);
        expect(sent).toBe(0);
    });

    it("selects an explicitly named account without borrowing another account's passive context", async () => {
        const calls: any[] = [];
        const f = setup();
        f.ctx.bots.push({
            ...f.bot,
            selfId: "second-bot",
            sendMessage: async (...args: any[]) => {
                calls.push(args);
                return ["sent"];
            },
        });
        const result = await f.tool.sendMessage({ session: f.session, message: "hello", self_id: "second-bot" } as any);
        expect(result.status).toBe("success");
        expect(calls).toHaveLength(1);
        expect(calls[0].slice(0, 2)).toEqual(["group", "hello"]);
        expect(calls[0][3]?.session).not.toBe(f.session);
        expect(calls[0][3]?.session?.messageId).toBeUndefined();
    });

    it("does not fall back to a different account when an explicit account is unavailable", async () => {
        let sent = 0;
        const f = setup(async () => {
            sent++;
            return ["sent"];
        });
        const result = await f.tool.sendMessage({ session: f.session, message: "hello", target: "qq:other", self_id: "missing" } as any);
        expect(result.status).toBe("error");
        expect(sent).toBe(0);
    });

    for (const target of ["qq:", ":channel", "qq"]) {
        it(`rejects malformed destination ${target}`, async () => {
            let sent = 0;
            const f = setup(async () => {
                sent++;
                return ["sent"];
            });
            expect((await f.tool.sendMessage({ session: f.session, message: "hello", target } as any)).status).toBe("error");
            expect(sent).toBe(0);
        });
    }

    for (const nativeId of ["recipient", "private:recipient"]) {
        it(`uses the adapter's private channel ${nativeId} and direct routing metadata`, async () => {
            const calls: any[] = [];
            const f = setup(async (...args) => {
                calls.push(args);
                return ["sent"];
            });
            f.session.messageId = "incoming-group";
            f.session.seq = 4;
            f.bot.createDirectChannel = async (userId: string) => {
                expect(userId).toBe("recipient");
                return { id: nativeId, type: 1 };
            };
            const result = await f.tool.sendMessage({
                session: f.session,
                message: '<quote id="source"/>hello',
                target: "qq:recipient",
                target_type: "private",
            } as any);
            expect(result.status).toBe("success");
            expect(calls[0][0]).toBe(nativeId);
            expect(calls[0][1]).toBe('<quote id="source"/>hello');
            const route = calls[0][3]?.session;
            expect(route.event.channel).toMatchObject({ id: nativeId, type: 1 });
            expect(route.messageId).toBeUndefined();
            expect(route.seq).toBeUndefined();
            expect(f.session.seq).toBe(4);
            expect(f.events[0][2].event.channel).toMatchObject({ id: nativeId, type: 1 });
        });
    }

    it("keeps a private session private even when the adapter has no channel type metadata", async () => {
        const f = setup();
        f.session.channelId = "raw-user-id";
        f.session.isDirect = true;
        f.session.event.channel = { id: "raw-user-id" };
        expect((await f.tool.sendMessage({ session: f.session, message: "hello" } as any)).status).toBe("success");
        expect(f.events[0][2].event.channel.type).toBe(1);
    });

    it("records every returned message ID once for a split adapter response", async () => {
        const f = setup(async () => ["text-part", "image-part", "text-part"]);
        expect((await f.tool.sendMessage({ session: f.session, message: "hello" } as any)).status).toBe("success");
        expect(f.events.map((event) => event[2].event.message.id)).toEqual(["text-part", "image-part"]);
    });
});

it("preserves the direct destination category when resolving a private tool target", async () => {
    const f = setup();
    f.bot.createDirectChannel = async () => ({ id: "recipient", type: 1 });
    const result = await withReplyTurn(
        () => true,
        () => f.tool.sendMessage({ session: f.session, target: "qq:recipient", target_type: "private", message: "hello" } as any),
        undefined,
        (target) => target.isDirect === true,
    );
    expect(result.status).toBe("success");
});

for (const guarded of [false, true]) {
    it(`records and reads back one successful ID-only encoder receipt with reply guard ${guarded}`, async () => {
        const app = new Context();
        app.plugin(memory);
        (WorldStateService.prototype as any).registerModels.call({ ctx: app });
        let bot!: Bot;
        class Sender extends Bot {
            static MessageEncoder = OneBotMessageEncoder;
        }
        const adapter = app.plugin((ctx) => {
            bot = new Sender(ctx, {} as any, "onebot");
            bot.user = { id: "bot" };
            bot.internal = { sendGroupMsg: async () => "confirmed" };
        });
        await app.start();
        await app.database.prepared();
        try {
            const f = setup();
            f.ctx.bots = [bot];
            f.ctx.yesimbot.asset.encode = async () => h.parse("actual encoded paragraph");
            const session = bot.session({ channel: { id: "room", type: 0 }, message: { id: "incoming" } });
            const send = () => f.tool.sendMessage({ session, message: "before encoding" } as any);
            const result = guarded ? await withReplyTurn(() => true, send) : await send();
            expect(result).toMatchObject({ status: "success", metadata: { delivery: { messageIds: ["confirmed"], sentMessages: 1 } } });
            const listener: any = new EventListenerManager(
                app,
                {
                    observeChannel: async () => {},
                    recordMessage: async (row: any) => app.database.create(TableName.Messages, row),
                } as any,
                {} as any,
                loggingStub(),
                { transform: async (text: string) => text } as any,
            );
            for (const event of f.events) await listener.recordBotSentMessage(event[2]);
            const page = await readMessageWindowPage(
                app.database,
                { platform: "onebot", selfId: "bot", channelId: "room", channelType: "guild" },
                { messageId: "confirmed" },
            );
            expect(page.anchor.content).toBe("actual encoded paragraph");
            expect(page.anchor.sender.id).toBe("bot");
        } finally {
            adapter.dispose();
            await app.stop();
        }
    });

    it(`records successful encoder split content with reply guard ${guarded}`, async () => {
        class Encoder extends MessageEncoder {
            async visit() {
                this.results.push({ id: "text", content: "hello" }, { id: "image", elements: [h.image("https://test.invalid/a.png")] });
            }
            async flush() {}
        }
        class SendingBot extends Bot {
            static MessageEncoder = Encoder;
        }
        const { bot } = botFixture((scope) => new SendingBot(scope, {} as any, "slack"));
        bot.user = { id: "bot" };
        const f = setup();
        f.ctx.bots = [bot];
        const session = bot.session({ channel: { id: "C", type: 0 }, message: { id: "source" } });
        const send = () => f.tool.sendMessage({ session, message: "hello" } as any);
        const result = guarded ? await withReplyTurn(() => true, send) : await send();
        expect(result.status).toBe("success");
        expect(f.events.map((event) => event[2].event.message)).toMatchObject([
            { id: "text", content: "hello" },
            { id: "image", content: '<img src="https://test.invalid/a.png"/>' },
        ]);
    });
}

for (const partial of [false, true])
    it(`does not assign the attempted paragraph to OneBot split receipts with partial failure ${partial}`, async () => {
        class Sender extends Bot {
            static MessageEncoder = OneBotMessageEncoder;
        }
        const { bot } = botFixture((scope) => new Sender(scope, {} as any, "onebot"));
        bot.user = { id: "bot" };
        let requests = 0;
        bot.internal = {
            sendGroupMsg: async () => {
                requests++;
                if (partial && requests === 2) throw new Error("second request refused");
                return `confirmed-${requests}`;
            },
        };
        const f = setup();
        f.ctx.bots = [bot];
        const session = bot.session({ channel: { id: "room", type: 0 }, message: { id: "incoming" } });
        const result = await withReplyTurn(
            () => true,
            () => f.tool.sendMessage({ session, message: "<message>first</message><message>second</message>" } as any),
        );
        expect(result.status).toBe(partial ? "error" : "success");
        expect(requests).toBe(2);
        expect(f.events.map((event) => event[2].event.message.content)).toEqual(partial ? [""] : ["", ""]);
    });

it("leaves split receipt content unknown when an adapter returns only IDs", async () => {
    const f = setup(async () => ["text", "image"]);
    expect((await f.tool.sendMessage({ session: f.session, message: 'hello<img src="https://test.invalid/a.png"/>' } as any)).status).toBe("success");
    expect(f.events.map((event) => event[2].event.message.content)).toEqual(["", ""]);
});

it("requires an exact destination grant and rechecks it after media preparation", async () => {
    let sends = 0;
    const f = setup(async () => {
        sends++;
        return ["sent"];
    });
    const grants = f.tool.config.destinationGrants;
    f.tool.config.destinationGrants = [];
    expect((await f.tool.sendMessage({ session: f.session, target: "qq:other", message: "hello" } as any)).status).toBe("error");
    expect(sends).toBe(0);
    f.tool.config.destinationGrants = grants;
    f.ctx.yesimbot.asset.encode = async (value: string) => {
        f.tool.config.destinationGrants = [];
        return value;
    };
    expect((await f.tool.sendMessage({ session: f.session, target: "qq:other", message: "hello" } as any)).status).toBe("error");
    expect(sends).toBe(0);
});

it.each(["pause", "continue", "explicit", "unknown", "abort"])("checks a confirmed segment boundary after typing: %s", async (mode) => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const checks: number[] = [];
    const snapshots: any[] = [];
    let late = false;
    const f = setup(async (_channel, content) => {
        sent.push(content);
        if (sent.length === 1) return ["a", "b"];
        if (mode === "unknown") return [];
        return [`id-${sent.length}`];
    });
    f.ctx.yesimbot.asset.encode = async (text: string) => {
        if (text === "third")
            setTimeout(() => {
                late = true;
                if (mode === "abort") f.dispose();
            }, 5);
        return text;
    };
    vi.spyOn(f.tool as any, "getTypingDelay").mockReturnValue(20);
    try {
        const result = f.tool.sendMessage({
            session: f.session,
            message: "first<sep/>second<sep/>third<sep/>last",
            ...(mode === "explicit" ? { target: "qq:group" } : {}),
            toolContext: {
                reportMetadata: (meta: any) => snapshots.push(structuredClone(meta.delivery)),
                pauseBetweenSegments: () => {
                    checks.push(sent.length);
                    return mode !== "continue" && late;
                },
            },
        });
        await vi.runAllTimersAsync();
        const reply = await result;
        const stopped = ["pause", "unknown", "abort"].includes(mode);
        expect(sent).toEqual(stopped ? ["first", "second"] : ["first", "second", "third", "last"]);
        expect(checks).toEqual(mode === "explicit" ? [] : mode === "continue" ? [1, 2, 3] : mode === "pause" ? [1, 2] : [1]);
        expect(reply.status).toBe(["unknown", "abort"].includes(mode) ? "error" : "success");
        const delivery = reply.metadata?.delivery;
        expect(delivery.sentMessages).toBe(mode === "unknown" ? 1 : sent.length);
        expect(delivery.totalMessages).toBe(4);
        expect(delivery.deliveryUnknown).toBe(mode === "unknown");
        expect(!!delivery.paused).toBe(mode === "pause");
        expect(delivery.messageIds).toEqual(mode === "unknown" ? ["a", "b"] : stopped ? ["a", "b", "id-2"] : ["a", "b", "id-2", "id-3", "id-4"]);
        expect(snapshots.some((s) => s.inFlight && s.deliveryUnknown)).toBe(true);
        expect(snapshots.filter((s) => s.paused && (s.inFlight || s.deliveryUnknown))).toEqual([]);
    } finally {
        vi.useRealTimers();
    }
});

it.each([
    "replay",
    "edited-replay",
    "mixed-replay",
    "reuse",
    "native",
    "fallback",
    "stream",
    "edit",
    "reference",
    "silent",
    "rewrite",
    "failed",
    "hidden",
    "budget",
    "disabled",
    "unknown",
    "no-change",
    "explicit",
    "prior-write",
    "already-reviewed",
])("resolves only unsubmitted segments: %s", async (mode) => {
    vi.useFakeTimers();
    const sent: string[] = [],
        requests: string[] = [],
        statuses: string[] = [],
        reads: string[][] = [],
        events: any[] = [],
        receipts: any[] = [];
    const replay = mode.endsWith("replay");
    let writes = 0;
    const first = "ONE<sep/>TWO<sep/>THREE<sep/>FOUR";
    const native = ["native", "fallback"].includes(mode);
    const f = setup(async (_channel, text) => {
        sent.push(text);
        if (mode === "unknown" && text === "TWO") return [];
        return text === "ONE" ? ["m1", "m2"] : [`id-${text}`];
    });
    Object.assign(f.session, { userId: "owner", messageId: "start" });
    const add = (id: string) =>
        events.push({ type: "message", is_message: true, id, content: `body-${id}`, sender: { id: "owner" }, elements: [], timestamp: new Date() });
    add("start");
    f.ctx.yesimbot.asset.encode = async (text: string) => {
        if (text === "THREE" && mode !== "no-change") setTimeout(() => add("late"), 5);
        return text;
    };
    vi.spyOn(f.tool as any, "getTypingDelay").mockReturnValue(20);
    const ctx = stubCtx({}),
        logging = loggingStub();
    const prompt = new PromptService(ctx, {} as any, logging);
    const userTemplate = mode === "hidden" ? "custom" : "{{#WORLD_STATE}}{{> agent.partial.world_state}}{{/WORLD_STATE}}";
    prompt.registerTemplate("agent.system", "test");
    prompt.registerTemplate("agent.user", userTemplate);
    for (const name of ["world_state", "l1_history_item"])
        prompt.registerTemplate(`agent.partial.${name}`, readFileSync(new URL(`../resources/templates/${name}.mustache`, import.meta.url), "utf8"));
    const tools = ["send_message", "write"].map((name) => ({
        name,
        description: name,
        parameters: () => ({}),
        parametersJSONSchema: { type: "object", properties: {} },
    }));
    const processor = new HeartbeatProcessor(
        ctx,
        {
            heartbeat: mode === "budget" ? 1 : 4,
            contextInputBudgetTokens: 0,
            userTemplate,
            nativeToolCalling: native,
            streamAction: mode === "stream",
            newMessageStrategy: "immediate",
            busyFollowUp: {
                betweenSegmentsRefresh: mode !== "disabled",
                beforeSendRefresh: mode === "already-reviewed",
                draftMode: mode === "reference" ? "reference" : "full",
            },
        } as any,
        {
            logging,
            prompt,
            world: {} as any,
            contextBuilder: {
                build: async () => ({
                    toolSchemas: tools,
                    memoryBlocks: [],
                    worldState: {
                        channel: { id: "group", platform: "qq" },
                        self: { id: "bot" },
                        l1_working_memory: { processed_events: [], new_events: [...events] },
                    },
                }),
                buildMultimodalUserMessage: async (t: string) => t,
            } as any,
            tool: {
                getAvailableTools: () => tools,
                getTool: (name: string) => tools.find((t) => t.name === name),
                invoke: async (name: string, params: any, session: any, toolContext: any) => {
                    if (name === "write") {
                        writes++;
                        return { status: "success" };
                    }
                    const result = await f.tool.sendMessage({ ...params, session, toolContext });
                    receipts.push(result.metadata?.delivery);
                    return result;
                },
            } as any,
            l1: {
                recordHeartbeat: async () => {},
                recordThought: async () => {},
                recordAction: async (turnId: string, _p: string, _c: string, a: any) => {
                    const actionId = `action-${events.length}`;
                    events.push({ ...a, type: "agent_action", is_agent_action: true, actionId, turnId, timestamp: new Date() });
                    return actionId;
                },
                recordObservation: async (actionId: string, _p: string, _c: string, obs: any) =>
                    events.push({ ...obs, type: "agent_observation", is_agent_observation: true, actionId, timestamp: new Date() }),
            } as any,
            model: {
                chat: async (options: any) => {
                    const text = options.messages[1].content;
                    requests.push(text);
                    const index = requests.length;
                    if (index === 1 && mode === "already-reviewed") add("early");
                    if (index > 1 && mode === "failed") throw new Error("offline");
                    const draft = JSON.parse(text.split("<reply_draft>")[1]?.split("</reply_draft>")[0] ?? "{}");
                    const send = { function: "send_message", params: { message: first, ...(mode === "explicit" ? { target: "qq:group" } : {}) } };
                    const actions =
                        index === 1
                            ? mode === "prior-write"
                                ? [{ function: "write", params: {} }, send]
                                : [send]
                            : mode === "replay"
                              ? [send]
                              : mode === "mixed-replay"
                                ? [
                                      { function: "write", params: {} },
                                      { function: "send_message", params: { message: "  TWO  " } },
                                  ]
                                : mode === "edited-replay"
                                  ? [{ function: "use_reply_draft", params: { draft_id: draft.id, part: 1, replacement: "ONE" } }]
                                  : mode === "silent"
                                    ? []
                                    : mode === "rewrite"
                                      ? [{ function: "send_message", params: { message: "OK" } }]
                                      : [
                                            {
                                                function: "use_reply_draft",
                                                params: { draft_id: draft.id, ...(mode === "edit" ? { part: 1, replacement: "UPDATED" } : {}) },
                                            },
                                        ];
                    if (mode === "native")
                        return { toolCalls: actions.map((a, i) => ({ toolName: a.function, toolCallId: `call-${i}`, args: JSON.stringify(a.params) })) };
                    return { text: JSON.stringify({ thoughts: {}, actions, request_heartbeat: false }) };
                },
            } as any,
        },
    );
    try {
        const result = processor.runCycle(
            { type: "user_message", session: f.session, payload: { messageIds: ["start"] } } as any,
            (status) => statuses.push(status),
            (ids) => reads.push([...ids]),
            (seen, visible) =>
                events.filter((e) => e.type === "message" && e.id !== "start" && !seen.has(e.id) && (!visible || visible.has(e.id))).map((e) => e.id),
        );
        await vi.runAllTimersAsync();
        expect(await result).toBe(true);
        const paused = !["budget", "disabled", "unknown", "no-change", "explicit", "prior-write", "already-reviewed"].includes(mode);
        const review = paused && mode !== "hidden";
        const tail =
            replay || ["silent", "failed", "hidden", "unknown"].includes(mode)
                ? []
                : mode === "rewrite"
                  ? ["OK"]
                  : [mode === "edit" ? "UPDATED" : "THREE", "FOUR"];
        expect(sent).toEqual(["ONE", "TWO", ...tail]);
        expect(!!receipts[0].paused).toBe(paused);
        expect(requests).toHaveLength(review || mode === "already-reviewed" ? 2 : 1);
        expect(writes).toBe(mode === "prior-write" ? 1 : 0);
        expect(statuses).toEqual([replay || ["failed", "hidden", "unknown"].includes(mode) ? "partial_delivery" : "sent"]);
        const reviews = requests.filter((text) => text.includes("<segment_refresh>"));
        expect(reviews).toHaveLength(Number(review));
        for (const text of reviews) {
            expect(text).toContain("body-late");
            expect(text).not.toContain("<before_send_refresh>");
            const progress = JSON.parse(text.split("<segment_refresh>")[1].split("</segment_refresh>")[0]);
            expect(progress).toMatchObject({ sentMessages: 2, totalMessages: 4, messageIds: ["m1", "m2", "id-TWO"], confirmed: ["ONE", "TWO"] });
            const draft = JSON.parse(text.split("<reply_draft>")[1].split("</reply_draft>")[0]);
            expect(draft.parts).toBe(2);
            expect(draft.message).toBe(mode === "reference" ? undefined : "THREE<sep/>FOUR");
            expect(text.split("THREE").length - 1).toBe(mode === "reference" ? 0 : 1);
        }
        expect(reads.some((ids) => ids.includes("late"))).toBe(review && !replay && mode !== "failed");
    } finally {
        vi.useRealTimers();
    }
});

it("resolves only listed same-account OneBot destinations and rejects revoked targets", async () => {
    const { tool, session, bot, ctx } = setup();
    ctx.filter = () => true;
    bot.platform = session.platform = "onebot";
    session.channelId = session.guildId = "111";
    bot.internal = {
        _get: vi.fn(async () => [
            { user_id: 33, group_id: 222, nickname: "Miaow" },
            { user_id: 44, group_id: 333, nickname: "Miaow" },
        ]),
    };
    ctx.yesimbot.world = { config: { allowedChannels: ["111", "222"].map((id) => ({ platform: "onebot", type: "guild", id })) } };
    tool.config.destinationGrants = ["222", "333"].map((id) => ({
        sourcePlatform: "onebot",
        sourceSelfId: "bot",
        sourceChannelId: "111",
        sourceGuildId: "111",
        sourceDirect: false,
        platform: "onebot",
        selfId: "bot",
        channelId: id,
        guildId: id,
        direct: false,
    }));
    const run = (args = {}) => tool.groupDestinations({ session, ...args } as any);
    expect(await run()).toMatchObject({ result: { targets: [{ target: "onebot:222", can_lookup: false }] } });
    expect((await run({ group_id: "222", query: "miaow" })).status).toBe("error");
    tool.config.groupMemberLookup = true;
    expect((await run({ group_id: "333", query: "miaow" })).status).toBe("error");
    expect(bot.internal._get).not.toHaveBeenCalled();
    expect(await run({ group_id: "222", query: "miaow" })).toMatchObject({ result: { matches: [{ user_id: "33" }] } });
    expect(await (tool as any).determineTarget(session, "onebot:222")).toMatchObject({ guild: { id: "222" } });
    ctx.yesimbot.world.config.allowedChannels.pop();
    await expect((tool as any).determineTarget(session, "onebot:222")).rejects.toThrow();
    expect((await run()).status).toBe("error");
});
