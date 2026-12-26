import { Argv, Context, Logger, Random, Session, h } from "koishi";
import type { Universal } from "koishi";
import { CQCode } from "koishi-plugin-adapter-onebot";

import { AssetService } from "../asset";
import type { LoggerService } from "../logger";
import { withConversationLog } from "../logger/conversation";
import { isConversationReportEnabled, recordConversationReport, withConversationReport } from "../logger/conversation-report";
import { TableName } from "../shared/constants";
import { handleError } from "../shared/errors";
import { truncate } from "../shared/utils";
import { conversationChannelId, conversationCid } from "../shared/utils/conversation-scope";
import { HistoryConfig } from "./config";
import { getModelMessageOrigin } from "./message-origin";
import { normalizeOneBotMessageContent } from "./onebot-faces";
import { WorldStateService } from "./service";
import { AgentStimulus, MessageData, SystemEventData, SystemEventPayload, UserMessagePayload } from "./types";

interface PendingCommand {
    commandEventId: string;
    scope: string;
    invokerId: string;
    timestamp: number;
    session: Session;
    configCommand?: boolean;
}

// Only live deliveries enter this window. A database duplicate may be a backfilled message.
export class LiveDeliveryWindow {
    private readonly seen = new Map<string, number>();
    clear() {
        this.seen.clear();
    }
    accept(session: Session, generation?: number, now = Date.now()): boolean {
        if (!session.messageId || !session.platform || !session.selfId || !conversationChannelId(session)) return true;
        const key = JSON.stringify([session.platform, session.selfId, session.isDirect, conversationChannelId(session), generation, session.messageId]);
        const previous = this.seen.get(key);
        if (previous !== undefined && now >= previous && now - previous < 120000) return false;
        this.seen.delete(key);
        if (this.seen.size >= 4096) this.seen.delete(this.seen.keys().next().value!);
        this.seen.set(key, now);
        return true;
    }
}

export class EventListenerManager {
    private readonly liveDeliveries = new LiveDeliveryWindow();
    private readonly disposers: Array<() => boolean> = [];
    private readonly pendingCommands = new Map<string, PendingCommand[]>();
    private cleanupTimer?: () => void;
    private generation = 0;
    private readonly configReplies = new WeakSet<Session>();
    private logger: Logger;

    constructor(
        private ctx: Context,
        private service: WorldStateService,
        private config: HistoryConfig,
        private logging: LoggerService,
        private assetService: AssetService,
    ) {
        this.logger = logging.getLogger("[世界状态]");
    }

    public start(): void {
        if (this.cleanupTimer) return;
        this.registerEventListeners();
        this.cleanupTimer = this.ctx.setInterval(() => this.cleanupPendingCommands(), 60 * 1000);
    }

    public stop(): void {
        this.generation++;
        this.cleanupTimer?.();
        this.cleanupTimer = undefined;
        this.disposers.forEach((dispose) => dispose());
        this.disposers.length = 0;
        this.pendingCommands.clear();
        this.liveDeliveries.clear();
    }

    public cleanupPendingCommands(): void {
        const now = Date.now();
        const expirationTime = 5 * 60 * 1000; // 5 分钟
        let cleanedCount = 0;

        for (const [channelId, commands] of this.pendingCommands.entries()) {
            const initialCount = commands.length;
            const activeCommands = commands.filter((cmd) => now - cmd.timestamp < expirationTime);
            cleanedCount += initialCount - activeCommands.length;

            if (activeCommands.length === 0) {
                this.pendingCommands.delete(channelId);
            } else {
                this.pendingCommands.set(channelId, activeCommands);
            }
        }
        if (cleanedCount > 0) {
            this.logger.debug(`清理了 ${cleanedCount} 个过期待定指令`);
        }
    }

