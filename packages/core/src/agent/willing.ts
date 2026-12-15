import { Context, Eval, Logger, Session } from "koishi";

import { Config } from "../config";
import type { LoggerService } from "../logger";
import { conversationCid } from "../shared/utils/conversation-scope";
import { WillingnessConfig } from "./config";
import type { WillingnessCalculation } from "./decision-record";
import { extractSessionMentions } from "./mention";
import type { ReplyCategory } from "./reply-control";

export interface MessageContext {
    chatId: string;
    participationId?: string;
    content: string;
    //isImage: boolean;
    //isEmoji: boolean;
    isMentioned: boolean;
    isQuote: boolean;
    isDirect: boolean;
    allowedCategories?: ReplyCategory[];
    continuationGain?: number;
}

export interface TopicWillingnessInput {
    latestTopicPreference?: number;
    currentScoreKey: string;
    multiplier: number;
    candidates: Array<{ scoreKey: string; share: number }>;
}

type ResolveComputed<T> =
    // 如果是函数
    T extends (session: Session) => infer R
        ? ResolveComputed<R>
        : // 如果是 Eval.Expr
          T extends Eval.Expr<infer U, boolean>
          ? ResolveComputed<U>
          : // 如果是数组
            T extends Array<infer V>
            ? Array<ResolveComputed<V>>
            : // 如果是对象（排除 null）
              T extends object
              ? { [K in keyof T]: ResolveComputed<T[K]> }
              : // 基本类型
                T;

// 从 WillingnessConfig 中解析出所有 Computed 后的纯净类型
type ResolvedWillingnessConfig = ResolveComputed<WillingnessConfig>;

/**
 * 决策结果
 */
export interface ReplyDecision {
    decision: boolean;
    probability: number;
    reason: "probability_roll" | "refractory_period" | "forced_reply_by_mention" | "below_threshold";
}

export interface ParticipationSnapshot {
    active: boolean;
    lastReplyAt?: number;
    expiresAt?: number;
    participantId?: string;
}

export class WillingnessManager {
    private readonly ctx: Context;
    private readonly baseConfig: Config;
    private logger: Logger;

    // --- 状态存储 ---
    private willingnessScores: Map<string, number> = new Map();
    private lastMessageTimestamps: Map<string, number> = new Map(); // 记录每个对话的最后消息时间，用于计算热度
    private lastDecayTimestamps: Map<string, number> = new Map();
    private decayParams: Map<string, { decayHalfLifeSeconds: number; probabilityThreshold: number }> = new Map();
    private participation = new Map<string, Required<Omit<ParticipationSnapshot, "active">>>();
    private backgroundCredits = new Map<string, number>();
    private decayActive = false;

    constructor(ctx: Context, config: Config, logging: LoggerService) {
        this.ctx = ctx;
        this.baseConfig = config;
        this.logger = logging.getLogger("[意愿管理器]");

        ctx.on("dispose", () => {
            this.stopDecayCycle();
            this.backgroundCredits.clear();
        });
    }

    /**
     * 获取并缓存解析后的配置
     */
    private _getResolvedConfig(session: Session): ResolvedWillingnessConfig {
        const config = this.baseConfig;

        // 解析所有 Computed 字段
        const resolved: Omit<ResolvedWillingnessConfig, "system"> = {
            base: {
                text: session.resolve(config.base.text),
                //image: session.resolve(config.base.image),
                //emoji: session.resolve(config.base.emoji),
            },
            attribute: {
                atMention: session.resolve(config.attribute.atMention),
                isQuote: session.resolve(config.attribute.isQuote),
                isDirectMessage: session.resolve(config.attribute.isDirectMessage),
            },
            interest: {
                keywords: session.resolve(config.interest.keywords),
                keywordMultiplier: session.resolve(config.interest.keywordMultiplier),
                defaultMultiplier: session.resolve(config.interest.defaultMultiplier),
            },
            lifecycle: {
                maxWillingness: session.resolve(config.lifecycle.maxWillingness),
                decayHalfLifeSeconds: session.resolve(config.lifecycle.decayHalfLifeSeconds),
                probabilityThreshold: session.resolve(config.lifecycle.probabilityThreshold),
                probabilityAmplifier: session.resolve(config.lifecycle.probabilityAmplifier),
                replyCost: session.resolve(config.lifecycle.replyCost),
                //refractoryPeriodMs: session.resolve(config.lifecycle.refractoryPeriodMs),
            },
        };

        return resolved;
    }

