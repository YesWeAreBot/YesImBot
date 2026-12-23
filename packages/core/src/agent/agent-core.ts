import { Context, Logger, Session, Random } from "koishi";

import { AssetService } from "../asset";
import { Config } from "../config";
import { awaitReplyTurn, guardReplySession, withReplyTurn } from "../contracts/reply-turn";
import { ToolService } from "../extension";
import type { LoggerService } from "../logger";
import { withConversationLog } from "../logger/conversation";
import { recordConversationReport, withConversationReport } from "../logger/conversation-report";
import { MemoryService } from "../memory";
import { ChatModelSwitcher, ModelService, TaskType } from "../model";
import { loadTemplate, PromptService } from "../prompt";
import { getInstanceDirectory } from "../shared";
import { AppError, handleError } from "../shared/errors";
import { ErrorDefinitions } from "../shared/errors/definitions";
import { YesImBotService } from "../shared/service";
import { conversationChannelId, conversationCid } from "../shared/utils/conversation-scope";
import { AgentStimulus, WorldStateService } from "../world";
import { sessionChannelType } from "../world/channel-metadata";
import { registerHistoryResetParticipant, type HistoryResetScope } from "../world/history-reset";
import { refreshEnabled, type BusySignal } from "./busy-backlog";
import { ChannelRuntimeStore } from "./channel-runtime-store";
import { PromptContextBuilder } from "./context-builder";
import { matchContinuation, sameContinuation, type ContinuationMatch } from "./continuation";
import { registerDecisionCommands } from "./decision-commands";
import { DecisionJournal } from "./decision-journal";
import { DecisionRecord, DecisionRecords, formatDecision, describeDecisionStage } from "./decision-record";
import { HeartbeatProcessor, type ReplyTurnOutcome } from "./heartbeat-processor";
import { isBotMention } from "./mention";
import { registerReplyCommands } from "./reply-commands";
import { ReplyControl, ReplyCategory, ReplyTarget, messageCategories, replyKey } from "./reply-control";
import { StimulusScheduler } from "./scheduler";
import { TopicManager, TopicSnapshot } from "./topics";
import { SystemOneEvaluator } from "./typesafe";
import { WillingnessManager } from "./willing";

type TracedStimulus = AgentStimulus<any> & {
    decisionId?: string;
    historyGeneration?: number;
    topic?: TopicSnapshot;
    scoringTopic?: TopicSnapshot;
    continuation?: ContinuationMatch;
    continuationRequired?: boolean;
};

declare module "koishi" {
    interface Tables {
        "yesimbot.reply_rules": import("./reply-control").ReplyRule;
    }
    interface Events {
        "after-send": (session: Session) => void;
    }
}

export class AgentCore extends YesImBotService<Config> {
    // 依赖的服务
    private readonly logger: Logger;
    private readonly logging: LoggerService;
    private readonly worldState: WorldStateService;
    private readonly modelService: ModelService;
    private readonly promptService: PromptService;
    private readonly toolService: ToolService;

    // 核心组件
    private willing: WillingnessManager;
    private scheduler: StimulusScheduler;
    private contextBuilder: PromptContextBuilder;
    private processor: HeartbeatProcessor;
    private topics?: TopicManager;
    private readonly runtime = new ChannelRuntimeStore();
    private topicScores = this.runtime.topicScores;

    private activeTurns = this.runtime.activeTurns;
    private readonly activeTurnSettlements = this.runtime.activeTurnSettlements;
    private replyControl: ReplyControl;
    private modelSwitcher: ChatModelSwitcher;
    private readonly pendingAssessments = this.runtime.pendingAssessments;
    private stopped = false;
    private stimulusReady = false;
    private readonly bufferedStimuli = this.runtime.bufferedStimuli;
    private readonly historyTargets = this.runtime.historyTargets;
    private readonly resettingHistory = this.runtime.resettingHistory;
    private continuationReads = this.runtime.continuationReads;
    private continuationEpochs = this.runtime.continuationEpochs;
    private decisionJournal?: DecisionJournal;
    private readonly decisions = new DecisionRecords(1000, Date.now, (record) => {
        this.initializeDecisionJournal();
        void this.decisionJournal?.append(record);
    });

    private initializeDecisionJournal(): void {
        if (this.decisionJournal || this.stopped || !this.config.decisionRecording?.enabled) return;
        this.decisionJournal = new DecisionJournal(
            getInstanceDirectory(this.ctx, this.config.decisionRecording.directory || "data/yesimbot/decisions", (message) => this.logger.warn(message)),
            this.config.decisionRecording,
            (message) => this.logger.warn(message),
        );
    }
    private readonly activeDecisionIds = this.runtime.activeDecisionIds;

    private recordDecision(stimulus: AgentStimulus<any>, update: Partial<DecisionRecord>): void {
        if (stimulus.type === "scheduled_task" && update.stage && ["completed", "blocked", "cancelled", "failed", "skipped"].includes(update.stage)) {
            stimulus.receipt?.finish(
                update.stage === "completed" && update.success ? "completed" : (update.reason ?? (update.stage === "completed" ? "no_reply" : update.stage)),
            );
        }
        const decisionId = (stimulus as TracedStimulus).decisionId;
        this.decisions?.update(decisionId, update);
        if (stimulus.reportTrace) withConversationReport(stimulus.reportTrace, () => recordConversationReport("decision", { decisionId, ...update }));
    }

    public queryDecision(session: Session): string {
        const target = this.replyTarget(session);
        const key = replyKey(target);
        const diagnostic = formatDecision(this.decisions.latest(target), {
            score: this.willing.getCurrentWillingness(
                this.topics?.getTopics(key).find((topic) => topic.id === this.topics?.getFocus(key)?.id)?.scoreKey ?? key,
            ),
            busy: this.scheduler.isBusy(key),
            assessing: this.pendingAssessments.has(key),
            muted: this.worldState.peekBotMuted(conversationCid(session), session.selfId),
            participation: this.willing.getParticipation(key),
            suppression: this.replyControl.peek(target),
        });
        const topics = this.topics?.getTopics(key) ?? [];
        return topics.length
            ? diagnostic +
                  "\n话题意愿：" +
                  topics
                      .map(
                          (topic) =>
                              `${JSON.stringify(topic.label)} ${this.willing.getCurrentWillingness(topic.scoreKey).toFixed(2)}（占比 ${(topic.share * 100).toFixed(0)}%）`,
                      )
                      .join("；")
            : diagnostic;
    }

