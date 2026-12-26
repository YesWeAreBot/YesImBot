import { createHash, randomUUID } from "node:crypto";

import { Context, Logger, Session } from "koishi";

import { AssetService } from "../asset";
import { Config } from "../config";
import type { LoggerService } from "../logger";
import type { MemoryService } from "../memory/service";
import { ModelService } from "../model";
import { TableName } from "../shared/constants";
import { sanitizeDiagnostic } from "../shared/diagnostic-sanitizer";
import { getPersistentInstanceScope } from "../shared/instance-scope";
import { YesImBotService } from "../shared/service";
import { conversationChannelId } from "../shared/utils/conversation-scope";
import { HISTORY_CHANNELS, MESSAGE_KEY_MIGRATION, registerChannelModel, sessionChannelType } from "./channel-metadata";
import { HistoryCommandManager } from "./commands";
import { ConversationStateManager, pruneConversationStates, registerConversationStateModel, type ConversationStateInput } from "./conversation-state";
import { EventListenerManager } from "./event-listener";
import { historyCoordinator, withHistoryBarrier } from "./history-coordinator";
import { registerHistoryFloors, fenceRetention } from "./history-floor";
import { InteractionManager } from "./interaction-manager";
import { SemanticMemoryManager } from "./l2-semantic-memory";
import { ArchivalMemoryManager } from "./l3-archival-memory";
import { diaryDateKey } from "./memory-date";
import type { MessageWindowTarget } from "./message-window";
import { readMessageWindowPage, type MessageWindowOptions } from "./message-window";
import { OneBotHistoryBackfill } from "./onebot-history";
import { recallRawPage, type RawRecallOptions } from "./raw-recall";
import { recallStoredMemories, type StoredRecallOptions } from "./recall";
import { AgentStimulus, BotMuteStateData, DiaryEntryData, MemberData, MemoryChunkData, MessageData, SystemEventData, WorldState } from "./types";
import { ContextBuilder } from "./world-context-builder";

declare module "koishi" {
    interface Events {
        "yesimbot/before-user-stimulus": (session: Session, observedAt?: number) => void | Promise<void>;
        "yesimbot/filter-recalled-memory": (session: Session, state: any) => void | Promise<void>;
        "agent/stimulus": (stimulus: AgentStimulus<any>, ownerId?: string) => void;
        "agent/bot-muted": (target: { platform: string; selfId: string; channelId: string }) => void;
    }
    interface Tables {
        [TableName.Members]: MemberData;
        [TableName.Messages]: MessageData;
        [TableName.SystemEvents]: SystemEventData;
        [TableName.BotMuteState]: BotMuteStateData;
        [TableName.L2Chunks]: MemoryChunkData;
        [TableName.L3Diaries]: DiaryEntryData;
    }
}

export class WorldStateService extends YesImBotService<Config> {
    /** Runtime identity changes on reload. */
    public readonly stimulusOwnerId = randomUUID();

    /** Extension contract v1; feature detection also supports source checkouts. */
    public get capabilities() {
        return Object.freeze({
            beforeUserStimulus: 1 as const,
            memoryCorrectionFilter: 1 as const,
            memoryRecall: 1 as const,
            frameworkEventDetails: 1 as const,
            historyReset: 1 as const,
        });
    }

    public l1_manager: InteractionManager;
    public l2_manager: SemanticMemoryManager;
    public l3_manager: ArchivalMemoryManager;

    private logger: Logger;
    private contextBuilder: ContextBuilder;
    private readonly oneBotHistory: OneBotHistoryBackfill;
    private eventListenerManager: EventListenerManager;
    private commandManager: HistoryCommandManager;
    private readonly mutedChannels = new Map<string, number>();
    private readonly allMutedChannels = new Map<string, number>();
    private muteWrites?: Promise<void>;
    private conversationState?: ConversationStateManager;

    private readonly diarySessions = new Map<string, Session>();
    private retentionConflictLogged = false;
    private unregisterRetention?: () => void;
    private clearTimer: ReturnType<Context["setInterval"]> | null = null;