    public startDecayCycle(): void {
        if (this.decayActive) return;
        this.decayActive = true;
        const now = Date.now();
        for (const chatId of this.willingnessScores.keys()) {
            this.lastDecayTimestamps.set(chatId, now);
        }
    }

    public stopDecayCycle(): void {
        if (!this.decayActive) return;
        const now = Date.now();
        for (const chatId of this.willingnessScores.keys()) {
            this._applyLazyDecay(chatId, now);
        }
        this.decayActive = false;
    }

    private _recordDecayParams(chatId: string, lifecycle: { decayHalfLifeSeconds: number; probabilityThreshold: number }, now: number): void {
        this.decayParams.set(chatId, {
            decayHalfLifeSeconds: lifecycle.decayHalfLifeSeconds,
            probabilityThreshold: lifecycle.probabilityThreshold,
        });
        if (!this.lastDecayTimestamps.has(chatId)) {
            this.lastDecayTimestamps.set(chatId, now);
        }
    }

    private _applyLazyDecay(chatId: string, now = Date.now()): void {
        if (!this.decayActive) return;
        const params = this.decayParams.get(chatId);
        if (!params) return;
        const lastDecay = this.lastDecayTimestamps.get(chatId) ?? now;
        const elapsedSec = Math.floor((now - lastDecay) / 1000);
        if (elapsedSec <= 0) return;

        let currentScore = this.willingnessScores.get(chatId) || 0;
        if (currentScore === 0) {
            this.lastDecayTimestamps.set(chatId, lastDecay + elapsedSec * 1000);
            return;
        }

        const { decayHalfLifeSeconds, probabilityThreshold } = params;
        const baseFactor = Math.pow(0.5, 1 / decayHalfLifeSeconds);
        const lastMsgTime = this.lastMessageTimestamps.get(chatId) || 0;
        let credit = this.backgroundCredits.get(chatId);

        // 限制最大步进循环数，超长静默直接按冷态幂次收敛
        const maxSteps = Math.min(elapsedSec, 3600);
        for (let step = 1; step <= maxSteps && currentScore > 0; step++) {
            const tickTime = lastDecay + step * 1000;
            let effectiveFactor = baseFactor;
            if (currentScore > probabilityThreshold) {
                effectiveFactor = 1.0 - (1.0 - baseFactor) * 0.5;
            }
            const silenceDurationMs = tickTime - lastMsgTime;
            if (silenceDurationMs < 15000) {
                effectiveFactor = 1.0 - (1.0 - effectiveFactor) * 0.3;
            } else if (silenceDurationMs < 60000) {
                effectiveFactor = 1.0 - (1.0 - effectiveFactor) * 0.7;
            }
            currentScore = currentScore * effectiveFactor;
            if (currentScore < 0.01) {
                currentScore = 0;
                credit = undefined;
                break;
            }
            if (credit !== undefined) {
                credit = Math.min(currentScore, credit * effectiveFactor);
            }
        }
        if (elapsedSec > maxSteps && currentScore > 0) {
            const extraFactor = Math.pow(baseFactor, elapsedSec - maxSteps);
            currentScore = currentScore * extraFactor;
            if (currentScore < 0.01) {
                currentScore = 0;
                credit = undefined;
            } else if (credit !== undefined) {
                credit = Math.min(currentScore, credit * extraFactor);
            }
        }

        this.willingnessScores.set(chatId, currentScore);
        if (credit === undefined) this.backgroundCredits.delete(chatId);
        else this.backgroundCredits.set(chatId, credit);
        this.lastDecayTimestamps.set(chatId, lastDecay + elapsedSec * 1000);
    }