    public async queryDecisionRecords(session: Session, filter: { limit: number; from?: number; to?: number; traceId?: string }): Promise<string> {
        this.initializeDecisionJournal();
        if (!this.decisionJournal) return "尚未启用本地决策记录，请先开启配置中的“决策记录与回放”。";
        const records = await this.decisionJournal.list({ ...filter, key: replyKey(this.replyTarget(session)) });
        const lines = records.map(
            (record) =>
                `${new Date(record.time).toISOString()} ${record.id}${record.messageId ? `；来源消息 ${record.messageId}` : ""}\n${describeDecisionStage(record.stage)}${record.probability === undefined ? "" : `；概率 ${(record.probability * 100).toFixed(1)}%`}${record.roll === undefined ? "" : `；随机数 ${record.roll}`}`,
        );
        const diagnostics = this.decisionJournal.diagnostics;
        if (diagnostics.droppedRecords) lines.push(`本次运行已裁剪或丢弃 ${diagnostics.droppedRecords} 条快照，历史可能不完整。`);
        return lines.length ? lines.join("\n") : "所选时间范围没有该会话的记录。";
    }

    private cancelAssessment(channelCid: string, settle = true, reason = "reply_suppressed"): void {
        const pending = this.pendingAssessments.get(channelCid);
        if (!pending) return;
        this.pendingAssessments.delete(channelCid);
        pending.controller.abort();
        this.recordDecision(pending.stimulus, { assessment: { mode: this.config.systemOne?.mode ?? "off", multiplier: null, status: "cancelled" } });
        if (settle && this.replyControl.valid(this.replyTarget(pending.stimulus.session), pending.token)) {
            withConversationReport(pending.stimulus.reportTrace, () =>
                withConversationLog(pending.stimulus.session, (pending.stimulus as TracedStimulus).decisionId, () => {
                    this.logger.debug(`辅助评估已取消 · ${reason === "new_message" ? "同会话收到新消息，继续判定旧消息" : "仅结算意愿"}`);
                    this.processStimulus(pending.stimulus, 1, reason === "new_message");
                }),
            );
        } else this.recordDecision(pending.stimulus, { stage: "cancelled", reason });
    }

    private receiveStimulus(stimulus: TracedStimulus): void {
        const currentGeneration = this.stimulusGeneration(stimulus);
        if (
            this.stopped ||
            this.historyResetting(stimulus.session) ||
            (stimulus.historyGeneration !== undefined && currentGeneration !== undefined && stimulus.historyGeneration !== currentGeneration)
        ) {
            this.releaseDiscardedCompletion(stimulus);
            return;
        }
        const { session, type } = stimulus;
        const channelCid = replyKey(this.replyTarget(session));
        if (this.historyTargets.has(channelCid)) this.historyTargets.delete(channelCid);
        else if (this.historyTargets.size >= 1024) this.historyTargets.delete(this.historyTargets.keys().next().value!);
        this.historyTargets.set(channelCid, {
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: sessionChannelType(session),
        });
        stimulus = {
            ...stimulus,
            historyGeneration: stimulus.historyGeneration ?? currentGeneration,
            channelCid,
            decisionId: this.decisions?.begin(this.replyTarget(session), type, session.messageId),
        };
        stimulus.reportTrace = this.logging?.startConversationReport?.(session, stimulus.decisionId);
        withConversationReport(stimulus.reportTrace, () =>
            withConversationLog(session, stimulus.decisionId, () => {
                if (stimulus.reportTrace)
                    recordConversationReport("stimulus", {
                        type,
                        content: session.content,
                        userId: session.userId,
                        messageId: session.messageId,
                        quoteId: session.quote?.id,
                        channelId: session.channelId,
                        guildId: session.guildId,
                        selfId: session.selfId,
                        platform: session.platform,
                        isDirect: session.isDirect,
                    });
                this.assessStimulus(stimulus, channelCid);
            }),
        );
    }

