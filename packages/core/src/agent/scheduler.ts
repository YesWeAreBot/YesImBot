import { Context, Logger } from "koishi";

import type { LoggerService } from "../logger";
import { withConversationLog } from "../logger/conversation";
import { withConversationReport } from "../logger/conversation-report";
import { AppError, ErrorDefinitions, handleError } from "../shared/errors";
import { AgentStimulus } from "../world";
import { AgentBehaviorConfig } from "./config";
import { isBotMention } from "./mention";

type TaskCallback = (stimulus: AgentStimulus<any>) => Promise<any>;
type WithDispose<T> = T & { dispose: () => void };

/**
 * @description 负责调度 Agent 刺激的处理。
 * 它管理并发、防抖以及在频道繁忙时根据策略处理新消息。
 */
export class StimulusScheduler {
    private readonly logger: Logger;
    private readonly runningTasks = new Set<string>();
    private readonly debouncedReplyTasks = new Map<string, WithDispose<(stimulus: AgentStimulus<any>) => void>>();
    private readonly skippedStimulus = new Map<string, AgentStimulus<any>>();
    private readonly deferredExpiry = new Map<string, NodeJS.Timeout>();
    private readonly deferredTimers = new Map<string, NodeJS.Timeout>();
    private readonly pendingStimuli = new Map<string, AgentStimulus<any>>();
    private readonly preferCompletion = new Set<string>();
    private readonly scheduledStimuli = new Map<string, Array<AgentStimulus<any>>>();
    private readonly completionStimuli = new Map<string, Array<AgentStimulus<any>>>();
    private readonly deferredReady = new Set<string>();
    private disposed = false;

    constructor(
        private readonly ctx: Context,
        private readonly config: AgentBehaviorConfig,
        private readonly taskCallback: TaskCallback,
        logging: LoggerService,
        private readonly observe?: (stimulus: AgentStimulus<any>, stage: string, reason?: string) => void,
    ) {
        this.logger = logging.getLogger("[刺激调度器]");
    }

    public isBusy(channelKey: string): boolean {
        return this.runningTasks.has(channelKey) || this.deferredTimers.has(channelKey);
    }

    public schedule(stimulus: AgentStimulus<any>): void {
        withConversationReport(stimulus.reportTrace, () =>
            withConversationLog(stimulus.session, (stimulus as { decisionId?: string }).decisionId, () => this.scheduleScoped(stimulus)),
        );
    }

    private scheduleScoped(stimulus: AgentStimulus<any>): void {
        if (this.disposed) {
            this.observe?.(stimulus, "cancelled", "disposed");
            return;
        }
        const { channelCid: channelKey, type } = stimulus;

        if (type === "scheduled_task") {
            stimulus.receipt?.accept();
            const queue = this.scheduledStimuli.get(channelKey) ?? [];
            if (queue.length >= (this.config.scheduledQueueCapacity ?? 64)) {
                stimulus.receipt?.finish("scheduled_queue_full");
                this.observe?.(stimulus, "cancelled", "scheduled_queue_full");
                this.logger.warn(`定时触发队列已满 · 会话 ${channelKey} · 等待 ${queue.length}`);
                return;
            }
            queue.push(stimulus);
            this.scheduledStimuli.set(channelKey, queue);
            this.observe?.(stimulus, "queued", "scheduled_task");
            this.drainCompletion(channelKey);
            return;
        }

        if (type === "background_task_completion") {
            this.retainCompletion(stimulus);
            this.drainCompletion(channelKey);
            return;
        }

        if (this.runningTasks.has(channelKey)) {
            if (type === "user_message") {
                this.handleBusyChannel(stimulus);
            } else {
                this.observe?.(stimulus, "skipped", "busy");
                this.logger.debug(`调度 · 回复正在执行 · 跳过事件 ${type}`);
            }
            return;
        }

        if (this.deferredTimers.has(channelKey)) {
            if (type === "user_message") {
                if (this.replaceSkipped(stimulus)) {
                    this.observe?.(stimulus, "deferred", "busy");
                    this.logger.debug("调度 · 等待安静期 · 已更新待处理消息");
                } else this.logger.debug("调度 · 等待安静期 · 保留已排队的 @ 消息");
                this.setupDeferredTimer(channelKey);
                return;
            }
            // 系统任务优先执行，积压消息在它结束后重新等待安静期。
            clearTimeout(this.deferredTimers.get(channelKey));
            this.deferredTimers.delete(channelKey);
        }

        if (type === "user_message") {
            const skipped = this.skippedStimulus.get(channelKey);
            if (skipped && skipped !== stimulus) this.observe?.(skipped, "cancelled", "debounce_replaced");
            this.removeWaiting(channelKey);
        }

        const schedulingStack = new Error("Scheduling context stack").stack;

        // 将堆栈传递给任务
        this.getDebouncedTask(channelKey, schedulingStack)(stimulus);
    }