    /**
     * 核心计算方法: 根据上下文计算意愿增益
     * 增益计算逻辑: "边际递减"
     * @param context 消息上下文
     * @returns 本次消息产生的意愿增益值
     */
    private calculateGain(session: Session, context: MessageContext) {
        const config = this._getResolvedConfig(session);
        const { base, attribute, interest } = config;

        // 1. 确定基础分
        const allowed = (category: ReplyCategory) => !context.allowedCategories || context.allowedCategories.includes(category);
        let score = allowed("text") ? base.text : 0;
        const gains = { text: score, at: 0, quote: 0, direct: 0 };

        // 2. 叠加属性加成
        if (context.isMentioned && allowed("at")) score += gains.at = attribute.atMention;
        if (context.isQuote && allowed("quote")) score += gains.quote = attribute.isQuote;
        if (context.isDirect && allowed("direct")) score += gains.direct = attribute.isDirectMessage;

        // 3. 应用兴趣度乘数
        const hasKeyword = interest.keywords.some((kw) => context.content.includes(kw));
        const multiplier = hasKeyword ? interest.keywordMultiplier : interest.defaultMultiplier;

        const participationMultiplier = this.getParticipationMultiplier(session, context);
        const rawGain = score * multiplier * participationMultiplier;

        // 4. 应用增益的边际递减效应
        const currentWillingness = this.willingnessScores.get(context.chatId) || 0;
        const maxWillingness = config.lifecycle.maxWillingness;
        // 当意愿值越高时，新的增益效果越差，防止无限累积
        const gainMultiplier = 1 - Math.pow(currentWillingness / maxWillingness, 2);

        const marginalMultiplier = Math.max(0, gainMultiplier);
        return { gain: rawGain * marginalMultiplier, gains, baseScore: score, interestMultiplier: multiplier, participationMultiplier, marginalMultiplier };
    }

    private getParticipationMultiplier(session: Session, context: MessageContext): number {
        const state = this.getParticipation(context.participationId || context.chatId);
        if (!state.active) return 1;

        const allowed = (category: ReplyCategory) => !context.allowedCategories || context.allowedCategories.includes(category);
        const selfId = session.selfId || session.bot?.selfId;
        const mentions = session.elements?.filter((element) => element.type === "at") ?? [];
        const mentionsSelf = !!session.stripped.atSelf || (!!selfId && mentions.some((element) => element.attrs.id === selfId));
        const quoteUserId = session.quote?.user?.id;
        const quotesSelf = !!selfId && quoteUserId === selfId;
        const invited = (mentionsSelf && allowed("at")) || (quotesSelf && allowed("quote"));
        const addressesOthers = mentions.some((element) => element.attrs.id && element.attrs.id !== selfId) || (!!quoteUserId && quoteUserId !== selfId);

        // 任意 @/引用可能属于允许的回复类别，但只有明确邀请自身才是参与信号。
        if (!invited && addressesOthers) return 1;
        const sameParticipant = !!state.participantId && state.participantId === session.userId;
        if (!invited && !(context.isDirect && allowed("direct")) && !(sameParticipant && allowed("text"))) return 1;

        const duration = state.expiresAt! - state.lastReplyAt!;
        const remainingRatio = Math.max(0, Math.min(1, (state.expiresAt! - Date.now()) / duration));
        const configuredInfluence = this.baseConfig.participation?.influence ?? 0.5;
        const influence = Number.isFinite(configuredInfluence) ? Math.max(0, Math.min(1, configuredInfluence)) : 0.5;
        return 1 + influence * remainingRatio;
    }