    constructor(ctx: Context, config: Config, deps: { logging: LoggerService; asset: AssetService; model: ModelService; memory?: MemoryService }) {
        super(ctx, config);
        this.logger = deps.logging.getLogger("[世界状态]");

        // Initialize all managers
        this.l1_manager = new InteractionManager(ctx, config, deps.logging);
        this.l2_manager = new SemanticMemoryManager(ctx, config, deps.logging, deps.model);
        this.l3_manager = new ArchivalMemoryManager(ctx, config, this.l1_manager, deps.logging, deps.model, this.l2_manager, (target) => {
            const session = this.diarySessions.get(JSON.stringify([target.platform, target.channelId]));
            return (
                !!session &&
                this.ctx.bots.some((bot) => bot.platform === session.platform && bot.selfId === session.selfId && bot.ctx.scope === session.bot.ctx.scope) &&
                this.ctx.filter(session) &&
                this.isChannelAllowed(session)
            );
        });
        this.contextBuilder = new ContextBuilder(ctx, config, this.l1_manager, this.l2_manager, this.l3_manager, deps.logging);
        this.eventListenerManager = new EventListenerManager(ctx, this, config, deps.logging, deps.asset);
        this.oneBotHistory = new OneBotHistoryBackfill(ctx, config.onebotHistory, this, deps.asset, this.logger);
        this.commandManager = new HistoryCommandManager(ctx, this, config, deps.logging, { model: deps.model, memory: deps.memory });
    }

    public async start(): Promise<void> {
        this.registerModels();
        const coordination = historyCoordinator(this.ctx.database);
        coordination.retentionPolicies.set(this, () => this.config.dataRetentionDays);
        this.unregisterRetention = () => {
            coordination.retentionPolicies.delete(this);
        };
        try {
            await this.startWorld();
        } catch (error) {
            this.unregisterRetention();
            throw error;
        }
    }

    private async startWorld(): Promise<void> {
        await this.migrateMessagePrimaryKey();
        for (const channel of await this.ctx.database.get(HISTORY_CHANNELS, {})) {
            if (channel.channelType) this.l2_manager.observeChannel({ platform: channel.platform, channelId: channel.channelId }, channel.channelType);
        }
        await this.initializeMuteStatus();
        this.scheduleClearTask();

        // Start sub-services
        this.l2_manager.start();
        this.l3_manager.start();
        this.oneBotHistory.start();
        this.eventListenerManager.start();
        this.commandManager.register();

        this.logger.info("服务已启动");
    }

    public async stop(): Promise<void> {
        this.conversationState?.dispose();
        this.oneBotHistory?.stop();
        this.eventListenerManager.stop();
        this.diarySessions.clear();
        this.unregisterRetention?.();
        const stoppingDiaries = this.l3_manager.stop();
        if (this.clearTimer) {
            this.clearTimer();
            this.clearTimer = null;
        }
        await Promise.all([this.l2_manager.stop(), stoppingDiaries, this.muteWrites]);
        this.logger.info("服务已停止");
    }

    public async getFrameworkEvents(memoryDomain: string) {
        const events = await this.ctx.database.get(
            TableName.SystemEvents,
            { eventScope: "mind", botKey: memoryDomain },
            { limit: 8, sort: { timestamp: "desc" } },
        );
        return events.map((e) => ({
            id: e.id,
            type: e.type,
            timestamp: e.timestamp,
            platform: e.platform,
            channelId: e.channelId,
            eventScope: e.eventScope,
            payload: JSON.stringify(sanitizeDiagnostic(e.payload)).slice(0, 1600),
        }));
    }

    public recallMemory(options: StoredRecallOptions) {
        return recallStoredMemories(this.ctx.database, options);
    }