    private registerEventListeners(): void {
        this.disposers.push(
            this.ctx.middleware(async (session, next) => {
                const receivedAt = Date.now();
                if (!this.service.isChannelAllowed(session)) {
                    return next();
                }

                if (session.author?.isBot) return next();

                // Configuration command arguments may contain a new credential. Keep
                // the command audit event, but never write the command message body.
                const parsed = session.argv;
                const command = parsed?.command ?? (parsed ? this.ctx.$commander.inferCommand({ ...parsed, tokens: parsed.tokens?.slice() }) : undefined);
                if (isConfigCommand(command?.name)) return next();
                const trace = this.logging?.startConversationReport?.(session);
                return withConversationReport(trace, () =>
                    withConversationLog(session, undefined, async () => {
                        const historyScope = {
                            platform: session.platform,
                            channelId: conversationChannelId(session)!,
                            channelType: (session.isDirect ? "private" : "guild") as "private" | "guild",
                        };
                        const generation = this.service.l2_manager?.getHistoryGeneration(historyScope);
                        const isCurrentGeneration = () =>
                            generation === undefined || this.service.l2_manager?.getHistoryGeneration(historyScope) === generation;

                        let stored: Awaited<ReturnType<WorldStateService["recordMessage"]>>;
                        try {
                            if (isConversationReportEnabled()) {
                                recordConversationReport("ingress.received", {
                                    adapterEvent: session.event?._data,
                                    parsed: session.toJSON(),
                                });
                            }
                            stored = await this.recordUserMessage(session, generation);
                        } catch (error) {
                            handleError(this.logger, error, "记录用户消息");
                            return next();
                        }
                        const result = await next();
                        if (stored === "failed" || stored === "invalidated" || !isCurrentGeneration()) {
                            this.logger.debug("消息未写入历史或历史已清理 · 跳过回复判定 · %s", stored);
                            return result;
                        }

                        if (result === undefined && !(session as any)["__commandHandled"]) {
                            if (!this.liveDeliveries.accept(session, generation)) {
                                this.logger.debug("已处理过这条实时消息，跳过重复的回复判断");
                                return result;
                            }
                            const hooks = this.ctx.lifecycle.filterHooks(this.ctx.lifecycle._hooks["yesimbot/before-user-stimulus"] || [], session);
                            const results = await Promise.allSettled(
                                hooks.map((hook) => Promise.resolve().then(() => hook.callback.call(session, session, receivedAt))),
                            );
                            for (const result of results) {
                                if (result.status === "rejected") handleError(this.logger, result.reason, "用户消息前置处理");
                            }
                            if (!isCurrentGeneration()) {
                                this.logger.debug("前置处理期间历史已清理 · 跳过回复判定");
                                return result;
                            }
                            const stimulus: AgentStimulus<UserMessagePayload> = {
                                type: "user_message",
                                channelCid: conversationCid(session),
                                session,
                                priority: 5,
                                payload: { messageIds: [session.messageId!] },
                                ...(generation !== undefined ? { historyGeneration: generation } : {}),
                            };
                            this.ctx.emit(session, "agent/stimulus", stimulus, this.service.stimulusOwnerId);
                        }
                        return result;
                    }),
                );
            }),
        );

        this.disposers.push(
            this.ctx.on("command/before-execute", (argv) => {
                (argv.session! as any)["__commandHandled"] = true;
                return this.handleCommandInvocation(argv);
            }),
        );

        this.disposers.push(this.ctx.on("before-send", (session, options) => this.matchCommandResult(session, options), true));
        this.disposers.push(this.ctx.on("after-send", (session) => this.recordBotSentMessage(session), true));

        this.disposers.push(
            this.ctx.on("message", (session) => {
                if (!this.service.isChannelAllowed(session)) return;
                if (session.userId === session.bot.selfId && !session.scope) {
                    if (this.config.ignoreSelfMessage) return;
                    this.handleOperatorMessage(session);
                }
            }),
        );

        this.disposers.push(
            this.ctx.on("internal/session", (session) => {
                if (!this.service.isChannelAllowed(session)) return;

                if (session.type === "notice" && session.platform == "onebot") return this.handleNotice(session);
                if (session.type === "guild-member" && session.platform == "onebot") return this.handleGuildMember(session);
            }),
        );
    }