    private assessStimulus(stimulus: TracedStimulus, channelCid: string): void {
        const { session, type } = stimulus;
        if (!this.allowedCategories(stimulus).length) {
            this.releaseDiscardedCompletion(stimulus);
            const rule = this.replyControl.peek(this.replyTarget(session));
            const expiry = rule?.expiresAt ? new Date(rule.expiresAt).toISOString() : "无到期时间";
            this.logger.debug(`跳过意愿判定 · 管理员暂停回复 · 抑制类别 ${rule?.blocked.join(", ") || "未知"} · ${expiry}`);
            this.recordDecision(stimulus, { stage: "blocked", reason: "reply_suppressed", allowed: [] });
            return;
        }
        if (this.worldState.isBotMuted(conversationCid(session), session.selfId)) {
            this.releaseDiscardedCompletion(stimulus);
            this.logger.debug("跳过意愿判定 · 机器人被禁言");
            this.recordDecision(stimulus, { stage: "blocked", reason: "muted" });
            return;
        }
        if (type === "user_message") {
            this.topics?.noteMessage(session, channelCid);
            this.scheduler.noteUserMessage(channelCid);
        }
        if (type !== "background_task_completion" && type !== "scheduled_task")
            this.cancelAssessment(channelCid, true, type === "user_message" ? "new_message" : "system_stimulus");
        const config = this.config.systemOne;
        const addressed = session?.isDirect || isBotMention(session);
        const useSystemOne = config && config.mode !== "off" && config.evaluationModel?.providerName && config.evaluationModel.modelId;
        const useTopics = this.config.topics?.enabled && this.config.topics.model?.providerName && this.config.topics.model.modelId;
        if (type !== "user_message" || addressed || this.scheduler.isBusy(channelCid) || (!useSystemOne && !useTopics)) {
            if (type === "user_message" && (useSystemOne || useTopics) && addressed)
                this.logger.debug(`跳过辅助模型评估 · ${session.isDirect ? "私聊" : "明确 @ 机器人"}`);
            this.recordDecision(stimulus, { assessment: { mode: config?.mode ?? "off", multiplier: null, status: "bypassed" } });
            const cachedTopic = type === "user_message" && !addressed && useTopics ? this.topics?.getCurrent(channelCid) : undefined;
            this.processStimulus(cachedTopic ? { ...stimulus, topic: cachedTopic } : stimulus);
            return;
        }
        const target = this.replyTarget(session);
        const pending = { controller: new AbortController(), stimulus, token: this.replyControl.token(target) };
        this.pendingAssessments.set(channelCid, pending);
        let answers: { addressed: number; interested: number; others: number } | undefined;
        this.recordDecision(stimulus, { stage: "assessing", assessment: { mode: config?.mode ?? "off", multiplier: null, status: "pending" } });
        const semantic = useSystemOne
            ? new SystemOneEvaluator(this.ctx, this.config, this.modelService).evaluate(session, pending.controller.signal, (value) => {
                  answers = value;
              })
            : Promise.resolve(null);
        const topic = useTopics ? this.topics!.assess(session, channelCid, pending.controller.signal, false) : Promise.resolve(undefined);
        void Promise.all([semantic, topic]).then(
            ([multiplier, snapshot]) => {
                if (
                    this.stopped ||
                    !this.stimulusCurrent(stimulus) ||
                    this.pendingAssessments.get(channelCid) !== pending ||
                    !this.replyControl.valid(target, pending.token)
                )
                    return;
                this.pendingAssessments.delete(channelCid);
                this.recordDecision(stimulus, {
                    assessment: { mode: config?.mode ?? "off", multiplier, answers, status: multiplier === null ? "unavailable" : "completed" },
                });
                const details: string[] = [];
                if (useSystemOne) {
                    const factor = multiplier?.toFixed(3) ?? "结果不可用";
                    details.push(`System One ${factor}${config?.mode === "adjust" ? "（参与计分）" : "（仅观察）"}`);
                }
                if (useTopics) details.push(snapshot ? `话题倍率 ${snapshot.multiplier.toFixed(3)}` : "话题评估无结果");
                this.logger.debug(`辅助评估结束 · ${details.join(" · ")}`);
                this.processStimulus({ ...stimulus, topic: snapshot }, config?.mode === "adjust" ? (multiplier ?? 1) : 1);
            },
            () => {
                if (
                    this.pendingAssessments.get(channelCid) !== pending ||
                    this.stopped ||
                    !this.stimulusCurrent(stimulus) ||
                    !this.replyControl.valid(target, pending.token)
                )
                    return;
                this.pendingAssessments.delete(channelCid);
                this.processStimulus(stimulus);
            },
        );
    }