    /**
     * 公开接口：更新意愿值并返回回复概率
     * @param context 消息上下文
     * @returns 回复概率 (0-1)
     */
    public calculateReplyProbability(
        session: Session,
        context: MessageContext,
        assessmentMultiplier = 1,
        capture?: (calculation: Omit<WillingnessCalculation, "roll">) => void,
    ): number {
        const { chatId } = context;
        const config = this._getResolvedConfig(session);
        const { lifecycle } = config;

        const resolvedMaxWillingness = session.resolve(lifecycle.maxWillingness);
        const resolvedProbabilityThreshold = session.resolve(lifecycle.probabilityThreshold);
        const resolvedProbabilityAmplifier = session.resolve(lifecycle.probabilityAmplifier);

        this._applyLazyDecay(chatId);
        const details = this.calculateGain(session, context);
        let currentWillingness = this.willingnessScores.get(chatId) || 0;
        const before = currentWillingness;

        // --- 非线性增益 ---
        const gainMultiplier = getDynamicGainMultiplier(currentWillingness, resolvedMaxWillingness);
        const continuationGain = Number.isFinite(context.continuationGain) ? Math.max(0, context.continuationGain!) : 0;
        const effectiveGain = details.gain * gainMultiplier * assessmentMultiplier + continuationGain;

        currentWillingness += effectiveGain;
        // -------------------------

        currentWillingness = Math.min(currentWillingness, resolvedMaxWillingness);
        this.willingnessScores.set(chatId, currentWillingness);

        // 转换为概率
        const probability =
            currentWillingness <= resolvedProbabilityThreshold
                ? 0
                : Math.max(0, Math.min(1, (currentWillingness - resolvedProbabilityThreshold) * resolvedProbabilityAmplifier));
        capture?.({
            before,
            after: currentWillingness,
            gains: details.gains,
            baseScore: details.baseScore,
            interestMultiplier: details.interestMultiplier,
            marginalMultiplier: details.marginalMultiplier,
            dynamicMultiplier: gainMultiplier,
            assessmentMultiplier,
            participationMultiplier: details.participationMultiplier,
            effectiveGain,
            ...(continuationGain ? { continuationGain } : {}),
            maxWillingness: resolvedMaxWillingness,
            threshold: resolvedProbabilityThreshold,
            amplifier: resolvedProbabilityAmplifier,
            probability,
        });
        return probability;
    }

    /**
     * 回复前处理：扣除发言成本
     * @param chatId 聊天ID
     */
    public handlePreReply(chatId: string): void {
        // const { lifecycle } = this.config;
        // const currentWillingness = this.willingnessScores.get(chatId) || 0;
        // const newWillingness = Math.max(0, currentWillingness - lifecycle.replyCost);
        // this.willingnessScores.set(chatId, newWillingness);
    }

    /**
     * 在成功回复后执行。重置或降低意愿，进入"冷却期"。
     * @param chatId 聊天ID
     * @param replyContent 回复内容的长度，可以用来决定惩罚力度
     */
    public handlePostReply(session: Session, chatId: string, replyContentLength: number = 0, participationId: string = chatId): void {
        const config = this._getResolvedConfig(session);
        const { replyCost, maxWillingness } = config.lifecycle;

        const resolvedReplyCost = session.resolve(replyCost);

        // 策略1：直接大幅降低意愿值
        // 这种做法模拟了"我说完这个话题了"
        this._applyLazyDecay(chatId);
        let currentWillingness = this.willingnessScores.get(chatId) || 0;
        currentWillingness -= resolvedReplyCost; // 基础成本
        this.willingnessScores.set(chatId, Math.max(0, currentWillingness));

        if (this.baseConfig.participation?.enabled) {
            const durationSeconds = this.baseConfig.participation.durationSeconds ?? 60;
            if (Number.isFinite(durationSeconds) && durationSeconds >= 1 && durationSeconds <= 86400) {
                const now = Date.now();
                this.participation.set(participationId, {
                    lastReplyAt: now,
                    expiresAt: now + durationSeconds * 1000,
                    participantId: session.userId ?? "",
                });
            }
        }

        // 策略2：更狠一点，直接清零或设置为一个很低的基础值
        // 这种做法可以有效防止AI在一次回复后，因为意愿值依然很高而立即对下一条消息做出反应，从而避免"连麦"
        //this.willingnessScores.set(chatId, 0); // 直接清零，等待新刺激
        //this.logger.debug(`[${chatId}] 回复成功，意愿值已重置。`);

        // 策略3：动态成本（高级）
        // 回复得越长，消耗的"精力"越多
        // const dynamicCost = replyCost + (replyContentLength / 50); // 每50个字额外增加1点成本
        // let currentWillingness = this.willingnessScores.get(chatId) || 0;
        // this.willingnessScores.set(chatId, Math.max(0, currentWillingness - dynamicCost));
    }

    /**
     * 获取指定聊天的当前意愿值（用于调试和监控）。
     * @param chatId 聊天ID
     */
    public reset(chatId: string): void {
        this.willingnessScores.delete(chatId);
        this.lastMessageTimestamps.delete(chatId);
        this.lastDecayTimestamps.delete(chatId);
        this.decayParams.delete(chatId);
        this.participation.delete(chatId);
        this.backgroundCredits.delete(chatId);
    }