    public async recallContext(session: Session, options: RawRecallOptions) {
        if (!this.ctx.filter(session) || !this.isChannelAllowed(session)) throw new Error("当前会话未启用记忆召回");
        const { platform } = session;
        const channelId = conversationChannelId(session);
        if (!platform || !channelId) throw new Error("当前会话缺少平台或频道");
        const target = { platform, channelId };
        const binding = () =>
            JSON.stringify([session.platform, session.channelId, session.selfId, sessionChannelType(session), session.userId, session.guildId]);
        const originalBinding = binding();
        const assertAuthorized = () => {
            if (binding() !== originalBinding) throw new Error("召回期间会话身份已改变");
            if (!this.ctx.filter(session) || !this.isChannelAllowed(session)) throw new Error("召回期间会话配置已改变");
        };
        await this.l2_manager.waitForHistoryClear(target);
        assertAuthorized();
        const historyGeneration = this.l2_manager.getHistoryGeneration(target);
        const assertCurrent = () => {
            assertAuthorized();
            if (this.l2_manager.getHistoryGeneration(target) !== historyGeneration) throw new Error("召回期间历史已清除，请重新召回");
        };
        const page = await recallRawPage(this.ctx.database, target, options);
        assertCurrent();
        if (page.kind !== "messages") {
            const state: any = { l2_retrieved_memories: [], l3_diary_entries: [] };
            const key = page.kind === "l3" ? "l3_diary_entries" : "l2_retrieved_memories";
            state[key] = page.records.map((record) => ({ ...record, timestamp: (record as any).startTimestamp }));
            await this.ctx.parallel(session, "yesimbot/filter-recalled-memory", session, state);
            assertCurrent();
            const accepted = new Set(state[key].map((record: any) => record.id));
            page.records = page.records.filter((record) => accepted.has(record.id));
            page.returned = page.records.length;
        }
        assertCurrent();
        return { ...page, historyGeneration };
    }

    /** Exact current-target raw source read. Session identity is fixed across every await. */
    public async readMessageWindow(session: Session, options: MessageWindowOptions) {
        const target = {
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            selfId: session.selfId,
            channelType: sessionChannelType(session)!,
        };
        const binding = () =>
            JSON.stringify([session.platform, session.channelId, session.selfId, sessionChannelType(session), session.userId, session.guildId]);
        const originalBinding = binding();
        const assertAuthorized = () => {
            if (binding() !== originalBinding) throw new Error("读取期间会话身份已改变");
            if (!this.ctx.filter(session) || !this.isChannelAllowed(session)) throw new Error("消息窗口会话授权或配置已改变");
        };
        assertAuthorized();
        await this.l2_manager.waitForHistoryClear(target);
        assertAuthorized();
        const historyGeneration = this.l2_manager.getHistoryGeneration(target);
        const assertCurrent = () => {
            assertAuthorized();
            if (this.l2_manager.getHistoryGeneration(target) !== historyGeneration) throw new Error("读取期间历史已清除，请重新读取");
        };
        const result = await withHistoryBarrier(historyCoordinator(this.ctx.database), target, async () => {
            assertCurrent();
            const page = await readMessageWindowPage(this.ctx.database, target, options);
            assertCurrent();
            return page;
        });
        assertCurrent();
        return { ...result, historyGeneration };
    }

    public getConversationState(session: Session, options: { includeSources?: boolean } = {}) {
        return this.withConversationState(session, (manager, target, instance, assertCurrent) =>
            manager.read(target, instance, assertCurrent, options.includeSources, this.config.continuation?.maxDurationSeconds),
        );
    }

    public updateConversationState(session: Session, input: ConversationStateInput) {
        if (input.followUp?.attentionOnly === true) {
            if (!this.config.busyFollowUp?.afterSendRefresh || this.config.newMessageStrategy === "skip") throw new Error("发送后关注未启用");
            if (input.followUp.durationSeconds > (this.config.continuation?.maxDurationSeconds ?? 300)) throw new Error("等待时长超过配置上限");
        } else if (input.followUp && this.config.continuation) {
            if (!this.config.continuation.enabled) throw new Error("会话续接未启用");
            if (input.followUp.durationSeconds > this.config.continuation.maxDurationSeconds) throw new Error("等待时长超过配置上限");
        }
        return this.withConversationState(session, (manager, target, instance, assertCurrent) => manager.update(target, instance, input, assertCurrent));
    }

