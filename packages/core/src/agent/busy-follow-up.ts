import type { Context } from "koishi";

import type { AgentStimulus } from "../world";
import type { AgentBehaviorConfig, BusyFollowUpConfig } from "./config";

type Policy = Required<Pick<BusyFollowUpConfig, "delayMs" | "resetOn" | "priority">> & Pick<BusyFollowUpConfig, "capacity" | "maxWaitSeconds">;

export function followUpPolicy(config: AgentBehaviorConfig): Policy | undefined {
    const { newMessageStrategy, busyFollowUp: overrides } = config;
    if (newMessageStrategy !== "immediate" && newMessageStrategy !== "deferred") return;
    const deferred = newMessageStrategy === "deferred";
    return {
        // 旧配置中 0 仍回退到 10 秒；显式覆盖 delayMs: 0 则不额外等待。
        delayMs: overrides?.delayMs ?? (deferred ? config.deferredProcessingTime || 10000 : config.debounceMs),
        resetOn: overrides?.resetOn ?? (deferred ? "any" : "eligible"),
        priority: overrides?.priority ?? (deferred ? "background" : "user"),
        capacity: overrides?.capacity ?? (deferred ? (config.deferredQueueCapacity ?? 64) : undefined),
        maxWaitSeconds: overrides?.maxWaitSeconds ?? (deferred ? (config.deferredMaxWaitSeconds ?? 180) : undefined),
    };
}

/** 一个会话只保留一个触发。窗口从当前任务结束起算，过期从选中触发起算。 */
export class BusyFollowUp {
    schedulingStack?: string;
    expiresAt?: number;
    private expiry?: ReturnType<typeof setTimeout>;
    private cancelWindow?: () => void;
    private elapsed = false;

    constructor(
        readonly policy: Policy,
        public stimulus: AgentStimulus<any>,
    ) {}

    get waiting(): boolean {
        return !!this.cancelWindow || this.elapsed;
    }

    get ready(): boolean {
        return this.elapsed;
    }

    select(stimulus: AgentStimulus<any>, stack: string | undefined, onExpire: () => void, notAfter = Infinity): void {
        this.stimulus = stimulus;
        this.schedulingStack = stack;
        clearTimeout(this.expiry);
        const seconds = this.policy.maxWaitSeconds;
        if (seconds === undefined) return;
        const now = Date.now();
        this.expiresAt = Math.min(now + seconds * 1000, notAfter);
        const expiry = setTimeout(
            () => {
                if (this.expiry === expiry) onExpire();
            },
            Math.max(0, this.expiresAt - now),
        );
        this.expiry = expiry;
    }

    start(ctx: Context, onReady: () => void): void {
        this.pause();
        const complete = () => {
            if (this.cancelWindow !== cancel) return;
            this.pause();
            this.elapsed = true;
            onReady();
        };
        let cancel: () => void;
        if (this.policy.priority === "user") {
            // 保留 Koishi 的普通防抖生命周期，包括同步触发的实现。
            const task = ctx.debounce((_key: string) => complete(), this.policy.delayMs);
            cancel = () => task.dispose();
            this.cancelWindow = cancel;
            task(this.stimulus.channelCid);
        } else {
            const timer = setTimeout(complete, this.policy.delayMs);
            cancel = () => clearTimeout(timer);
            this.cancelWindow = cancel;
        }
    }

    pause(): void {
        const cancel = this.cancelWindow;
        this.cancelWindow = undefined;
        this.elapsed = false;
        cancel?.();
    }

    dispose(): void {
        this.pause();
        clearTimeout(this.expiry);
        this.expiry = undefined;
    }
}