    public getTrackedKeys(): string[] {
        return [
            ...new Set([
                ...this.willingnessScores.keys(),
                ...this.lastMessageTimestamps.keys(),
                ...this.lastDecayTimestamps.keys(),
                ...this.decayParams.keys(),
                ...this.participation.keys(),
                ...this.backgroundCredits.keys(),
            ]),
        ];
    }

    public resetAll(): void {
        this.willingnessScores.clear();
        this.lastMessageTimestamps.clear();
        this.lastDecayTimestamps.clear();
        this.decayParams.clear();
        this.participation.clear();
        this.backgroundCredits.clear();
    }

    public getCurrentWillingness(chatId: string): number {
        this._applyLazyDecay(chatId);
        return this.willingnessScores.get(chatId) || 0;
    }

    /** 后台任务只增加配置的意愿值，不重新计入原消息属性或参与加成。 */
    public addBackgroundWillingness(session: Session, chatId: string, amount: number): { score: number; probability: number } {
        const lifecycle = this._getResolvedConfig(session).lifecycle;
        const { maxWillingness, probabilityThreshold, probabilityAmplifier } = lifecycle;
        this._recordDecayParams(chatId, lifecycle, Date.now());
        const gain = Number.isFinite(amount) && amount > 0 ? amount : 0;
        const before = this.getCurrentWillingness(chatId);
        const score = Math.max(0, Math.min(maxWillingness, before + gain));
        this.willingnessScores.set(chatId, score);
        const credit = Math.min(score, (this.backgroundCredits.get(chatId) ?? 0) + Math.max(0, score - before));
        if (credit > 0) this.backgroundCredits.set(chatId, credit);
        else this.backgroundCredits.delete(chatId);
        const probability = score <= probabilityThreshold ? 0 : Math.max(0, Math.min(1, (score - probabilityThreshold) * probabilityAmplifier));
        return { score, probability };
    }

    /** 返回参与状态的副本；到期查询不会清除或刷新状态。 */
    public getParticipation(chatId: string, now = Date.now()): ParticipationSnapshot {
        const state = this.participation.get(chatId);
        if (!state) return { active: false };
        return {
            ...state,
            active: !!this.baseConfig.participation?.enabled && now >= (state.lastReplyAt ?? 0) && now < (state.expiresAt ?? 0),
        };
    }