    private async withConversationState<T>(
        session: Session,
        operation: (manager: ConversationStateManager, target: MessageWindowTarget, instance: string, assertCurrent: () => void) => Promise<T>,
    ) {
        const target: MessageWindowTarget = {
            platform: session.platform,
            selfId: session.selfId,
            channelId: conversationChannelId(session)!,
            channelType: sessionChannelType(session)!,
        };
        const binding = () =>
            JSON.stringify([session.platform, session.selfId, session.channelId, sessionChannelType(session), session.userId, session.guildId]);
        const original = binding(),
            instance = getPersistentInstanceScope(this.ctx);
        const assertAuthorized = () => {
            if (binding() !== original || getPersistentInstanceScope(this.ctx) !== instance) throw new Error("工作状态读取期间会话身份已改变");
            if (!this.ctx.filter(session) || !this.isChannelAllowed(session)) throw new Error("工作状态会话授权或配置已改变");
            if (!target.platform || !target.selfId || !target.channelId || !target.channelType) throw new Error("工作状态会话身份不完整");
        };
        assertAuthorized();
        await this.l2_manager.waitForHistoryClear(target);
        assertAuthorized();
        const generation = this.l2_manager.getHistoryGeneration(target);
        const assertCurrent = () => {
            assertAuthorized();
            if (this.l2_manager.getHistoryGeneration(target) !== generation) throw new Error("工作状态操作期间历史已清除");
        };
        this.conversationState ??= new ConversationStateManager(this.ctx, this.l2_manager, (error) => this.logger?.warn(`工作状态清除失败：${String(error)}`));
        const result = await withHistoryBarrier(historyCoordinator(this.ctx.database), target, async () => {
            assertCurrent();
            return operation(this.conversationState!, target, instance, assertCurrent);
        });
        assertCurrent();
        return result;
    }

    /** Administrator commands use the same full observation path as model tools. */
    public async injectRecall(session: Session, result: unknown, operation = "memory_recall") {
        if (!this.ctx.filter(session) || !this.isChannelAllowed(session)) throw new Error("当前会话未启用记忆注入");
        const { platform } = session;
        const channelId = conversationChannelId(session);
        if (!platform || !channelId) throw new Error("当前会话缺少平台或频道");
        const target = { platform, channelId };
        const generation = (result as any).historyGeneration;
        const written = await this.l2_manager.writeMemory(target, generation, () =>
            this.l1_manager.recordObservation(randomUUID(), platform, channelId, {
                turnId: randomUUID(),
                function: operation,
                status: "success",
                result,
                manualRecall: true,
            }),
        );
        if (!written) throw new Error("注入前历史已清除，请重新召回");
    }