    private getDebouncedTask(channelKey: string, schedulingStack?: string): WithDispose<(stimulus: AgentStimulus<any>) => void> {
        let debouncedTask = this.debouncedReplyTasks.get(channelKey);
        if (!debouncedTask) {
            debouncedTask = this.ctx.debounce(
                (stimulus: AgentStimulus<any>) => this.executeTask(channelKey, stimulus, schedulingStack),
                this.config.debounceMs,
            );
            this.debouncedReplyTasks.set(channelKey, debouncedTask);
        }
        // 跟踪防抖替代结果，不改变调度时序。
        const tracked = ((stimulus: AgentStimulus<any>) => {
            const old = this.pendingStimuli.get(channelKey);
            if (this.keepMention(old, stimulus)) {
                this.logger.debug("调度 · 合并消息期间保留先前的 @ 消息");
                return;
            }
            if (old && old !== stimulus) this.observe?.(old, "cancelled", "debounce_replaced");
            this.pendingStimuli.set(channelKey, stimulus);
            this.observe?.(stimulus, "debounced");
            this.logger.debug("调度 · 已进入消息合并窗口");
            debouncedTask(stimulus);
        }) as WithDispose<(stimulus: AgentStimulus<any>) => void>;
        tracked.dispose = () => debouncedTask.dispose();
        return tracked;
    }

    public cancelMatching(matches: (stimulus: AgentStimulus<any>) => boolean, reason: string): void {
        const queued = [
            ...this.pendingStimuli.values(),
            ...this.skippedStimulus.values(),
            ...[...this.completionStimuli.values()].flat(),
            ...[...this.scheduledStimuli.values()].flat(),
        ];
        for (const key of new Set(queued.filter(matches).map((stimulus) => stimulus.channelCid))) this.cancel(key, reason);
    }

    public cancel(channelKey: string, reason = "reply_suppressed"): void {
        const pending = this.pendingStimuli.get(channelKey);
        const skipped = this.skippedStimulus.get(channelKey);
        if (pending) this.observe?.(pending, "cancelled", reason);
        if (skipped) this.observe?.(skipped, "cancelled", reason);
        for (const scheduled of this.scheduledStimuli.get(channelKey) ?? []) {
            scheduled.receipt?.finish(reason);
            this.observe?.(scheduled, "cancelled", reason);
        }
        this.preferCompletion.delete(channelKey);
        this.scheduledStimuli.delete(channelKey);
        for (const completion of this.completionStimuli.get(channelKey) ?? []) this.observe?.(completion, "cancelled", reason);
        this.completionStimuli.delete(channelKey);
        this.deferredReady.delete(channelKey);
        this.pendingStimuli.delete(channelKey);
        this.debouncedReplyTasks.get(channelKey)?.dispose();
        this.debouncedReplyTasks.delete(channelKey);
        this.removeWaiting(channelKey);
        const timer = this.deferredTimers.get(channelKey);
        if (timer) clearTimeout(timer);
        this.deferredTimers.delete(channelKey);
    }

    private executeTask(channelKey: string, stimulus: AgentStimulus<any>, schedulingStack?: string): Promise<void> {
        return withConversationReport(stimulus.reportTrace, () =>
            withConversationLog(stimulus.session, (stimulus as { decisionId?: string }).decisionId, () => this.runTask(channelKey, stimulus, schedulingStack)),
        );
    }

    private async runTask(channelKey: string, stimulus: AgentStimulus<any>, schedulingStack?: string): Promise<void> {
        if (this.pendingStimuli.get(channelKey) === stimulus) this.pendingStimuli.delete(channelKey);
        if (this.disposed) return;
        if (this.runningTasks.has(channelKey)) {
            if (stimulus.type === "user_message") this.handleBusyChannel(stimulus);
            else if (stimulus.type === "background_task_completion") this.retainCompletion(stimulus);
            return;
        }
        this.runningTasks.add(channelKey);
        this.observe?.(stimulus, "running");
        this.logger.debug(`调度 · 开始执行 ${stimulus.type}`);
        try {
            await this.taskCallback(stimulus);
        } catch (error) {
            this.observe?.(stimulus, "failed", "exception");
            // 创建错误时附加调度堆栈
            const taskError = new AppError(ErrorDefinitions.TASK.EXECUTION_FAILED, {
                cause: error as Error,
                context: {
                    channelCid: channelKey,
                    stimulusType: stimulus.type,
                    schedulingStack: schedulingStack,
                },
            });
            handleError(this.logger, taskError, "执行调度任务");
        } finally {
            this.runningTasks.delete(channelKey);
            if (!this.disposed) {
                this.handleSkippedMessagesAfterReply(channelKey);
                this.drainCompletion(channelKey);
            }
        }
    }