    constructor(
        ctx: Context,
        config: Config,
        deps: {
            logging: LoggerService;
            world: WorldStateService;
            model: ModelService;
            prompt: PromptService;
            tool: ToolService;
            asset: AssetService;
            memory: MemoryService;
        },
    ) {
        super(ctx, config);
        this.logging = deps.logging;
        this.logger = deps.logging.getLogger("[智能体核心]");
        const evaluation = config.systemOne?.evaluationModel;
        const topicModel = config.topics?.model;
        if (config.systemOne && config.systemOne.mode !== "off" && (!evaluation?.providerName || !evaluation.modelId))
            this.logger.warn("System One 已启用，但未指定评估模型");
        if (config.topics?.enabled && (!topicModel?.providerName || !topicModel.modelId)) this.logger.warn("话题评估已启用，但未指定评估模型");
        this.worldState = deps.world;
        this.modelService = deps.model;
        this.promptService = deps.prompt;
        this.toolService = deps.tool;

        this.modelSwitcher = this.modelService.useChatGroup(TaskType.Chat)!;
        if (!this.modelSwitcher) {
            const notifier = ctx.notifier.create({
                type: "danger",
                content: `未给 '聊天 (Chat)' 任务类型配置任何模型组，请前往“模型服务”设置，并为 '聊天' 任务类型至少配置一个模型`,
            });
        }

        this.willing = new WillingnessManager(ctx, config, deps.logging);
        if (config.topics?.enabled)
            this.topics = new TopicManager(
                ctx,
                config.topics,
                { logging: deps.logging, model: deps.model },
                (session) => config.systemOne?.interests?.trim() || session.resolve(config.interest.keywords).join("、"),
                (key) => this.clearTopicScores(key),
            );

        this.contextBuilder = new PromptContextBuilder(ctx, config, {
            model: this.modelSwitcher,
            logging: deps.logging,
            asset: deps.asset,
            memory: deps.memory,
            tool: deps.tool,
            world: deps.world,
        });
        this.processor = new HeartbeatProcessor(ctx, config, {
            model: this.modelSwitcher,
            prompt: deps.prompt,
            tool: deps.tool,
            l1: this.worldState.l1_manager,
            contextBuilder: this.contextBuilder,
            logging: deps.logging,
            world: deps.world,
        });

        this.replyControl = new ReplyControl(
            {
                load: () => ctx.database.get("yesimbot.reply_rules", {}),
                save: async (rule) => {
                    await ctx.database.upsert("yesimbot.reply_rules", [rule]);
                },
                remove: async (id) => {
                    await ctx.database.remove("yesimbot.reply_rules", { id });
                },
            },
            (target, reason) => {
                const key = replyKey(target);
                this.cancelAssessment(key, false);
                this.activeTurns.get(key)?.abort(new Error("聊天任务已取消"));
                this.decisions.update(this.activeDecisionIds.get(key), { stage: "cancelled", reason, success: false });
                this.resetWillingness(key, reason);
                this.scheduler?.cancel(key);
            },
            async (target, reason, rule, actor) => {
                const names: Record<string, string> = { pause: "暂停", replace: "替换暂停规则", resume: "解除暂停", expired: "暂停到期自动解除" };
                withConversationLog(target, undefined, () =>
                    this.logger.info(`回复控制 · ${names[reason]}${rule ? ` · 抑制类别 ${rule.blocked.join(", ")}` : ""}`),
                );
                await this.worldState.recordSystemEvent({
                    id: `reply_control_${Random.id()}`,
                    platform: target.platform,
                    channelId: conversationChannelId(target)!,
                    type: "reply-control",
                    timestamp: new Date(),
                    payload: {
                        selfId: target.selfId,
                        reason,
                        rule,
                        actor: actor?.id || (reason === "expired" ? "framework-timer" : "unknown"),
                        origin: actor?.origin,
                        operation: `reply.${reason}`,
                        scope: "channel",
                        target,
                        status: "success",
                        time: new Date().toISOString(),
                    },
                    message: `系统提示：机器人 ${target.selfId} ${names[reason]}。${rule ? `抑制类别：${rule.blocked.join(", ")}；截止：${rule.expiresAt == null ? "永久" : new Date(rule.expiresAt).toISOString()}。` : ""}意愿归零，消息和事件继续记录，不补发旧回复。`,
                });
            },
            Date.now,
            (error) => this.logger.warn("回复规则到期清理失败", error),
        );

        this.scheduler = new StimulusScheduler(
            ctx,
            config,
            async (stimulus, confirmRead, refresh) => {
                const target = this.replyTarget(stimulus.session);
                const token = this.replyControl.token(target);
                const channelCid = replyKey(target);
                // 在首个异步等待前登记，禁言后立即解禁也不能恢复旧任务。
                const controller = new AbortController();
                let finishLocal!: () => void;
                const localSettlement = new Promise<void>((resolve) => {
                    finishLocal = resolve;
                });
                this.activeTurnSettlements.set(channelCid, localSettlement);
                this.activeTurns.set(channelCid, controller);
                this.activeDecisionIds.set(channelCid, (stimulus as TracedStimulus).decisionId!);
                let success = false;
                let completionValid: boolean | undefined;
                const cycle: { status?: ReplyTurnOutcome } = {};
                const valid = () =>
                    !controller.signal.aborted &&
                    this.stimulusCurrent(stimulus as TracedStimulus) &&
                    this.replyControl.valid(target, token) &&
                    !this.worldState.isBotMuted(conversationCid(stimulus.session), target.selfId) &&
                    (stimulus.type !== "background_task_completion" ||
                        this.toolService.background?.isCompletionCurrent(stimulus.session, stimulus.payload) === true);
                try {
                    await this.replyControl.flush();
                    if (stimulus.type === "scheduled_task" && stimulus.receipt && !(await stimulus.receipt.current())) {
                        this.recordDecision(stimulus, { stage: "cancelled", reason: "reminder_invalidated", success: false });
                        return;
                    }
                    const continuation = (stimulus as TracedStimulus).continuation;
                    if (continuation && (stimulus as TracedStimulus).continuationRequired) {
                        const current = await this.worldState.getConversationState(stimulus.session);
                        if (!valid() || !sameContinuation(continuation, matchContinuation(stimulus.session, this.config.continuation, current))) {
                            this.recordDecision(stimulus, { stage: "cancelled", reason: "continuation_expired", success: false });
                            return;
                        }
                    }
                    if (!valid() || !this.allowedCategories(stimulus).length) {
                        this.recordDecision(stimulus, { stage: "cancelled", reason: "invalid_generation", success: false });
                        return;
                    }
                    if (this.worldState.isBotMuted(conversationCid(stimulus.session), target.selfId)) {
                        this.recordDecision(stimulus, { stage: "blocked", reason: "muted", success: false });
                        return;
                    }
                    if (stimulus.type !== "background_task_completion" && stimulus.type !== "scheduled_task") {
                        this.cancelAssessment(channelCid);
                        this.willing.handlePreReply(channelCid);
                    }
                    success = await withReplyTurn(
                        valid,
                        async () => {
                            const session = guardReplySession(stimulus.session);
                            // Release local scheduling on cancellation even if a remote
                            // implementation ignores abort. Its late promise stays observed.
                            return awaitReplyTurn(() =>
                                this.processor.runCycle(
                                    { ...stimulus, session },
                                    (status) => {
                                        cycle.status = status;
                                    },
                                    confirmRead,
                                    refresh,
                                ),
                            );
                        },
                        controller.signal,
                        (destination) => {
                            if (this.worldState.isBotMuted(conversationCid(destination), destination.selfId)) return false;
                            if (replyKey(destination) === channelCid) return true;
                            const rule = this.replyControl.get(destination);
                            const categories: ReplyCategory[] = destination.isDirect || rule?.isDirect ? ["text", "direct"] : ["text"];
                            return this.replyControl.allowed(destination, categories).length > 0;
                        },
                    );
                    // Retiring a background completion in finally invalidates its token.
                    if (stimulus.type === "background_task_completion") completionValid = valid();
                } catch (error) {
                    this.recordDecision(stimulus, {
                        stage: controller.signal.aborted ? "cancelled" : "failed",
                        reason: controller.signal.aborted ? "reply_suppressed" : "exception",
                        success: false,
                    });
                    throw error;
                } finally {
                    this.releaseDiscardedCompletion(stimulus);
                    if (this.activeTurns.get(channelCid) === controller) this.activeTurns.delete(channelCid);
                    this.activeDecisionIds.delete(channelCid);
                    if (this.activeTurnSettlements.get(channelCid) === localSettlement) this.activeTurnSettlements.delete(channelCid);
                    finishLocal();
                }

                const replyTopic = (stimulus as TracedStimulus).scoringTopic ?? (stimulus as TracedStimulus).topic;
                if (
                    stimulus.type !== "background_task_completion" &&
                    stimulus.type !== "scheduled_task" &&
                    success &&
                    valid() &&
                    (!replyTopic || this.topicScores.get(channelCid)?.has(replyTopic.scoreKey))
                ) {
                    const scoreKey = replyTopic?.scoreKey ?? channelCid;
                    const willingnessBeforeReply = this.willing.getCurrentWillingness(scoreKey);
                    this.willing.handlePostReply(stimulus.session, scoreKey, 0, channelCid);
                    const willingnessAfterReply = this.willing.getCurrentWillingness(scoreKey);

                    /* prettier-ignore */
                    this.logger.debug(`已发送回复 · 意愿 ${willingnessBeforeReply.toFixed(2)} → ${willingnessAfterReply.toFixed(2)}`);
                }
                const completed = (completionValid ?? valid()) && cycle.status !== "cancelled";
                const failed = cycle.status === "failed" || cycle.status === "partial_delivery";
                let reason: string | undefined;
                if (!completed) reason = "invalid_generation";
                else if (failed) reason = success ? "partial_delivery" : "model_decision_failed";
                else if (cycle.status === "explicit_silence" || cycle.status === "empty_send") reason = cycle.status;
                else if (!success) reason = "no_reply";
                this.recordDecision(stimulus, {
                    stage: !completed ? "cancelled" : failed ? "failed" : "completed",
                    reason,
                    success: success && completed && !failed,
                    score: this.willing.getCurrentWillingness(
                        (stimulus as TracedStimulus).scoringTopic?.scoreKey ?? (stimulus as TracedStimulus).topic?.scoreKey ?? channelCid,
                    ),
                    participation: this.willing.getParticipation(channelCid),
                });
            },
            deps.logging,
            (stimulus, stage, reason) => {
                if (stage === "cancelled") this.releaseDiscardedCompletion(stimulus);
                this.recordDecision(stimulus, { stage, reason });
            },
        );

        this.ctx.on("agent/bot-muted", (target) => {
            withConversationLog(target, undefined, () => this.logger.info("机器人被禁言 · 取消当前回复与待处理任务"));
            const key = replyKey(target);
            this.cancelAssessment(key, false, "muted");
            this.activeTurns.get(key)?.abort(new Error("机器人已被禁言"));
            this.decisions.update(this.activeDecisionIds.get(key), { stage: "cancelled", reason: "muted", success: false });
            this.resetWillingness(key, "muted");
            this.scheduler.cancel(key, "muted");
        });

        // World starts receiving events before reply-rule loading finishes.
        // Subscribe before service startup, but defer all decisions until ready.
        const enqueue = (stimulus: AgentStimulus<any>, ownerId?: string) => {
            if (stimulus.type === "scheduled_task" && stimulus.receipt && (this.historyResetting(stimulus.session) || !this.stimulusReady)) {
                stimulus.receipt.finish("agent_unavailable");
                return;
            }
            const currentGeneration = this.stimulusGeneration(stimulus);
            if (stimulus.historyGeneration !== undefined && currentGeneration !== undefined && stimulus.historyGeneration !== currentGeneration) {
                this.releaseDiscardedCompletion(stimulus);
                return;
            }
            const resetting = this.historyResetting(stimulus.session);
            if (this.stimulusReady && !resetting) return this.receiveStimulus(stimulus);
            const entry = { stimulus, ownerId, generation: stimulus.historyGeneration ?? currentGeneration };
            // Only ordinary messages coalesce during reset. Completion payloads are identity tokens.
            const channel = replyKey(this.replyTarget(stimulus.session));
            const key =
                resetting && stimulus.type === "user_message"
                    ? channel
                    : stimulus.type === "background_task_completion" && stimulus.payload && typeof stimulus.payload === "object"
                      ? stimulus.payload
                      : entry;
            if (this.bufferedStimuli.has(key)) {
                if (typeof key !== "string") return;
                this.bufferedStimuli.delete(key);
            } else if (this.bufferedStimuli.size >= (this.config.pendingTriggerCapacity ?? 256)) {
                this.releaseDiscardedCompletion(stimulus);
                this.logger.warn(`触发暂存队列已满 · ${resetting ? "历史清理" : "启动"} · 会话 ${channel} · 跳过 ${stimulus.type}`);
                return;
            }
            this.bufferedStimuli.set(key, entry);
        };
        this.ctx.on("agent/stimulus", (stimulus, ownerId) => {
            if (this.stopped || !this.acceptsStimulus(stimulus, ownerId)) return;
            if (stimulus.type !== "background_task_completion") return enqueue(stimulus, ownerId);
            if (!this.toolService.background?.acceptCompletion(stimulus.session, stimulus.payload)) return;
            try {
                enqueue(stimulus, ownerId);
            } catch (error) {
                this.failCompletionDelivery(stimulus, error);
            }
        });
        registerHistoryResetParticipant(ctx, {
            prepare: (scope) => {
                const token = { ...scope };
                this.resettingHistory.add(token);
                const ready = this.resetHistory(scope);
                return {
                    ready,
                    release: () => {
                        this.resettingHistory.delete(token);
                        this.drainBufferedStimuli();
                    },
                };
            },
        });
        this.ctx.on("dispose", () => {
            this.stopped = true;
            this.discardBufferedStimuli();
        });
    }