    private async handleNotice(session: Session): Promise<void> {
        const target = {
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: session.isDirect ? ("private" as const) : ("guild" as const),
        };
        const generation = this.service.l2_manager?.getHistoryGeneration(target);
        await this.service.observeChannel(session);
        if (session.subtype !== "poke") return;

        const raw = session.event._data;
        const authorId = raw?.user_id ?? session.userId;
        const targetId = raw?.target_id;
        const action = typeof raw?.action === "string" ? raw.action.trim() : "";
        const suffix = typeof raw?.suffix === "string" ? raw.suffix.trim() : "";
        await this.service.recordSystemEvent(
            {
                id: `sysevt_poke_${Random.id()}`,
                ...target,
                type: "notice-poke",
                timestamp: new Date(),
                payload: {
                    details: {
                        ...(authorId !== undefined && { authorId }),
                        ...(targetId !== undefined && { targetId }),
                        ...(action && { action }),
                        ...(suffix && { suffix }),
                    },
                },
                message: `系统提示：${authorId ?? "有人"} ${action || "戳了戳"} ${targetId ?? "一位用户"}${suffix ? ` ${suffix}` : ""}`,
            },
            generation,
        );
    }

    private async handleGuildMember(session: Session): Promise<void> {
        if (session.subtype !== "ban") return;
        await this.service.observeChannel(session);
        const raw = session.event._data;
        if (typeof raw?.duration !== "number" && typeof raw?.duration !== "string") return;
        if (typeof raw.duration === "string" && !raw.duration.trim()) return;
        const seconds = Number(raw?.duration);
        if (!Number.isFinite(seconds)) return;
        const duration = seconds * 1000;
        if (!Number.isFinite(duration)) return;
        const selfId = session.selfId || session.bot.selfId;
        const userId = session.event.user?.id ?? (raw?.user_id === undefined ? undefined : String(raw.user_id));
        const allMembers = String(raw?.user_id) === "0" || (duration < 0 && userId === undefined);
        if (!allMembers && (!userId || duration < 0)) return;
        const released = raw?.sub_type === "lift_ban" || duration === 0;
        const timestamp = new Date();
        const isTargetingBot = userId === selfId;
        const type = allMembers ? (released ? "guild-all-member-unban" : "guild-all-member-ban") : released ? "guild-member-unban" : "guild-member-ban";
        const payload: Partial<SystemEventData> = {
            type,
            payload: {
                details: {
                    user: userId === undefined ? undefined : { ...session.event.user, id: userId },
                    operator: session.event.operator,
                    duration,
                    selfId,
                },
            },
            message: allMembers
                ? `系统提示：管理员 "${session.event.operator?.id}" ${released ? "解除了" : "开启了"}全体禁言`
                : released
                  ? `系统提示：管理员 "${session.event.operator?.id}" 已解除用户 "${userId}" 的禁言`
                  : `系统提示：管理员 "${session.event.operator?.id}" 已将用户 "${userId}" 禁言，时长为 ${duration}ms`,
        };

        if (allMembers) {
            await this.service.updateMuteStatus(conversationCid(session), released ? 0 : Infinity, selfId, "all");
        } else if (isTargetingBot || this.ctx.bots.some((bot) => bot.platform === session.platform && bot.selfId === userId)) {
            await this.service.updateMuteStatus(conversationCid(session), released ? 0 : timestamp.getTime() + duration, userId);
        }
        await this.service.recordSystemEvent({
            id: `sysevt_${released ? "unban" : "ban"}_${Random.id()}`,
            platform: session.platform,
            channelId: conversationChannelId(session),
            channelType: session.isDirect ? "private" : "guild",
            timestamp,
            ...payload,
        } as SystemEventData);
        if (!allMembers && released && isTargetingBot && !this.service.isBotMuted(conversationCid(session), selfId)) {
            const stimulus: AgentStimulus<SystemEventPayload> = {
                type: "system_event",
                channelCid: conversationCid(session),
                session,
                priority: 8,
                payload: payload as SystemEventPayload,
            };
            this.ctx.emit(session, "agent/stimulus", stimulus, this.service.stimulusOwnerId);
        }
    }

    private async handleOperatorMessage(session: Session): Promise<void> {
        this.logger.debug(`记录手动发送的消息 | 频道: ${conversationCid(session)}`);
        await this.recordBotSentMessage(session, true);
    }