    public async triggerDiary(session: Session, date?: string) {
        if (!this.ctx.filter(session) || !this.isChannelAllowed(session)) throw new Error("当前会话未启用 L3");
        const { platform } = session;
        const channelId = conversationChannelId(session);
        if (!platform || !channelId) throw new Error("当前会话缺少平台或频道");
        const day = date === undefined ? new Date() : new Date(`${date}T00:00:00`);
        if (!Number.isFinite(day.getTime()) || (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || diaryDateKey(day) !== date)))
            throw new Error("日期须为 YYYY-MM-DD");
        if (day > new Date()) throw new Error("不能生成未来的日记");
        const generation = this.l2_manager.getHistoryGeneration({ platform, channelId });
        const generated = await this.l3_manager.generateOnDemand(platform, channelId, day);
        if (this.l2_manager.getHistoryGeneration({ platform, channelId }) !== generation) throw new Error("生成期间历史已清除");
        const result = await this.recallContext(session, { kind: "l3", id: generated?.id, start: day.toISOString(), end: day.toISOString(), limit: 20 });
        return { ...result, generationStatus: generated ? "created" : "unchanged", generatedId: generated?.id ?? null };
    }

    public async buildWorldState(session: Session): Promise<WorldState> {
        const target = { platform: session.platform, channelId: conversationChannelId(session)! };
        await this.l2_manager.waitForHistoryClear(target);
        const generation = this.l2_manager.getHistoryGeneration(target);
        if (this.config?.onebotHistory?.enabled && session.platform === "onebot" && session.quote?.id) {
            const [quote] = await this.ctx.database.get(TableName.Messages, { ...target, id: session.quote.id }, ["id"]);
            if (!quote) {
                await this.oneBotHistory.refresh(session, session.quote.id, "onebot-quote").catch(() => this.logger.debug("OneBot 引用消息暂不可补录"));
            }
        }
        const state = await this.contextBuilder.build(session);
        if (this.l2_manager.getHistoryGeneration(target) !== generation) throw new Error("上下文构建期间历史已清除，请重新触发回复");
        await this.ctx.parallel(session, "yesimbot/filter-recalled-memory", session, state);
        if (this.l2_manager.getHistoryGeneration(target) !== generation) throw new Error("上下文构建期间历史已清除，请重新触发回复");
        return state;
    }

    /** Channel identity comes from the adapter, never from an ID prefix. */
    public refreshOneBotHistory(session: Session, messageId?: string, signal?: AbortSignal) {
        return this.oneBotHistory.refresh(session, messageId, "onebot-tool", signal);
    }

    public async observeChannel(session: Session): Promise<void> {
        this.oneBotHistory?.observe(session);
        const channelType = sessionChannelType(session);
        if (!channelType || !session.platform || !session.channelId) return;
        const target = { platform: session.platform, channelId: conversationChannelId(session)! };
        this.l2_manager.observeChannel(target, channelType);
        if (this.config.l3_memory?.enabled && this.ctx.filter(session) && this.isChannelAllowed(session)) {
            this.diarySessions.set(JSON.stringify([target.platform, target.channelId]), session);
        }
        await this.ctx.database.upsert(HISTORY_CHANNELS, [{ ...target, channelType }]);
    }

    public async recordMessage(
        message: MessageData,
        expectedGeneration?: number,
        options: { backfilled?: boolean; signal?: AbortSignal } = {},
    ): Promise<"stored" | "duplicate" | "failed" | "invalidated"> {
        if (message.channelType) this.l2_manager.observeChannel(message, message.channelType);
        // 在 L1 异步写入之前登记代次与在途任务，清除必须等待已接受的写入。
        const generation = expectedGeneration ?? this.l2_manager.getHistoryGeneration(message);
        const result: { outcome: Awaited<ReturnType<InteractionManager["recordMessage"]>> } = { outcome: "failed" };
        const recorded = await this.l2_manager.writeMemory(message, generation, async () => {
            options.signal?.throwIfAborted();
            result.outcome = await this.l1_manager.recordMessage(message);
        });
        if (!recorded || this.l2_manager.getHistoryGeneration(message) !== generation) return "invalidated";
        if (result.outcome !== "stored" || options.backfilled) return result.outcome;
        if (this.config.l3_memory?.messageThreshold) {
            void this.l3_manager.observeMessage(message).catch((error) => this.logger.warn(`L3 消息触发失败：${String(error)}`));
        }
        if (this.config.l2_memory.enabled) this.l2_manager.addMessageToBuffer(message);
        return result.outcome;
    }

    public isChannelAllowed(session: Session): boolean {
        const { platform, channelId, guildId, isDirect, userId } = session;
        return this.config.allowedChannels.some((c) => {
            return (
                c.platform === platform &&
                c.type === (isDirect ? "private" : "guild") &&
                (c.id === "*" || c.id === channelId || (guildId && c.id === guildId) || (c.type === "private" && c.id === userId))
            );
        });
    }

    public async recordSystemEvent(event: SystemEventData, expectedGeneration?: number): Promise<boolean> {
        if (event.channelType) this.l2_manager.observeChannel(event, event.channelType);
        const generation = expectedGeneration ?? this.l2_manager.getHistoryGeneration(event);
        return this.l2_manager.writeMemory(event, generation, () => this.l1_manager.recordSystemEvent(event));
    }

    /** 查询使用纯读取，不清除到期状态。 */
    public peekBotMuted(channelCid: string, selfId?: string): boolean {
        const now = Date.now();
        return this.muteKeys(channelCid, selfId).some((key) => (this.mutedChannels.get(key) || 0) > now || (this.allMutedChannels.get(key) || 0) > now);
    }

    public isBotMuted(channelCid: string, selfId?: string): boolean {
        const now = Date.now();
        for (const key of this.muteKeys(channelCid, selfId)) {
            for (const states of [this.mutedChannels, this.allMutedChannels]) {
                const expiresAt = states.get(key);
                if (expiresAt !== undefined && expiresAt <= now) states.delete(key);
            }
        }
        return this.peekBotMuted(channelCid, selfId);
    }

    private muteKeys(cid: string, selfId?: string): string[] {
        if (selfId !== undefined) return [JSON.stringify([cid, selfId]), cid];
        // 保留旧 API 的频道级查询；内部回复路径始终传入机器人身份。
        const prefix = JSON.stringify([cid]).slice(0, -1) + ",";
        return [cid, ...new Set([...this.mutedChannels.keys(), ...this.allMutedChannels.keys()].filter((key) => key.startsWith(prefix)))];
    }

    public updateMuteStatus(cid: string, expiresAt: number, selfId?: string, kind: "individual" | "all" = "individual"): Promise<void> {
        this.applyMuteStatus(cid, expiresAt, selfId, kind);
        return this.persistMuteStates([this.muteState(cid, expiresAt, selfId, kind)]);
    }

    private muteState(cid: string, expiresAt: number, selfId: string | undefined, kind: "individual" | "all"): BotMuteStateData {
        return {
            id: createHash("sha256")
                .update(JSON.stringify([cid, selfId ?? null, kind]))
                .digest("hex"),
            channelCid: cid,
            selfId: selfId ?? "",
            kind,
            expiresAt: Number.isFinite(expiresAt) && expiresAt > Date.now() ? expiresAt : 0,
            permanent: expiresAt === Infinity,
        };
    }

    private persistMuteStates(states: BotMuteStateData[]): Promise<void> {
        // 失败仍由当前调用方观察；后续更新可以恢复队列，不能永久被一次故障阻塞。
        const task = (this.muteWrites || Promise.resolve())
            .catch(() => {})
            .then(async () => {
                await this.ctx.database.upsert(TableName.BotMuteState, states, ["id"]);
            });
        this.muteWrites = task;
        void task.catch((error) => this.logger.error("持久化机器人禁言状态失败", error));
        return task;
    }

    private applyMuteStatus(cid: string, expiresAt: number, selfId?: string, kind: "individual" | "all" = "individual"): void {
        const key = selfId === undefined ? cid : JSON.stringify([cid, selfId]);
        const states = kind === "all" ? this.allMutedChannels : this.mutedChannels;
        if (expiresAt > Date.now()) {
            states.set(key, expiresAt);
            this.logger.debug(
                `[${cid}] Bot[${selfId ?? "*"}] | 已被禁言 | 解封时间: ${expiresAt === Infinity ? "永久" : new Date(expiresAt).toLocaleString()}`,
            );
            const separator = cid.indexOf(":");
            const platform = cid.slice(0, separator);
            const channelId = cid.slice(separator + 1);
            const ids = selfId === undefined ? this.ctx.bots.filter((bot) => bot.platform === platform).map((bot) => bot.selfId) : [selfId];
            for (const id of ids) this.ctx.emit("agent/bot-muted", { platform, selfId: id, channelId });
        } else {
            states.delete(key);
            this.logger.debug(`[${cid}] Bot[${selfId ?? "*"}] | ${kind === "all" ? "全体" : "单独"}禁言状态已解除`);
        }
    }

    private async initializeMuteStatus(): Promise<void> {
        this.logger.debug("正在初始化机器人禁言状态...");
        const states = await this.ctx.database.get(TableName.BotMuteState, {});
        const persisted = new Set(states.map((state) => state.id));
        for (const state of states) {
            this.applyMuteStatus(state.channelCid, state.permanent ? Infinity : state.expiresAt, state.selfId || undefined, state.kind);
        }
        // 旧事件仅用于迁移尚无当前状态的键；解除墓碑不能被残留历史覆盖。
        const migrated = new Map<string, BotMuteStateData>();
        const migrate = (cid: string, until: number, selfId: string, kind: "individual" | "all" = "individual") => {
            const state = this.muteState(cid, until, selfId, kind);
            if (!persisted.has(state.id)) migrated.set(state.id, state);
        };
        const events = await this.ctx.database.get(TableName.SystemEvents, {
            type: { $in: ["guild-member-ban", "guild-member-unban", "guild-all-member-ban", "guild-all-member-unban"] },
        });
        events.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
        for (const event of events) {
            const details = (event.payload as any)?.details;
            if (!details) continue;
            const cid = `${event.platform}:${event.channelId}`;
            const userId = details.user?.id === undefined ? undefined : String(details.user.id);
            const allMembers = event.type.startsWith("guild-all-member-") || (event.type === "guild-member-unban" && (userId === undefined || userId === "0"));
            if (allMembers) {
                // 旧全体记录没有接收账号，按该平台的在用机器人恢复；新记录保留账号。
                const bots = this.ctx.bots.filter(
                    (bot) => bot.platform === event.platform && (details.selfId === undefined || bot.selfId === String(details.selfId)),
                );
                const until = event.type.endsWith("-unban") ? 0 : Infinity;
                for (const bot of bots) migrate(cid, until, bot.selfId, "all");
            } else if (this.ctx.bots.some((bot) => bot.platform === event.platform && bot.selfId === userId)) {
                if (event.type === "guild-member-unban") migrate(cid, 0, userId!);
                else if (Number.isFinite(details.duration) && details.duration > 0) migrate(cid, event.timestamp.getTime() + details.duration, userId!);
            }
        }
        if (migrated.size) {
            for (const state of migrated.values()) {
                this.applyMuteStatus(state.channelCid, state.permanent ? Infinity : state.expiresAt, state.selfId || undefined, state.kind);
            }
            this.persistMuteStates([...migrated.values()]);
            await this.muteWrites;
        }
        this.logger.debug("机器人禁言状态初始化完成");
    }

    /** Minato SQLite does not detect primary-key-only changes. Adding then retiring
     * a migration column invokes its supported, copy-before-drop schema migration.
     * The durable marker prevents rebuilding history on subsequent starts. */
    private async migrateMessagePrimaryKey(): Promise<void> {
        const [marker] = await this.ctx.database.get(HISTORY_CHANNELS, MESSAGE_KEY_MIGRATION);
        if (marker?.messageKeyVersion === 2) return;
        const migrationField = "_messageKeyMigration";
        this.ctx.model.extend(TableName.Messages, { [migrationField]: "boolean" } as any);
        await this.ctx.database.prepared();
        this.ctx.model.migrate(TableName.Messages, { [migrationField]: "boolean" } as any, async () => {});
        await this.ctx.database.prepared();
        // Some drivers report migration failures through their logger rather than
        // rejecting prepared(). Verify the old uniqueness is gone before marking
        // completion; cleanup is limited to these randomly identified probe rows.
        const probeId = randomUUID();
        const platform = "__yesimbot_message_key_migration__";
        const probe = { id: probeId, platform, sender: { id: "" }, timestamp: new Date(), content: "" };
        try {
            await this.ctx.database.create(TableName.Messages, { ...probe, channelId: `${probeId}:a` });
            await this.ctx.database.create(TableName.Messages, { ...probe, channelId: `${probeId}:b` });
        } finally {
            await this.ctx.database.remove(TableName.Messages, { platform, id: probeId });
        }
        await this.ctx.database.upsert(HISTORY_CHANNELS, [{ ...MESSAGE_KEY_MIGRATION, channelType: "", messageKeyVersion: 2 }]);
    }

    private registerModels(): void {
        registerConversationStateModel(this.ctx);
        registerChannelModel(this.ctx);
        registerHistoryFloors(this.ctx);
        this.ctx.model.extend(
            TableName.BotMuteState,
            {
                id: "string(64)",
                channelCid: "string(511)",
                selfId: "string(255)",
                kind: "string(16)",
                expiresAt: "double",
                permanent: "boolean",
            },
            { primary: "id" },
        );
        this.ctx.model.extend(
            TableName.Members,
            {
                pid: "string(255)",
                platform: "string(255)",
                guildId: "string(255)",
                name: "string(255)",
                roles: "json",
                avatar: "string(255)",
                joinedAt: "timestamp",
                lastActive: "timestamp",
            },
            { autoInc: false, primary: ["pid", "platform", "guildId"] },
        );

        this.ctx.model.extend(
            TableName.Messages,
            {
                id: "string(255)",
                platform: "string(255)",
                channelId: "string(255)",
                channelType: "string(16)",
                sender: "json",
                timestamp: "timestamp",
                content: "text",
                quoteId: "string(255)",
            },
            { primary: ["platform", "channelId", "id"] },
        );

        this.ctx.model.extend(
            TableName.L2Chunks,
            {
                id: "string(64)",
                platform: "string(255)",
                channelId: "string(255)",
                content: "text",
                embedding: "array",
                participantIds: "json",
                startTimestamp: "timestamp",
                endTimestamp: "timestamp",
            },
            { primary: "id" },
        );

        this.ctx.model.extend(
            TableName.L3Diaries,
            {
                id: "string(255)",
                date: "string(32)",
                generatedAt: "timestamp",
                sourceMessageCount: "unsigned",
                platform: "string(255)",
                channelId: "string(255)",
                content: "text",
                keywords: "json",
                mentionedUserIds: "json",
            },
            { primary: "id" },
        );

        this.ctx.model.extend(
            TableName.SystemEvents,
            {
                id: "string(64)",
                platform: "string(255)",
                channelId: "string(255)",
                type: "string(255)",
                channelType: "string(16)",
                timestamp: "timestamp",
                eventScope: "string(16)",
                botKey: "string(255)",
                payload: "json",
                message: "text",
            },
            { primary: "id" },
        );
    }

    private scheduleClearTask() {
        const seconds = this.config.cleanupIntervalSec;
        if (this.config.allowGlobalRetention !== true || this.clearTimer || !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 2147483) return;

        this.clearTimer = this.ctx.setInterval(() => {
            this.clear();
        }, seconds * 1000);

        this.logger.info(`数据清理任务已启动，间隔 ${this.config.cleanupIntervalSec} 秒`);
    }

    private async clear() {
        if (this.config.allowGlobalRetention !== true) return;
        try {
            const days = this.config.dataRetentionDays;
            if (!Number.isSafeInteger(days) || days < 0) return;
            const coordination = historyCoordinator(this.ctx.database);
            const cleared = await withHistoryBarrier(coordination, { type: "all" }, async () => {
                const canPrune = () => {
                    const conflict = [...coordination.retentionPolicies.values()].some((policy) => policy() !== days);
                    if (conflict && !this.retentionConflictLogged)
                        this.logger.warn("共用历史数据库的实例保留天数不一致，已暂停自动清理。请统一配置，或使用独立数据库。");
                    this.retentionConflictLogged = conflict;
                    return !conflict;
                };
                if (!canPrune()) return false;
                const expiresAt = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
                // Recheck before each deletion. A second instance may register
                // its policy while a previous database operation is in flight.
                await fenceRetention(this.ctx.database, expiresAt.getTime());
                if (!canPrune()) return false;
                await this.ctx.database.remove(TableName.Messages, { timestamp: { $lt: expiresAt } });
                this.l2_manager.pruneExpiredBuffers(expiresAt.getTime());
                if (!canPrune()) return false;
                await pruneConversationStates(this.ctx.database, expiresAt);
                if (!canPrune()) return false;
                await this.ctx.database.remove(TableName.SystemEvents, { timestamp: { $lt: expiresAt } });
                if (!canPrune()) return false;
                await this.ctx.database.remove(TableName.L2Chunks, { endTimestamp: { $lt: expiresAt } });
                if (!canPrune()) return false;
                await this.l1_manager.pruneOldData();
                return true;
            });
            if (cleared) this.logger.info("历史数据清理完成");
        } catch (error) {
            this.logger.error("历史数据清理失败", error);
        }
    }
}
