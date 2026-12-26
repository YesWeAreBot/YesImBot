import { Argv, Context, Logger, Session, Universal } from "koishi";
import { CQCode, OneBot } from "koishi-plugin-adapter-onebot";

import type { AssetService } from "../asset";
import { replyTurnSignal } from "../contracts/reply-turn";
import { TableName } from "../shared/constants";
import type { HistoryConfig } from "./config";
import { firstObservation, readFloors } from "./history-floor";
import { normalizeOneBotMessageContent } from "./onebot-faces";
import type { WorldStateService } from "./service";

type BackfillSource = NonNullable<import("./types").MessageData["sender"]["discovery"]>;
type NativeMessage = Parameters<typeof OneBot.adaptMessage>[1] & { target_id?: string | number; user_id?: string | number };

interface Target {
    session: Session;
    channelId: string;
    initial: Promise<number | undefined>;
    floor: number;
    generation: number;
    task?: Promise<BackfillResult>;
}

export interface BackfillResult {
    fetched: number;
    duplicates: number;
    failureStages: Record<string, number>;
    stored: number;
    skipReasons: Record<string, number>;
    skipped: number;
    failed: number;
    messageIds: string[];
}

export function backfillFailureReason(error: unknown): string {
    if (!(error instanceof Error)) return "未知异常";
    switch (error.message) {
        case "补录期间会话授权或历史状态已改变":
        case "当前适配器没有 OneBot 历史查询接口":
        case "OneBot 历史查询目标 ID 无效":
        case "OneBot 历史查询超时":
        case "OneBot 历史响应未返回消息列表":
            return error.message;
        default:
            break;
    }
    if (error.name === "AbortError") return "请求已取消";
    if (error.name === "TimeoutError") return "请求超时";
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "SQLITE_BUSY", "SQLITE_CONSTRAINT"].includes(code)) return code;
    return "未分类异常";
}

const numericId = (value: unknown) => (typeof value === "string" && /^-?\d+$/.test(value)) || Number.isSafeInteger(value);
const PAGE_SIZE = 30;
const MAX_PAGES = 3;
const REQUEST_TIMEOUT_MS = 5000;
export const ONEBOT_BACKFILL_TIMEOUT_MS = 20000;
const MAX_TARGETS = 256;
const BACKGROUND_TARGETS_PER_TICK = 4;

function belongsToTarget(row: NativeMessage, session: Session, channelId: string): boolean {
    if (!row || !numericId(row.message_id) || !numericId(row.sender?.user_id) || !Number.isSafeInteger(row.time)) return false;
    if (!Array.isArray(row.message) && typeof row.message !== "string") return false;
    if (!session.isDirect) return row.message_type === "group" && String(row.group_id) === channelId && !row.guild_id;
    if (row.message_type !== "private" || row.group_id || row.guild_id) return false;
    const peer = channelId.slice("private:".length);
    const sender = String(row.sender.user_id);
    // An outbound private message must identify the destination explicitly.
    return sender === peer || (sender === session.selfId && String(row.target_id) === peer);
}

export class OneBotHistoryBackfill {
    private readonly targets = new Map<string, Target>();
    private stopTimer?: () => void;
    private stopStatus?: () => void;
    private stopped = true;
    private ticking = false;

    constructor(
        private readonly ctx: Context,
        private readonly settings: HistoryConfig["onebotHistory"],
        private readonly world: WorldStateService,
        private readonly asset: AssetService,
        private readonly logger: Logger,
    ) {}

    start(): void {
        if (!this.settings?.enabled || !this.stopped) return;
        this.stopped = false;
        this.stopTimer = this.ctx.setInterval(() => this.runTick(), this.settings.intervalSeconds * 1000);
        this.stopStatus = this.ctx.on("bot-status-updated", () => this.runTick());
    }

    stop(): void {
        this.stopped = true;
        this.stopTimer?.();
        this.stopStatus?.();
        this.targets.clear();
    }