    private async handleCommandInvocation(argv: Argv): Promise<void> {
        const { session, command, source } = argv;
        if (!session || !command) return;
        const generation = this.generation;
        const configCommand = isConfigCommand(command.name);

        this.logger.info(`记录指令调用 | 用户: ${session.author.name || session.userId} | 指令: ${command.name} | 频道: ${conversationCid(session)}`);
        const commandEventId = `cmd_invoked_${session.messageId || "call"}_${Random.id()}`;

        const eventPayload: SystemEventData = {
            id: commandEventId,
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: session.isDirect ? "private" : "guild",
            type: "command-invoked",
            timestamp: new Date(),
            payload: {
                actor: `user:${session.platform}:${session.userId}`,
                authority: (session.user as any)?.authority ?? null,
                operation: command.name,
                status: "invoked",
                scope: "channel",
                origin: { platform: session.platform, selfId: session.selfId, adapter: session.bot?.platform, channelId: session.channelId },
                target: { platform: session.platform, selfId: session.selfId, channelId: session.channelId },
                invokedAt: new Date().toISOString(),
                name: command.name,
                ...(configCommand ? {} : { source }),
                invoker: { pid: session.userId, name: session.author.nick || session.author.name },
            },
            message: `系统提示：用户 "${session.author.name || session.userId}" 调用了指令 "${command.name}"`,
        };

        await this.service.observeChannel(session);
        await this.service.recordSystemEvent(eventPayload);
        if (generation !== this.generation) return;

        const key = this.commandKey(session);
        const pendingList = this.pendingCommands.get(key) || [];
        pendingList.push({
            commandEventId,
            scope: session.scope ?? "",
            invokerId: session.userId ?? "",
            timestamp: Date.now(),
            session,
            configCommand,
        });
        this.pendingCommands.set(key, pendingList);
    }

    private commandKey(session: Session): string {
        return JSON.stringify([session.platform, conversationChannelId(session), session.selfId || session.bot?.selfId]);
    }

    private async matchCommandResult(session: Session, options?: Universal.SendOptions): Promise<void> {
        this.cleanupPendingCommands();
        if (!session.scope || !options?.session) return;

        const key = this.commandKey(session);
        const pendingInChannel = this.pendingCommands.get(key);
        if (!pendingInChannel?.length) return;

        // command scope 是固定作用域；真实编码器通过 options.session 传递调用者。
        // 同一个 Session 并发执行同名命令仍有歧义，宁可不关联也不能猜测 FIFO。
        const candidates = pendingInChannel.filter((p) => p.session === options.session && p.scope === session.scope);
        if (candidates.length !== 1) return;
        const pendingIndex = pendingInChannel.indexOf(candidates[0]);

        const [pendingCmd] = pendingInChannel.splice(pendingIndex, 1);
        if (!pendingInChannel.length) this.pendingCommands.delete(key);
        this.logger.debug(`匹配到指令结果 | 事件ID: ${pendingCmd.commandEventId}`);
        if (pendingCmd.configCommand) this.configReplies.add(session);

        const [existingEvent] = await this.ctx.database.get(TableName.SystemEvents, { id: pendingCmd.commandEventId });
        if (existingEvent) {
            const updatedPayload = {
                ...existingEvent.payload,
                status: "response-observed",
                returnedAt: new Date().toISOString(),
                ...(pendingCmd.configCommand ? {} : { result: session.content }),
            };
            await this.ctx.database.set(TableName.SystemEvents, { id: pendingCmd.commandEventId }, { payload: updatedPayload });
        }
    }