    private matchesHistory(session: Session, scope: HistoryResetScope): boolean {
        if (!("type" in scope)) return session.platform === scope.platform && conversationChannelId(session) === scope.channelId;
        return scope.type === "all" || sessionChannelType(session) === scope.type;
    }

    private historyResetting(session: Session): boolean {
        return [...this.resettingHistory].some((scope) => this.matchesHistory(session, scope));
    }

    private stimulusCurrent(stimulus: TracedStimulus): boolean {
        return (
            !this.historyResetting(stimulus.session) &&
            (stimulus.historyGeneration === undefined || stimulus.historyGeneration === this.stimulusGeneration(stimulus))
        );
    }

    private parseTrackedChannelKey(key: string): { channelKey: string; platform: string; channelId: string } | undefined {
        try {
            const parsed = JSON.parse(key);
            if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((item) => typeof item === "string")) return undefined;
            if (parsed[1] === "topic") {
                const inner = JSON.parse(parsed[0]);
                if (Array.isArray(inner) && inner.length === 3 && inner.every((item) => typeof item === "string")) {
                    return { channelKey: parsed[0], platform: inner[0], channelId: inner[2] };
                }
                return undefined;
            }
            return { channelKey: key, platform: parsed[0], channelId: parsed[2] };
        } catch {
            return undefined;
        }
    }

    private matchesKeyScope(key: string, scope: HistoryResetScope): boolean {
        if ("type" in scope && scope.type === "all") return true;
        const target = this.historyTargets.get(key);
        if (target) {
            return !("type" in scope) ? target.platform === scope.platform && target.channelId === scope.channelId : target.channelType === scope.type;
        }
        const pendingSession = this.pendingAssessments.get(key)?.stimulus.session;
        if (pendingSession) return this.matchesHistory(pendingSession, scope);
        const parsed = this.parseTrackedChannelKey(key);
        if (!parsed) return false;
        if (!("type" in scope)) {
            return parsed.platform === scope.platform && parsed.channelId === scope.channelId;
        }
        const knownType =
            this.worldState?.l2_manager?.getChannelType?.({ platform: parsed.platform, channelId: parsed.channelId }) ??
            (parsed.channelId.startsWith("private:") ? "private" : "guild");
        return knownType === scope.type;
    }

    private discardBufferedStimuli(scope?: HistoryResetScope): void {
        for (const [key, { stimulus }] of this.bufferedStimuli) {
            if (scope && !this.matchesHistory(stimulus.session, scope)) continue;
            this.bufferedStimuli.delete(key);
            this.releaseDiscardedCompletion(stimulus);
        }
    }

    private resetHistory(scope: HistoryResetScope): Promise<void> {
        const settling: Array<Promise<void>> = [];
        const all = "type" in scope && scope.type === "all";
        this.logging?.clearConversationReports?.((platform, channelId, isDirect) =>
            "type" in scope ? all || scope.type === (isDirect ? "private" : "guild") : platform === scope.platform && channelId === scope.channelId,
        );
        const willingKeys = this.willing?.getTrackedKeys?.() ?? [];
        const topicKeys = this.topics?.getTrackedKeys?.() ?? [];
        const keys = new Set([
            ...this.historyTargets.keys(),
            ...this.pendingAssessments.keys(),
            ...this.activeTurns.keys(),
            ...this.topicScores.keys(),
            ...this.continuationEpochs.keys(),
            ...topicKeys,
            ...willingKeys,
        ]);
        this.discardBufferedStimuli(scope);
        this.scheduler.cancelMatching((stimulus) => this.matchesHistory(stimulus.session, scope), "history_cleared");
        const matchedChannelKeys = new Set<string>();
        for (const key of keys) {
            if (!all && !this.matchesKeyScope(key, scope)) continue;
            const parsed = this.parseTrackedChannelKey(key);
            if (parsed && parsed.channelKey !== key) {
                this.willing.reset(key);
                matchedChannelKeys.add(parsed.channelKey);
            } else {
                matchedChannelKeys.add(key);
            }
        }
        for (const key of matchedChannelKeys) {
            this.cancelAssessment(key, false, "history_cleared");
            const settlement = this.activeTurnSettlements.get(key);
            if (settlement) settling.push(settlement);
            this.activeTurns.get(key)?.abort(new Error("历史已清除"));
            this.decisions.update(this.activeDecisionIds.get(key), { stage: "cancelled", reason: "history_cleared", success: false });
            this.resetWillingness(key, "history_cleared");
            this.continuationReads.delete(key);
            this.historyTargets.delete(key);
        }
        if (all) {
            this.willing.resetAll();
            this.topics?.resetAll();
            this.continuationReads.clear();
            this.continuationEpochs.clear();
        }
        return Promise.allSettled(settling).then(() => {});
    }

    private drainBufferedStimuli(): void {
        if (!this.stimulusReady) return;
        for (const [key, { stimulus, generation, ownerId }] of this.bufferedStimuli) {
            if (this.historyResetting(stimulus.session)) continue;
            this.bufferedStimuli.delete(key);
            try {
                if (!this.stopped && generation === this.stimulusGeneration(stimulus) && this.acceptsStimulus(stimulus, ownerId))
                    this.receiveStimulus(stimulus);
                else this.releaseDiscardedCompletion(stimulus);
            } catch (error) {
                if (stimulus.type !== "background_task_completion") throw error;
                this.failCompletionDelivery(stimulus, error);
            }
        }
    }

    private acceptsStimulus(stimulus: AgentStimulus<any>, ownerId?: string): boolean {
        return (
            (ownerId === undefined || ownerId === this.worldState.stimulusOwnerId) &&
            this.ctx.filter(stimulus.session) &&
            this.worldState.isChannelAllowed(stimulus.session)
        );
    }

    private stimulusGeneration(stimulus: AgentStimulus<any>): number | undefined {
        return this.worldState.l2_manager?.getHistoryGeneration({
            platform: stimulus.session.platform,
            channelId: conversationChannelId(stimulus.session)!,
        });
    }

    public async start(): Promise<void> {
        // Constructor-time scope resolution runs before Loader assigns the entry key.
        this.initializeDecisionJournal();
        this.ctx.model.extend(
            "yesimbot.reply_rules",
            {
                id: "string",
                platform: "string",
                selfId: "string",
                channelId: "string",
                guildId: "string",
                isDirect: "boolean",
                blocked: "json",
                expiresAt: { type: "double", nullable: true, initial: null },
            },
            { primary: "id" },
        );
        await this.replyControl.initialize();
        if (this.stopped) return;
        this.ctx.setInterval(() => this.replyControl.expire(), 1000);
        registerReplyCommands(this.ctx, this.replyControl, (this.config.replySuppression?.defaultDurationSeconds ?? 60) * 1000);
        registerDecisionCommands(
            this.ctx,
            (session) => this.queryDecision(session),
            (session, filter) => this.queryDecisionRecords(session, filter),
        );
        this._registerPromptTemplates();

        this.willing.startDecayCycle();
        this.stimulusReady = true;
        this.drainBufferedStimuli();
    }

    private processStimulus(stimulus: TracedStimulus, assessmentMultiplier = 1, allowSchedule = true): void {
        if (!this.stimulusCurrent(stimulus)) return this.releaseDiscardedCompletion(stimulus);
        if (stimulus.type !== "user_message" || !this.config.continuation?.enabled) {
            this.processResolvedStimulus(stimulus, assessmentMultiplier, allowSchedule);
            return;
        }
        const session = stimulus.session;
        const target = this.replyTarget(session),
            key = replyKey(target);
        if (this.scheduler.isBusy(key)) {
            this.processResolvedStimulus(stimulus, assessmentMultiplier, allowSchedule);
            return;
        }
        const token = this.replyControl.token(target);
        const scope = {
            platform: session.platform,
            channelId: conversationChannelId(session)!,
            channelType: session.isDirect ? ("private" as const) : ("guild" as const),
        };
        const generation = this.worldState.l2_manager.getHistoryGeneration(scope);
        this.continuationEpochs ??= new Map();
        const epoch = this.continuationEpochs.get(key) ?? {};
        this.continuationEpochs.set(key, epoch);
        const binding = () => JSON.stringify([this.replyTarget(session), session.userId]);
        const original = binding();
        const valid = () =>
            !this.stopped &&
            this.continuationEpochs.get(key) === epoch &&
            binding() === original &&
            this.replyControl.valid(target, token) &&
            this.ctx.filter(session) !== false &&
            this.worldState.isChannelAllowed(session) &&
            this.worldState.l2_manager.getHistoryGeneration(scope) === generation &&
            !this.worldState.isBotMuted(conversationCid(session), session.selfId);
        this.continuationReads ??= new Map();
        const previous = this.continuationReads.get(key) ?? Promise.resolve();
        const task = previous
            .catch(() => {})
            .then(async () => {
                if (!valid()) {
                    this.recordDecision(stimulus, { stage: "cancelled", reason: "invalid_generation" });
                    return;
                }
                let working;
                try {
                    working = await this.worldState.getConversationState(session);
                } catch (error) {
                    if (valid()) this.logger.warn(`续接状态读取失败，沿用普通意愿：${String(error)}`);
                }
                if (!valid()) {
                    this.recordDecision(stimulus, { stage: "cancelled", reason: "invalid_generation" });
                    return;
                }
                const continuation = this.replyControl.get(target) ? undefined : matchContinuation(session, this.config.continuation, working);
                // Explicit source anchors take precedence over a cached, model-inferred topic.
                this.processResolvedStimulus(continuation ? { ...stimulus, topic: undefined, continuation } : stimulus, assessmentMultiplier, allowSchedule);
            })
            .catch((error) => {
                this.recordDecision(stimulus, { stage: "failed", reason: "exception" });
                this.logger.warn(`续接消息处理失败：${String(error)}`);
            })
            .finally(() => {
                if (this.continuationReads.get(key) === task) {
                    this.continuationReads.delete(key);
                    this.continuationEpochs.delete(key);
                }
            });
        this.continuationReads.set(key, task);
    }

    private processResolvedStimulus(stimulus: TracedStimulus, assessmentMultiplier = 1, allowSchedule = true): void {
        const { type, session } = stimulus;
        const allowed = this.allowedCategories(stimulus);
        if (!allowed.length) {
            this.releaseDiscardedCompletion(stimulus);
            this.recordDecision(stimulus, { stage: "blocked", reason: "reply_suppressed", allowed: [] });
            this.logger.debug("跳过意愿判定 · 管理员暂停回复");
            return;
        }
        const channelCid = replyKey(this.replyTarget(session));

        if (this.worldState.isBotMuted(conversationCid(session), session.selfId)) {
            this.releaseDiscardedCompletion(stimulus);
            this.recordDecision(stimulus, { stage: "blocked", reason: "muted" });
            this.logger.debug("跳过意愿判定 · 机器人被禁言");
            return;
        }

        let decision = false;
        let busySignal: BusySignal | undefined;

        if (type === "user_message") {
            try {
                const inputTopic = stimulus.topic;
                const retained = this.config.topics?.enabled ? (this.topics?.getTopics(channelCid) ?? []) : [];
                const focusId = retained.length ? this.topics?.getFocus(channelCid)?.id : undefined;
                const fallback = retained.find((item) => item.id === focusId) ?? retained[0];
                // Retain score ownership without injecting a stale inferred topic into source-anchored context.
                const topic = inputTopic ?? (fallback ? { ...fallback, multiplier: 1 } : undefined);
                const candidates = inputTopic ? retained : topic ? [topic] : [];
                if (topic) this.trackTopicScores(channelCid, retained);
                const willingnessBefore = this.willing.getCurrentWillingness(topic?.scoreKey ?? channelCid);
                const replyRule = this.replyControl.get(this.replyTarget(session));
                const categories = replyRule ? allowed : undefined;
                const continuationGain = stimulus.continuation?.mode === "willingness" ? (this.config.continuation?.willingnessGain ?? 0) : 0;
                const args = [session, channelCid, categories, assessmentMultiplier] as const;
                const topicInput = topic
                    ? {
                          currentScoreKey: topic.scoreKey,
                          multiplier: topic.multiplier,
                          candidates,
                          latestTopicPreference: this.config.topics?.latestTopicPreference,
                      }
                    : undefined;
                const result =
                    continuationGain > 0
                        ? this.willing.shouldReply(...args, topicInput, continuationGain)
                        : topicInput
                          ? this.willing.shouldReply(...args, topicInput)
                          : this.willing.shouldReply(...args);
                const scoreKey = result.scoreKey ?? channelCid;
                const willingnessAfter = this.willing.getCurrentWillingness(scoreKey);
                if (topic) {
                    const focus = candidates.find((candidate) => candidate.scoreKey === scoreKey);
                    if (focus) {
                        this.topics?.chooseFocus(channelCid, focus.id);
                        stimulus = { ...stimulus, scoringTopic: focus, ...(inputTopic ? { topic: focus } : {}) } as TracedStimulus;
                    }
                }
                const forcedMention = this.config.prioritizeMentions && !replyRule && isBotMention(session) && allowed.includes("at");
                const continued = stimulus.continuation?.mode === "trigger";
                decision = !!forcedMention || continued || result.decision;
                const followUp = this.config.busyFollowUp;
                if (
                    allowSchedule &&
                    this.config.newMessageStrategy !== "skip" &&
                    (refreshEnabled(followUp) || followUp?.minMessages != null || followUp?.minWeight != null) &&
                    this.scheduler.isBusy(channelCid)
                ) {
                    const weight = result.messageGain ?? result.calculation?.effectiveGain ?? 0;
                    const directed =
                        !replyRule &&
                        ((allowed.includes("at") && isBotMention(session)) ||
                            (allowed.includes("quote") && !!session.selfId && session.quote?.user?.id === session.selfId));
                    if (decision) busySignal = { weight, directed, refreshAllowed: !replyRule };
                    else if (!replyRule || !refreshEnabled(followUp)) this.scheduler.noteBusyMessage(channelCid, stimulus, weight);
                }
                stimulus = { ...stimulus, continuationRequired: continued && !forcedMention && !result.decision };
                this.recordDecision(stimulus, {
                    stage: "calculated",
                    allowed,
                    decision,
                    forcedReply: !!forcedMention,
                    continuation: stimulus.continuation,
                    probability: result.probability,
                    roll: result.roll,
                    calculation: result.calculation,
                    score: willingnessAfter,
                    scoreKey,
                    participation: this.willing.getParticipation?.(channelCid),
                    reason: forcedMention
                        ? "forced_reply_by_mention"
                        : continued
                          ? "conversation_continuation"
                          : result.probability === 0
                            ? "below_threshold"
                            : "probability_roll",
                });

                const scoreBefore = result.calculation?.before ?? willingnessBefore;
                const reason = forcedMention
                    ? "明确 @ 机器人"
                    : continued
                      ? "会话续接"
                      : decision
                        ? "抽中回复"
                        : result.probability === 0
                          ? "未达阈值"
                          : "未抽中";
                const action = decision && allowSchedule ? " · 提交调度" : !allowSchedule ? " · 仅结算" : "";
                this.logger.debug(
                    `意愿 ${scoreBefore.toFixed(2)} → ${willingnessAfter.toFixed(2)} · 回复概率 ${(result.probability * 100).toFixed(1)}% · ${reason}${action}`,
                );
            } catch (error) {
                this.recordDecision(stimulus, { stage: "failed", reason: "exception" });
                handleError(
                    this.logger,
                    new AppError(ErrorDefinitions.WILLINGNESS.CALCULATION_FAILED, {
                        cause: error as Error,
                        context: { channelCid },
                    }),
                    "计算回复意愿",
                );
                return;
            }
        } else if (type === "background_task_completion") {
            if (!this.toolService?.background?.consumeCompletion(session, stimulus.payload)) return;
            decision = true;
            this.recordDecision(stimulus, { stage: "calculated", decision, allowed, reason: "background_task_continuation" });
        } else {
            decision = true;
            this.recordDecision(stimulus, { stage: "calculated", decision, allowed });
        }

        if (!decision || !allowSchedule) {
            this.releaseDiscardedCompletion(stimulus);
            this.recordDecision(stimulus, !allowSchedule ? { stage: "skipped", reason: "not_scheduled" } : { stage: "skipped" });
            return;
        }

        this.recordDecision(stimulus, { stage: "scheduled" });
        if (busySignal) this.scheduler.schedule({ ...stimulus, channelCid }, busySignal);
        else this.scheduler.schedule({ ...stimulus, channelCid });
    }

    public async stop(): Promise<void> {
        this.stopped = true;
        this.discardBufferedStimuli();
        this.historyTargets.clear();
        for (const channelCid of this.pendingAssessments.keys()) this.cancelAssessment(channelCid, false);
        this.activeTurns.forEach((controller) => controller.abort(new Error("插件已停止")));
        this.activeTurns.clear();
        for (const id of this.activeDecisionIds.values()) this.decisions.update(id, { stage: "cancelled", reason: "stopped", success: false });
        this.activeDecisionIds.clear();
        this.topics?.dispose();
        this.continuationReads?.clear();
        this.continuationEpochs?.clear();
        this.scheduler.dispose();
        this.willing.stopDecayCycle();
        try {
            await this.replyControl.flush();
        } finally {
            await this.decisionJournal?.close();
        }
    }

    private clearTopicScores(channelKey: string): void {
        for (const key of this.topicScores.get(channelKey) ?? []) {
            this.logger.debug(
                `[${channelKey}] 清除话题意愿 | 计分键: ${key} | 原因: 话题重置或到期 | 清除前: ${this.willing.getCurrentWillingness(key).toFixed(2)}`,
            );
            this.willing.reset(key);
        }
        this.topicScores.delete(channelKey);
    }

    private resetWillingness(channelKey: string, reason = "reset"): void {
        this.logger.debug(
            `[${channelKey}] 清除意愿状态 | 原因: ${reason} | 普通意愿: ${this.willing.getCurrentWillingness(channelKey).toFixed(2)} | 话题数: ${this.topicScores.get(channelKey)?.size ?? 0}`,
        );
        this.continuationEpochs?.delete(channelKey);
        this.topics?.reset(channelKey);
        this.clearTopicScores(channelKey);
        this.willing.reset(channelKey);
    }

    private trackTopicScores(channelKey: string, snapshots: TopicSnapshot[]): void {
        const keys = new Set(snapshots.map((topic) => topic.scoreKey));
        for (const old of this.topicScores.get(channelKey) ?? [])
            if (!keys.has(old)) {
                this.logger.debug(
                    `[${channelKey}] 清除话题意愿 | 计分键: ${old} | 原因: 话题移出候选 | 清除前: ${this.willing.getCurrentWillingness(old).toFixed(2)}`,
                );
                this.willing.reset(old);
            }
        this.topicScores.set(channelKey, keys);
    }

    private replyTarget(session: Session): ReplyTarget {
        return { platform: session.platform, selfId: session.selfId, channelId: session.channelId!, guildId: session.guildId, isDirect: session.isDirect };
    }

    private failCompletionDelivery(stimulus: AgentStimulus<any>, error: unknown): void {
        this.releaseDiscardedCompletion(stimulus);
        this.logger.warn("后台续接接收失败，已释放本次结果", error);
    }

    private releaseDiscardedCompletion(stimulus: AgentStimulus<any>): void {
        if (stimulus.type === "background_task_completion") {
            this.toolService?.background?.releaseCompletion?.(stimulus.session, stimulus.payload);
        }
    }

    private allowedCategories(stimulus: AgentStimulus<any>): ReplyCategory[] {
        const categories: ReplyCategory[] =
            stimulus.type === "user_message"
                ? messageCategories(stimulus.session)
                : [stimulus.type === "scheduled_task" ? "scheduled" : stimulus.type === "background_task_completion" ? "background" : "system"];
        return this.replyControl.allowed(this.replyTarget(stimulus.session), categories);
    }

    private _registerPromptTemplates(): void {
        // 注册所有可重用的局部模板
        this.promptService.registerTemplate("agent.partial.world_state", loadTemplate("world_state"));
        this.promptService.registerTemplate("agent.partial.l1_history_item", loadTemplate("l1_history_item"));

        // 注册主模板
        this.promptService.registerTemplate("agent.system", this.config.systemTemplate);
        this.promptService.registerTemplate("agent.user", this.config.userTemplate);

        // 注册动态片段
        this.promptService.registerSnippet("agent.context.currentTime", () => new Date().toISOString());
    }
}