    /**
     * 核心决策方法：判断是否应该回复。
     * @param session 消息上下文
     * @returns 一个包含决策结果和概率的对象
     */
    public shouldReply(
        session: Session,
        chatId: string = conversationCid(session),
        allowedCategories?: ReplyCategory[],
        assessmentMultiplier = 1,
        topic?: TopicWillingnessInput,
        continuationGain = 0,
    ): { decision: boolean; probability: number; roll: number; calculation: WillingnessCalculation; scoreKey?: string } {
        const currentScoreKey = topic?.currentScoreKey ?? chatId;
        const credit = this.backgroundCredits.get(chatId) ?? 0;
        this.backgroundCredits.delete(chatId);
        if (credit > 0 && currentScoreKey !== chatId) {
            const source = this.getCurrentWillingness(chatId);
            const available = Math.min(credit, source);
            const { maxWillingness } = this._getResolvedConfig(session).lifecycle;
            this.willingnessScores.set(chatId, Math.max(0, source - available));
            this.willingnessScores.set(currentScoreKey, Math.min(maxWillingness, this.getCurrentWillingness(currentScoreKey) + available));
        }
        const now = Date.now();
        this._applyLazyDecay(currentScoreKey, now);
        this._recordDecayParams(currentScoreKey, this._getResolvedConfig(session).lifecycle, now);
        // Only the message's own topic receives activity, not a different topic
        // selected later from accumulated willingness.
        this.lastMessageTimestamps.set(currentScoreKey, now);

        const context: MessageContext = {
            chatId: currentScoreKey,
            participationId: topic ? chatId : undefined,
            continuationGain,
            allowedCategories,
            content: session.content ?? "",
            isMentioned: allowedCategories ? extractSessionMentions(session).hasAny : extractSessionMentions(session).mentionsSelf,
            isQuote: allowedCategories
                ? !!session.quote || !!session.elements?.some((e) => e.type === "quote")
                : !!session.quote && session.quote?.user?.id === session.bot.selfId,
            isDirect: session.isDirect,
        };

        let calculation: Omit<WillingnessCalculation, "roll"> | undefined;
        let probability = this.calculateReplyProbability(session, context, assessmentMultiplier * (topic?.multiplier ?? 1), (value) => {
            calculation = value;
        });
        let scoreKey = currentScoreKey;
        if (topic) {
            const configuredPreference = topic.latestTopicPreference ?? 70;
            const preference = (Number.isFinite(configuredPreference) ? Math.max(0, Math.min(100, configuredPreference)) : 70) / 100;
            let bestScore = -Infinity;
            for (const candidate of topic.candidates) {
                const isCurrent = candidate.scoreKey === currentScoreKey;
                if (!(candidate.share > 0) && !isCurrent) continue;
                // Prefer the latest identified topic without changing its reply probability.
                const attentionWeight = (1 - preference) * candidate.share + (isCurrent ? preference : 0);
                if (!(attentionWeight > 0)) continue;
                const weightedScore = this.getCurrentWillingness(candidate.scoreKey) * attentionWeight;
                if (weightedScore > bestScore || (weightedScore === bestScore && candidate.scoreKey === currentScoreKey)) {
                    bestScore = weightedScore;
                    scoreKey = candidate.scoreKey;
                }
            }
            if (scoreKey !== currentScoreKey) {
                this._recordDecayParams(scoreKey, this._getResolvedConfig(session).lifecycle, now);
                probability = this.calculateReplyProbability(session, { ...context, chatId: scoreKey, continuationGain: 0 }, 0, (value) => {
                    calculation = value;
                });
            }
        }

        const roll = Math.random();
        const decision = roll < probability;

        return { decision, probability, roll, calculation: { ...calculation, roll } as WillingnessCalculation, ...(topic ? { scoreKey } : {}) };
    }

    /**
     * 引导模型关注被跳过的话题（用于策略3）
     */
    public boostSkippedTopic(session: Session, chatId: string): void {
        const config = this._getResolvedConfig(session);
        const { maxWillingness } = config.lifecycle;
        const resolvedMaxWillingness = session.resolve(maxWillingness);

        // 提高意愿值，引导模型关注被跳过的话题
        const current = this.willingnessScores.get(chatId) || 0;
        const newValue = Math.min(
            current + resolvedMaxWillingness * 0.7, // 提升70%的意愿值
            resolvedMaxWillingness,
        );

        this.willingnessScores.set(chatId, newValue);
        this.logger.debug(`[${chatId}] 引导关注被跳过话题，意愿值: ${current.toFixed(2)} -> ${newValue.toFixed(2)}`);
    }
}

/**
 * S型曲线增益
 * @param current
 * @param max
 * @returns
 */
function getDynamicGainMultiplier(current: number, max: number): number {
    const ratio = current / max;

    // 定义S型曲线的几个关键点
    const activationPoint = 0.2; // A点：低于此值为启动区
    const saturationPoint = 0.8; // B点：高于此值为饱和区

    if (ratio < activationPoint) {
        // --- 启动区 ---
        // 线性增益或轻微负反馈
        return 1.0;
    } else if (ratio >= activationPoint && ratio < saturationPoint) {
        // --- 陡增区 (正反馈) ---
        // 可以设计一个放大函数，例如一个二次函数，在中间点达到峰值
        // 这是一个示例，你可以调整曲线形状
        const midpoint = (saturationPoint + activationPoint) / 2;
        const peakMultiplier = 2.0; // 峰值放大倍数
        // 简单的抛物线，开口向下
        const curve = -Math.pow((ratio - midpoint) * 2, 2) + peakMultiplier;
        return Math.max(1.0, curve); // 保证至少是1倍
    } else {
        // --- 饱和区 (负反馈) ---
        // 增益迅速下降
        // 使用你之前的负反馈模型，但更陡峭
        return 1 - (ratio - saturationPoint) / (1 - saturationPoint);
    }
}