    observe(session: Session): void {
        if (!this.allowed(session)) return;
        const channelId = session.channelId!;
        const key = JSON.stringify([session.platform, session.selfId, channelId]);
        const current = this.targets.get(key);
        if (current) {
            current.session = session;
            return;
        }
        if (this.targets.size >= MAX_TARGETS) return;
        // Persist the first safe boundary once per account and channel, not per process.
        const generation = this.world.l2_manager.getHistoryGeneration({ platform: "onebot", channelId });
        // OneBot timestamps cannot order messages within the reset second.
        const floor = (Math.floor(Date.now() / 1000) + (generation > 0 ? 1 : 0)) * 1000;
        const initial = firstObservation(this.ctx.database, session.selfId, channelId, floor).catch(() => undefined);
        this.targets.set(key, { session, channelId, initial, floor, generation });
    }

    async refresh(session: Session, messageId?: string, source: BackfillSource = "onebot-tool", signal = replyTurnSignal()): Promise<BackfillResult> {
        if (!this.allowed(session)) throw new Error("当前会话未启用 OneBot 历史补录");
        this.observe(session);
        const target = this.targets.get(JSON.stringify([session.platform, session.selfId, session.channelId]));
        if (!target) throw new Error("OneBot 历史补录会话已达上限");
        const deadline = AbortSignal.timeout(ONEBOT_BACKFILL_TIMEOUT_MS);
        const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
        if (messageId !== undefined && (!numericId(messageId) || !Number.isSafeInteger(Number(messageId)))) throw new Error("消息 ID 不可用于 OneBot 回读");

        requestSignal.throwIfAborted();
        let abort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
            abort = () => reject(requestSignal.reason);
            requestSignal.addEventListener("abort", abort, { once: true });
        });
        try {
            return await Promise.race([this.syncPage(target, source, messageId, requestSignal), cancelled]);
        } finally {
            requestSignal.removeEventListener("abort", abort);
        }
    }

    private allowed(session: Session): boolean {
        const channel = session.channelId ?? "";
        return (
            !this.stopped &&
            session.platform === "onebot" &&
            !!session.selfId &&
            !!session.bot?.internal &&
            (session.isDirect ? /^private:\d+$/.test(channel) : /^\d+$/.test(channel) && session.guildId === channel) &&
            this.ctx.filter(session) &&
            this.world.isChannelAllowed(session)
        );
    }

    private async runTick(): Promise<void> {
        if (this.ticking || this.stopped) return;
        this.ticking = true;
        try {
            for (const [key, target] of [...this.targets].slice(0, BACKGROUND_TARGETS_PER_TICK)) {
                this.targets.delete(key);
                this.targets.set(key, target);
                if (!this.allowed(target.session) || target.session.bot.status !== Universal.Status.ONLINE) continue;
                try {
                    await this.sync(target, "onebot-periodic");
                } catch (error) {
                    this.logger.debug("OneBot 历史补录未完成 · 周期同步 · " + backfillFailureReason(error));
                }
            }
        } finally {
            this.ticking = false;
        }
    }

    private sync(target: Target, source: BackfillSource): Promise<BackfillResult> {
        if (target.task) return target.task;
        const job = this.syncPage(target, source).finally(() => {
            if (target.task === job) target.task = undefined;
        });
        target.task = job;
        return job;
    }

    private async syncPage(target: Target, source: BackfillSource, messageId?: string, signal?: AbortSignal): Promise<BackfillResult> {
        const { session, channelId } = target;
        const scope = { platform: "onebot", channelId };
        let generation: number;
        let clearedAt: number | undefined;
        for (;;) {
            signal?.throwIfAborted();
            const before = this.world.l2_manager.getHistoryGeneration(scope);
            await this.world.l2_manager.waitForHistoryClear(scope);
            generation = this.world.l2_manager.getHistoryGeneration(scope);
            clearedAt = this.world.l2_manager.getLastHistoryClearAt?.(scope);
            if (generation === before) break;
        }
        if (target.generation !== generation) {
            target.generation = generation;
            const resetFloor = (Math.floor((clearedAt ?? Date.now()) / 1000) + 1) * 1000;
            target.floor = Math.max(target.floor, resetFloor);
        }
        const initial = (await target.initial) ?? (await firstObservation(this.ctx.database, session.selfId, channelId, target.floor));
        const floors = await readFloors(this.ctx.database, channelId, !!session.isDirect);
        const clear = Math.max(floors.clear, clearedAt !== undefined ? (Math.floor(clearedAt / 1000) + 1) * 1000 : generation ? target.floor : 0);
        const floor = Math.max(initial, clear, floors.expired);
        const assertCurrent = () => {
            signal?.throwIfAborted();
            if (!this.allowed(session) || session.channelId !== channelId || this.world.l2_manager.getHistoryGeneration(scope) !== generation)
                throw new Error("补录期间会话授权或历史状态已改变");
        };
        assertCurrent();
        const internal = session.bot.internal;
        if (typeof internal?._get !== "function") throw new Error("当前适配器没有 OneBot 历史查询接口");
        const nativeTarget = Number(session.isDirect ? channelId.slice(8) : channelId);
        if (!Number.isSafeInteger(nativeTarget) || nativeTarget <= 0) throw new Error("OneBot 历史查询目标 ID 无效");
        const params = session.isDirect ? { user_id: nativeTarget, count: PAGE_SIZE } : { group_id: nativeTarget, count: PAGE_SIZE };
        const action = session.isDirect ? "get_friend_msg_history" : "get_group_msg_history";
        const request = async (method: string, params: object) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const response = await Promise.race([
                internal._get(method, params),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error("OneBot 历史查询超时")), REQUEST_TIMEOUT_MS);
                }),
            ]).finally(() => clearTimeout(timer));
            assertCurrent();
            return response;
        };
        const native: NativeMessage[] = [];
        const pageIds = new Set<string>();
        if (messageId !== undefined) {
            native.push(await request("get_msg", { message_id: Number(messageId) }));
        } else {
            const cursors = new Set<string>();
            let cursorParams = {};
            for (let page = 0; page < MAX_PAGES; page++) {
                let reply;
                try {
                    reply = await request(action, { ...params, ...cursorParams });
                } catch (error) {
                    assertCurrent();
                    if (!page) throw error;
                    // Older adapters may accept the initial read without paging support.
                    break;
                }
                const messages: NativeMessage[] = Array.isArray(reply) ? reply : reply?.messages;
                if (!Array.isArray(messages)) {
                    if (!page) throw new Error("OneBot 历史响应未返回消息列表");
                    break;
                }
                const batch = messages.slice(0, PAGE_SIZE);
                native.push(...batch);
                const prior = pageIds.size;
                for (const row of batch) if (belongsToTarget(row, session, channelId)) pageIds.add(String(row.message_id));
                if (pageIds.size === prior || batch.length < PAGE_SIZE) break;
                const oldest = batch
                    .filter((row) => belongsToTarget(row, session, channelId))
                    .sort((a, b) => a.time - b.time || Number(a.message_seq) - Number(b.message_seq))[0];
                if (!oldest || oldest.time * 1000 < floor) break;
                const snowluma = this.settings?.backend === "snowluma";
                const cursor = snowluma ? oldest.message_id : oldest.message_seq;
                if (!numericId(cursor) || cursors.has(String(cursor))) break;
                cursors.add(String(cursor));
                if (snowluma && !Number.isSafeInteger(Number(cursor))) break;
                cursorParams = snowluma
                    ? { message_id: Number(cursor), reverse_order: true }
                    : { message_seq: String(cursor), reverseOrder: !session.isDirect && (this.settings?.backend ?? "napcat") === "napcat" };
            }
            assertCurrent();
        }
        const result: BackfillResult = {
            fetched: native.length,
            skipReasons: {},
            duplicates: 0,
            failureStages: {},
            stored: 0,
            skipped: 0,
            failed: 0,
            messageIds: [],
        };
        const skip = (reason: string) => {
            result.skipped++;
            result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1;
            return false;
        };
        const rows = native
            .filter((row) => {
                if (!belongsToTarget(row, session, channelId)) return skip("invalid_or_wrong_target");
                if (messageId !== undefined && String(row.message_id) !== messageId) return skip("wrong_id");
                const time = row.time * 1000;
                if (time < clear) return skip("before_history_clear");
                if (time < floors.expired) return skip("retention");
                if (time < initial) return skip("before_first_observation");
                return true;
            })
            .sort((a, b) => a.time - b.time);
        if (!rows.length) return result;
        const known = await this.ctx.database.get(TableName.Messages, { ...scope, id: { $in: rows.map((row) => String(row.message_id)) } }, ["id"]);
        const seen = new Set(known.map((row) => row.id));
        const attempted = new Set<string>();
        const fail = (stage: string, error?: unknown) => {
            result.failed++;
            result.failureStages[stage] = (result.failureStages[stage] ?? 0) + 1;
            if (result.failureStages[stage] === 1)
                this.logger.debug(`OneBot 历史补录失败 · ${source} · ${stage} · ${error instanceof TypeError ? "TypeError" : "processing_error"}`);
        };
        for (const row of rows) {
            assertCurrent();
            const id = String(row.message_id);
            if (attempted.has(id)) {
                result.duplicates++;
                skip("duplicate_page");
                continue;
            }
            attempted.add(id);
            let stage = "decode";
            // Historical payloads cannot distinguish our protected command output
            // from ordinary bot replies. Live send receipts retain this metadata.
            if (seen.has(id) || String(row.sender.user_id) === session.selfId) {
                skip(seen.has(id) ? "already_exists" : "self_message");
                continue;
            }
            try {
                // Strip the detached quote before invoking the adapter decoder;
                // its reply lookup fetches another message and can recurse.
                const chain = CQCode.parse(row.message);
                const quoteId = chain[0]?.type === "reply" ? String(chain.shift()!.attrs.id) : undefined;
                const message = await OneBot.adaptMessage(session.bot as any, {
                    ...row,
                    message: chain.map((part) => ({ type: part.type, data: part.type === "text" ? { text: part.attrs.content } : part.attrs })),
                });
                const event = session.bot.session({
                    type: "message",
                    channel: session.event.channel ? { ...session.event.channel } : undefined,
                    guild: session.event.guild ? { ...session.event.guild } : undefined,
                    user: { id: String(row.sender.user_id), name: row.sender.nickname },
                    message: { id, content: message.content },
                    timestamp: row.time * 1000,
                });
                stage = "normalize";
                const content = await normalizeOneBotMessageContent(event);
                // Configuration command inputs are intentionally excluded by
                // live capture too. Never reintroduce their arguments.
                stage = "command-filter";
                // Detached Satori sessions may lack Koishi's stripped mixin. Never dispatch history through live middleware.
                const text = event.stripped?.content ?? content.replace(/^(?:\s*<at\b[^>]*\/>\s*)+/i, "").trim();
                const commandSession = event.stripped
                    ? event
                    : Object.create(event, {
                          stripped: { value: { content: text, appel: false, hasAt: false, atSelf: false, prefix: null } },
                      });
                const argv = Argv.parse(text);
                argv.session = commandSession;
                const name = this.ctx.$commander.inferCommand(argv)?.name;
                if (name === "conf" || name?.startsWith("conf.") || /(?:^|\s)[!/＃#.]*(?:yib\.)?conf(?:[.\s]|$)/i.test(text)) {
                    skip("protected_command");
                    continue;
                }
                stage = "asset";
                const transformed = await this.asset.transform(content, { session: event });
                assertCurrent();
                stage = "record";
                const outcome = await this.world.recordMessage(
                    {
                        ...scope,
                        id,
                        channelType: session.isDirect ? "private" : "guild",
                        sender: { id: String(row.sender.user_id), name: row.sender.card || row.sender.nickname, discovery: source },
                        content: transformed,
                        timestamp: new Date(row.time * 1000),
                        quoteId,
                    },
                    generation,
                    { backfilled: true, signal },
                );
                if (outcome === "stored") {
                    result.stored++;
                    result.messageIds.push(id);
                    seen.add(id);
                } else if (outcome === "duplicate") skip("already_exists");
                else fail("record");
            } catch (error) {
                assertCurrent();
                fail(stage, error);
            }
        }
        return result;
    }
}
