import { Context, Logger } from "koishi";

import type { LoggerService } from "../logger";
import { withConversationLog } from "../logger/conversation";
import { withConversationReport } from "../logger/conversation-report";
import { AppError, ErrorDefinitions, handleError } from "../shared/errors";
import { AgentStimulus } from "../world";
import { refreshEnabled, BusyBacklog, type BusyCandidate, type BusySignal, type ConfirmRead, type RefreshProbe } from "./busy-backlog";
import { BusyFollowUp, followUpPolicy } from "./busy-follow-up";
import { AgentBehaviorConfig } from "./config";
import { isBotMention } from "./mention";

type TaskCallback = (stimulus: AgentStimulus<any>, confirmRead?: ConfirmRead, refresh?: RefreshProbe) => Promise<any>;
type WithDispose<T> = T & { dispose: () => void };

/**
 * @description 负责调度 Agent 刺激的处理。
 * 它管理并发、防抖以及在频道繁忙时根据策略处理新消息。
 */
export class StimulusScheduler {
    private readonly logger: Logger;
    private readonly runningTasks = new Set<string>();
    private readonly debouncedReplyTasks = new Map<string, WithDispose<(entry: { stimulus: AgentStimulus<any>; stack?: string }) => void>>();
    private readonly backlogs = new Map<string, BusyBacklog>();
    private readonly followUps = new Map<string, BusyFollowUp>();
    private readonly pendingStimuli = new Map<string, AgentStimulus<any>>();
    private readonly preferCompletion = new Set<string>();
    private readonly scheduledStimuli = new Map<string, Array<AgentStimulus<any>>>();
    private readonly completionStimuli = new Map<string, Array<AgentStimulus<any>>>();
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
        const slot = this.followUps.get(channelKey);
        return this.runningTasks.has(channelKey) || (slot?.policy.priority === "background" && slot.waiting);
    }

    public noteBusyMessage(key: string, stimulus: AgentStimulus<any>, weight: number): void {
        this.trackBusyMessage(key, stimulus, weight);
    }

    private trackBusyMessage(
        key: string,
        stimulus: AgentStimulus<any>,
        weight: number,
        candidate?: BusyCandidate,
        directed?: boolean,
        refreshAllowed?: boolean,
    ) {
        const backlog = this.backlogs.get(key);
        const state = backlog?.note(stimulus, weight, candidate, directed, refreshAllowed);
        if (state === "incomplete") {
            // Either ingress path can overflow. Keep the current slot and retire every alternate once.
            this.retireAlternates(key, "debounce_replaced");
            this.backlogs.delete(key);
        }
        return state;
    }

    public schedule(stimulus: AgentStimulus<any>, signal?: BusySignal): void {
        withConversationReport(stimulus.reportTrace, () =>
            withConversationLog(stimulus.session, (stimulus as { decisionId?: string }).decisionId, () => this.scheduleScoped(stimulus, signal)),
        );
    }

    private scheduleScoped(stimulus: AgentStimulus<any>, signal?: BusySignal): void {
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
                this.queueFollowUp(stimulus, signal);
            } else {
                this.observe?.(stimulus, "skipped", "busy");
                this.logger.debug(`调度 · 回复正在执行 · 跳过事件 ${type}`);
            }
            return;
        }

        const slot = this.followUps.get(channelKey);
        if (slot?.waiting && type === "user_message") {
            this.queueFollowUp(stimulus);
            return;
        }
        if (slot) {
            // 普通防抖允许系统事件替换用户触发；安静期则让系统事件先行，结束后恢复。
            if (slot.policy.priority === "user" || type === "user_message") {
                this.observe?.(slot.stimulus, "cancelled", "debounce_replaced");
                this.removeFollowUp(channelKey);
            } else {
                slot.pause();
            }
        }

        this.debounceTrigger(channelKey, stimulus);
    }

    private debounceTrigger(channelKey: string, stimulus: AgentStimulus<any>): void {
        const old = this.pendingStimuli.get(channelKey);
        if (this.keepMention(old, stimulus)) {
            this.logger.debug("调度 · 合并消息期间保留先前的 @ 消息");
            return;
        }
        if (old && old !== stimulus) this.observe?.(old, "cancelled", "debounce_replaced");
        let task = this.debouncedReplyTasks.get(channelKey);
        if (!task) {
            task = this.ctx.debounce(({ stimulus: current, stack }: { stimulus: AgentStimulus<any>; stack?: string }) => {
                if (this.debouncedReplyTasks.get(channelKey) !== task || this.pendingStimuli.get(channelKey) !== current) return;
                this.debouncedReplyTasks.delete(channelKey);
                task?.dispose();
                return this.executeTask(channelKey, current, stack);
            }, this.config.debounceMs);
            this.debouncedReplyTasks.set(channelKey, task);
        }
        this.pendingStimuli.set(channelKey, stimulus);
        this.observe?.(stimulus, "debounced");
        this.logger.debug("调度 · 已进入消息合并窗口");
        task({ stimulus, stack: new Error("Scheduling context stack").stack });
    }

    public cancelMatching(matches: (stimulus: AgentStimulus<any>) => boolean, reason: string): void {
        const queued = [
            ...Array.from(this.backlogs.values(), (backlog) => backlog.owner),
            ...this.pendingStimuli.values(),
            ...Array.from(this.followUps.values(), (slot) => slot.stimulus),
            ...[...this.completionStimuli.values()].flat(),
            ...[...this.scheduledStimuli.values()].flat(),
        ];
        for (const key of new Set(queued.filter(matches).map((stimulus) => stimulus.channelCid))) this.cancel(key, reason);
    }

    public cancel(channelKey: string, reason = "reply_suppressed"): void {
        this.retireAlternates(channelKey, reason);
        this.backlogs.delete(channelKey);
        const pending = this.pendingStimuli.get(channelKey);
        const skipped = this.followUps.get(channelKey)?.stimulus;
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
        this.pendingStimuli.delete(channelKey);
        this.debouncedReplyTasks.get(channelKey)?.dispose();
        this.debouncedReplyTasks.delete(channelKey);
        this.removeFollowUp(channelKey);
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
            if (stimulus.type === "user_message") this.queueFollowUp(stimulus);
            else if (stimulus.type === "background_task_completion") this.retainCompletion(stimulus);
            return;
        }
        this.runningTasks.add(channelKey);
        const backlog = BusyBacklog.begin(this.config, stimulus);
        if (backlog) this.backlogs.set(channelKey, backlog);
        this.observe?.(stimulus, "running");
        this.logger.debug(`调度 · 开始执行 ${stimulus.type}`);
        try {
            const refresh: RefreshProbe | undefined =
                backlog && refreshEnabled(this.config.busyFollowUp)
                    ? (seen, visible, after) => (this.backlogs.get(channelKey) === backlog ? backlog.refreshIds(seen, visible, after) : [])
                    : undefined;
            await this.taskCallback(stimulus, backlog?.confirmRead, refresh);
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
            if (backlog && this.backlogs.get(channelKey) === backlog) {
                this.backlogs.delete(channelKey);
                const slot = this.followUps.get(channelKey);
                if (slot) this.settleBacklog(channelKey, slot, backlog);
                backlog.reset();
            }
            if (!this.disposed) {
                this.resumeFollowUp(channelKey);
                this.drainCompletion(channelKey);
            }
        }
    }

    public dispose(): void {
        this.disposed = true;
        for (const key of this.backlogs.keys()) this.retireAlternates(key, "disposed");
        this.backlogs.clear();
        for (const stimulus of this.pendingStimuli.values()) this.observe?.(stimulus, "cancelled", "disposed");
        for (const slot of this.followUps.values()) {
            this.observe?.(slot.stimulus, "cancelled", "disposed");
            slot.dispose();
        }
        this.followUps.clear();
        for (const queue of this.completionStimuli.values()) for (const stimulus of queue) this.observe?.(stimulus, "cancelled", "disposed");
        for (const queue of this.scheduledStimuli.values())
            for (const stimulus of queue) {
                stimulus.receipt?.finish("disposed");
                this.observe?.(stimulus, "cancelled", "disposed");
            }
        this.preferCompletion.clear();
        this.scheduledStimuli.clear();
        this.debouncedReplyTasks.forEach((task) => task.dispose());
        this.debouncedReplyTasks.clear();
        this.pendingStimuli.clear();
        this.completionStimuli.clear();
    }

    private retainCompletion(stimulus: AgentStimulus<any>): void {
        const queue = this.completionStimuli.get(stimulus.channelCid) ?? [];
        // Keep the original session, completion token and task IDs together.
        if (queue.some((queued) => queued.payload === stimulus.payload)) return;
        if (queue.length >= (this.config.backgroundTools?.completionQueueCapacity ?? 128)) {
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
        if (this.followUps.get(channelKey)?.policy.priority === "user") return;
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

    private prefersMention(old: AgentStimulus<any> | undefined, incoming: AgentStimulus<any>): boolean {
        return (
            !!this.config.prioritizeMentions &&
            old?.type === "user_message" &&
            incoming.type === "user_message" &&
            isBotMention(old.session) &&
            !isBotMention(incoming.session)
        );
    }

    private keepMention(old: AgentStimulus<any> | undefined, incoming: AgentStimulus<any>): boolean {
        if (!this.prefersMention(old, incoming)) return false;
        this.observe?.(incoming, "skipped", "mention_priority");
        return true;
    }

    private retireAlternates(key: string, reason: string): void {
        const backlog = this.backlogs.get(key);
        if (!backlog) return;
        const active = this.followUps.get(key)?.stimulus;
        for (const { stimulus } of backlog.candidates()) {
            if (stimulus !== active) this.observe?.(stimulus, "cancelled", reason);
        }
        backlog.reset();
    }

    private settleBacklog(key: string, slot: BusyFollowUp, backlog: BusyBacklog): void {
        const now = Date.now();
        const lifetime = (slot.policy.maxWaitSeconds ?? Infinity) * 1000;
        const reason = backlog.cancellationReason(now, lifetime);
        if (!backlog.collecting) {
            if (reason) {
                this.removeFollowUp(key);
                this.observe?.(slot.stimulus, "cancelled", reason);
            }
            return;
        }
        const candidates = [...backlog.candidates()];
        let winner: BusyCandidate | undefined;
        for (const candidate of candidates) {
            if (reason || candidate.read || candidate.receivedAt + lifetime <= now) continue;
            if (!this.prefersMention(winner?.stimulus, candidate.stimulus)) winner = candidate;
        }
        for (const candidate of candidates) {
            if (candidate === winner) continue;
            const cause = candidate.read ? "busy_already_read" : candidate.receivedAt + lifetime <= now ? "deferred_expired" : (reason ?? "debounce_replaced");
            this.observe?.(candidate.stimulus, "cancelled", cause);
        }
        if (!winner) this.removeFollowUp(key);
        else if (winner.stimulus !== slot.stimulus) {
            // Retarget the whole stimulus (session, trace, source and stack) without renewing the deadline.
            this.selectCandidate(key, slot, winner, Math.min(slot.expiresAt ?? Infinity, winner.receivedAt + lifetime));
        }
    }

    private selectCandidate(key: string, slot: BusyFollowUp, candidate: BusyCandidate, notAfter?: number): void {
        const { stimulus, stack } = candidate;
        slot.select(
            stimulus,
            stack,
            () => {
                if (this.followUps.get(key) !== slot) return;
                this.retireAlternates(key, "deferred_expired");
                this.removeFollowUp(key);
                this.observe?.(stimulus, "cancelled", "deferred_expired");
                this.logger.debug(`调度 · 延迟等待超过 ${slot.policy.maxWaitSeconds} 秒 · 放弃本次补回`);
                this.drainCompletion(key);
            },
            notAfter,
        );
    }

    /** 通过会话限制但未触发回复的来信，只影响 any 窗口，不续期。 */
    public noteUserMessage(channelKey: string): void {
        const slot = this.followUps.get(channelKey);
        if (!this.disposed && slot?.waiting && slot.policy.resetOn === "any") this.startWindow(slot);
    }

    private queueFollowUp(stimulus: AgentStimulus<any>, signal?: BusySignal): void {
        const key = stimulus.channelCid;
        const existing = this.followUps.get(key);
        const policy = existing?.policy ?? followUpPolicy(this.config);
        if (!policy) {
            this.observe?.(stimulus, "skipped", "busy");
            this.logger.debug("调度 · 回复正在执行 · 按策略跳过");
            return;
        }
        if (!existing && policy.capacity !== undefined && this.followUps.size >= policy.capacity) {
            this.observe?.(stimulus, "skipped", "deferred_queue_full");
            this.logger.debug(`调度 · 延迟队列已满 ${this.followUps.size}/${policy.capacity} · 跳过本次补回`);
            return;
        }
        const old = existing?.stimulus;
        const backlog = this.backlogs.get(key);
        const candidate = { stimulus, stack: new Error("Scheduling context stack").stack, receivedAt: Date.now() };
        const state = this.trackBusyMessage(key, stimulus, signal?.weight ?? 0, candidate, signal?.directed, signal?.refreshAllowed);
        if (state === "duplicate") {
            if (old !== stimulus) this.observe?.(stimulus, "skipped", "debounce_replaced");
            return;
        }
        const tentative = !!backlog?.collecting && state === "tracked";
        if (this.prefersMention(old, stimulus)) {
            if (tentative) this.observe?.(stimulus, "queued", "mention_pending");
            else this.observe?.(stimulus, "skipped", "mention_priority");
            if (existing?.waiting && policy.resetOn === "any") this.startWindow(existing);
            return;
        }
        if (!tentative && old && old !== stimulus) this.observe?.(old, "cancelled", "debounce_replaced");
        const slot = existing ?? new BusyFollowUp(policy, stimulus);
        this.followUps.set(key, slot);
        this.selectCandidate(key, slot, candidate);
        if (this.runningTasks.has(key)) {
            this.observe?.(stimulus, "queued", "busy");
            this.logger.debug(`调度 · 回复正在执行 · 已排队 · ${policy.resetOn === "any" ? "当前回复结束后等待安静期" : "当前回复结束后处理"}`);
        }
        if (slot.waiting) {
            if (policy.resetOn !== "none") this.startWindow(slot);
            else this.observeWindow(slot);
        }
    }

    private observeWindow(slot: BusyFollowUp): void {
        if (slot.policy.priority === "user") this.observe?.(slot.stimulus, "debounced");
        else this.observe?.(slot.stimulus, "deferred", "busy");
    }

    private startWindow(slot: BusyFollowUp): void {
        const stimulus = slot.stimulus;
        withConversationReport(stimulus.reportTrace, () =>
            withConversationLog(stimulus.session, (stimulus as { decisionId?: string }).decisionId, () => {
                this.observeWindow(slot);
                slot.start(this.ctx, () => this.resumeFollowUp(stimulus.channelCid));
            }),
        );
    }

    private resumeFollowUp(key: string): void {
        const slot = this.followUps.get(key);
        if (this.disposed || !slot || this.runningTasks.has(key)) return;
        if (!slot.waiting) this.startWindow(slot);
        else if (slot.ready) {
            // 先释放名额，避免执行过程中到达的新消息被上一轮清理。
            this.removeFollowUp(key);
            void this.executeTask(key, slot.stimulus, slot.schedulingStack);
        }
    }

    private removeFollowUp(key: string): void {
        this.followUps.get(key)?.dispose();
        this.followUps.delete(key);
    }
}