    public dispose(): void {
        this.disposed = true;
        for (const stimulus of this.pendingStimuli.values()) this.observe?.(stimulus, "cancelled", "disposed");
        for (const stimulus of this.skippedStimulus.values()) this.observe?.(stimulus, "cancelled", "disposed");
        for (const queue of this.completionStimuli.values()) for (const stimulus of queue) this.observe?.(stimulus, "cancelled", "disposed");
        for (const queue of this.scheduledStimuli.values())
            for (const stimulus of queue) {
                stimulus.receipt?.finish("disposed");
                this.observe?.(stimulus, "cancelled", "disposed");
            }
        this.preferCompletion.clear();
        this.scheduledStimuli.clear();
        this.debouncedReplyTasks.forEach((task) => task.dispose());
        this.deferredTimers.forEach((timer) => clearTimeout(timer));
        this.debouncedReplyTasks.clear();
        this.deferredTimers.clear();
        this.skippedStimulus.clear();
        for (const timer of this.deferredExpiry.values()) clearTimeout(timer);
        this.deferredExpiry.clear();
        this.pendingStimuli.clear();
        this.completionStimuli.clear();
        this.deferredReady.clear();
    }

    private retainCompletion(stimulus: AgentStimulus<any>): void {
        const queue = this.completionStimuli.get(stimulus.channelCid) ?? [];
        // Keep the original session, completion token and task IDs together.
        if (queue.some((queued) => queued.payload === stimulus.payload)) return;
        if (queue.length >= (this.config.backgroundTools?.maxRetained ?? 128)) {
            this.observe?.(stimulus, "cancelled", "background_queue_full");
            this.logger.warn(`后台续接队列已满 · 会话 ${stimulus.channelCid} · 请求 ${stimulus.payload?.requestId}`);
            return;
        }
        queue.push(stimulus);
        this.completionStimuli.set(stimulus.channelCid, queue);
        this.observe?.(stimulus, "queued", "background_completion");
    }

    private drainCompletion(channelKey: string): void {
        if (this.disposed || this.runningTasks.has(channelKey) || this.pendingStimuli.has(channelKey)) return;
        const queue = this.scheduledStimuli.get(channelKey);
        const alternate = this.preferCompletion.delete(channelKey) && this.completionStimuli.has(channelKey);
        const scheduled = alternate ? undefined : queue?.shift();
        if (!queue?.length) this.scheduledStimuli.delete(channelKey);
        if (scheduled) {
            if (queue?.length || this.completionStimuli.has(channelKey)) this.preferCompletion.add(channelKey);
            void this.executeTask(channelKey, scheduled);
            return;
        }
        const completions = this.completionStimuli.get(channelKey);
        const completion = completions?.shift();
        if (!completion) return;
        if (!completions?.length) this.completionStimuli.delete(channelKey);
        void this.executeTask(channelKey, completion);
    }

    /** 所有用户消息都影响安静期，包括未触发回复的消息。 */
    public noteUserMessage(channelKey: string): void {
        if (!this.disposed && (this.deferredTimers.has(channelKey) || this.deferredReady.has(channelKey))) {
            this.setupDeferredTimer(channelKey);
        }
    }

    private handleBusyChannel(stimulus: AgentStimulus<any>) {
        const strategy = this.config.newMessageStrategy;
        if (strategy === "immediate" || strategy === "deferred") {
            if (!this.replaceSkipped(stimulus)) {
                return;
            }
            this.observe?.(stimulus, "queued", "busy");
            this.logger.debug(`调度 · 回复正在执行 · 已排队 · ${strategy === "immediate" ? "当前回复结束后处理" : "当前回复结束后等待安静期"}`);
            return;
        }
        this.observe?.(stimulus, "skipped", "busy");
        this.logger.debug("调度 · 回复正在执行 · 按策略跳过");
    }

    private keepMention(old: AgentStimulus<any> | undefined, incoming: AgentStimulus<any>): boolean {
        if (
            this.config.prioritizeMentions &&
            old?.type === "user_message" &&
            incoming.type === "user_message" &&
            isBotMention(old.session) &&
            !isBotMention(incoming.session)
        ) {
            this.observe?.(incoming, "skipped", "mention_priority");
            return true;
        }
        return false;
    }