    private async recordUserMessage(session: Session, capturedGeneration?: number) {
        const generation =
            capturedGeneration ??
            this.service.l2_manager?.getHistoryGeneration({
                platform: session.platform,
                channelId: conversationChannelId(session)!,
                channelType: session.isDirect ? "private" : "guild",
            });
        await this.service.observeChannel(session);
        /* prettier-ignore */
        this.logger.info(`用户消息 | 字符数: ${(session.content ?? "").length}`);

        if (session.guildId) {
            await this.updateMemberInfo(session);
        }

        // 使用原生序列化还原被分离到 session.quote 的引用元素。
        let messageContent = await normalizeOneBotMessageContent(session, session.toJSON().message?.content ?? session.content ?? "");
        // Some adapters render forward segments as unsupported text. Recover only
        // the explicit OneBot segment resource ID, never QQ raw.msgId/resId guesses.
        if (session.platform === "onebot" && session.onebot?.message) {
            try {
                const segments = CQCode.parse(session.onebot.message);
                for (const element of segments) {
                    if (element.type !== "forward" || typeof element.attrs.id !== "string" || !element.attrs.id) continue;
                    const marker = h("forward", { id: element.attrs.id }).toString();
                    if (!h.parse(messageContent || "").some((existing) => existing.type === "forward" && existing.attrs.id === element.attrs.id))
                        messageContent = (messageContent || "") + marker;
                }
            } catch {
                this.logger.debug("原始转发引用提取失败，保留适配器内容");
            }
        }
        const content = await this.assetService.transform(messageContent ?? "", { session });
        this.logger.debug(`记录转义后的消息：${content}`);

        const message: MessageData = {
            id: session.messageId!,
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: session.isDirect ? "private" : "guild",
            sender: {
                id: session.userId ?? "",
                name: session.author.nick || session.author.name,
                roles: roleIds(session.author.roles),
            },
            content,
            timestamp: new Date(session.timestamp),
            quoteId: session.quote?.id,
        };
        const outcome = await this.service.recordMessage(message, generation);
        recordConversationReport("ingress.history", { outcome, message });
        return outcome;
    }

    private async recordBotSentMessage(session: Session, operator = false): Promise<void> {
        if (
            this.configReplies.has(session) ||
            session.scope === "commands.conf" ||
            session.scope?.startsWith("commands.conf.") ||
            (typeof this.ctx.filter === "function" && !this.ctx.filter(session)) ||
            !session.content ||
            !session.messageId
        )
            return;

        // Bind the event before channel lookup or media processing can outlive a reset.
        const generation = this.service.l2_manager?.getHistoryGeneration({
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: session.isDirect ? "private" : "guild",
        });
        await this.service.observeChannel(session);
        this.logger.debug(`记录机器人消息 | 频道: ${conversationCid(session)} | 消息ID: ${session.messageId}`);

        const origin = operator ? "operator" : session.scope?.startsWith("commands.") ? "framework" : getModelMessageOrigin();
        const message: MessageData = {
            id: session.messageId,
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: session.isDirect ? "private" : "guild",
            sender: { id: session.bot.selfId, name: session.bot.user?.nick || session.bot.user?.name || "", ...(origin ? { origin } : {}) },
            content: await this.assetService.transform(await normalizeOneBotMessageContent(session, session.toJSON().message?.content ?? session.content), {
                session,
            }),
            timestamp: new Date(session.timestamp),
            quoteId: session.quote?.id,
        };
        await this.service.recordMessage(message, generation);
    }

    private async updateMemberInfo(session: Session): Promise<void> {
        if (!session.guildId || !session.author) return;

        try {
            const memberKey = { pid: session.userId, platform: session.platform, guildId: session.guildId };
            const memberData = {
                name: session.author.nick || session.author.name,
                roles: roleIds(session.author.roles),
                avatar: session.author.avatar,
                lastActive: new Date(),
            };

            const existing = await this.ctx.database.get(TableName.Members, memberKey);
            if (existing.length > 0) {
                await this.ctx.database.set(TableName.Members, memberKey, memberData);
            } else {
                await this.ctx.database.create(TableName.Members, { ...memberKey, ...memberData });
            }
        } catch (error) {
            this.logger.error(`更新成员信息失败: ${error.message}`);
        }
    }
}
// #endregion

/** 兼容旧适配器的角色 ID 数组及新版 Satori 的角色对象数组。 */
function roleIds(roles?: ReadonlyArray<string | { id: string }>): string[] | undefined {
    return roles?.map((role) => (typeof role === "string" ? role : role.id));
}

function isConfigCommand(name?: string): boolean {
    return name === "conf" || name?.startsWith("conf.") === true;
}