    private removeWaiting(channelKey: string) {
        this.skippedStimulus.delete(channelKey);
        clearTimeout(this.deferredExpiry.get(channelKey));
        this.deferredExpiry.delete(channelKey);
    }
    private replaceSkipped(stimulus: AgentStimulus<any>): boolean {
        const old = this.skippedStimulus.get(stimulus.channelCid);
        if (this.keepMention(old, stimulus)) {
            this.logger.debug("调度 · 保留已排队的 @ 消息");
            return false;
        }
        if (this.config.newMessageStrategy === "deferred") {
            const key = stimulus.channelCid;
            const limit = this.config.deferredQueueCapacity ?? 64;
            if (!old && this.skippedStimulus.size >= limit) {
                this.observe?.(stimulus, "skipped", "deferred_queue_full");
                this.logger.debug(`调度 · 延迟队列已满 ${this.skippedStimulus.size}/${limit} · 跳过本次补回`);
                return false;
            }
            const seconds = this.config.deferredMaxWaitSeconds ?? 180;
            clearTimeout(this.deferredExpiry.get(key));
            this.deferredExpiry.set(
                key,
                setTimeout(() => {
                    if (this.skippedStimulus.get(key) !== stimulus) return;
                    this.removeWaiting(key);
                    clearTimeout(this.deferredTimers.get(key));
                    this.deferredTimers.delete(key);
                    this.deferredReady.delete(key);
                    this.observe?.(stimulus, "cancelled", "deferred_expired");
                    this.logger.debug(`调度 · 延迟等待超过 ${seconds} 秒 · 放弃本次补回`);
                }, seconds * 1000),
            );
        }
        if (old && old !== stimulus) this.observe?.(old, "cancelled", "debounce_replaced");
        this.skippedStimulus.set(stimulus.channelCid, stimulus);
        return true;
    }

    private handleSkippedMessagesAfterReply(channelKey: string) {
        if (this.deferredReady.delete(channelKey) && this.skippedStimulus.has(channelKey)) {
            const stimulus = this.skippedStimulus.get(channelKey)!;
            this.removeWaiting(channelKey);
            void this.executeTask(channelKey, stimulus);
            return;
        }
        if (this.config.newMessageStrategy === "immediate" && this.skippedStimulus.has(channelKey)) {
            const skippedStimulus = this.skippedStimulus.get(channelKey);
            this.removeWaiting(channelKey);

            // 清除策略3的定时器（如果有）
            if (this.deferredTimers.has(channelKey)) {
                clearTimeout(this.deferredTimers.get(channelKey));
                this.deferredTimers.delete(channelKey);
            }

            // 防抖期间仍可合并新消息，真正开始执行时才获取频道锁。
            withConversationReport(skippedStimulus!.reportTrace, () =>
                withConversationLog(skippedStimulus!.session, (skippedStimulus as { decisionId?: string }).decisionId, () =>
                    this.getDebouncedTask(channelKey)(skippedStimulus!),
                ),
            );
        } else if (this.config.newMessageStrategy === "deferred" && this.skippedStimulus.has(channelKey)) {
            // 任务完成后才启动定时器
            if (!this.deferredTimers.has(channelKey)) this.setupDeferredTimer(channelKey);
        }
    }

    /**
     * 设置延迟处理定时器（策略3）
     */
    private setupDeferredTimer(channelKey: string) {
        this.deferredReady.delete(channelKey);
        const waiting = this.skippedStimulus.get(channelKey);
        if (waiting) this.observe?.(waiting, "deferred", "busy");
        // 清除现有定时器
        if (this.deferredTimers.has(channelKey)) {
            clearTimeout(this.deferredTimers.get(channelKey));
            this.deferredTimers.delete(channelKey);
        }

        const timer = setTimeout(() => {
            this.deferredTimers.delete(channelKey);
            if (this.disposed) return;
            if (this.runningTasks.has(channelKey)) {
                this.deferredReady.add(channelKey);
                return;
            }
            if (this.skippedStimulus.has(channelKey)) {
                const stimulus = this.skippedStimulus.get(channelKey)!;
                this.removeWaiting(channelKey);

                // 安静期已完成消息合并，直接获取执行锁，避免再次防抖造成覆盖或并发。
                void this.executeTask(channelKey, stimulus);
            }
        }, this.config.deferredProcessingTime || 10000);

        this.deferredTimers.set(channelKey, timer);
    }
}
