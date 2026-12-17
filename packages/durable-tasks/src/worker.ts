import { randomUUID } from "node:crypto";

import type { Session } from "koishi";

import { type DurableTask, TaskStore } from "./store";

export interface TaskDelivery {
    prepare(task: DurableTask): Promise<{ session: Session; ownerId: string } | { error: string }>;
    dispatch(session: Session, task: DurableTask, ownerId: string): Promise<{ outcome: Promise<string> }>;
}
/** 生产投递异步回传轮次结果，不阻塞其他频道的到期检查。 */
export class TaskWorker {
    private stopped = false;
    private pending?: Promise<void>;
    private readonly errors: unknown[] = [];
    constructor(
        private readonly store: TaskStore,
        private readonly delivery: TaskDelivery,
    ) {}
    public async start(): Promise<void> {
        await this.store.recover();
    }
    public stop(): void {
        this.stopped = true;
    }
    public tick(now = Date.now()): Promise<void> {
        if (this.stopped) return Promise.resolve();
        if (this.pending) return this.pending;
        const pending = this.run(now);
        this.pending = pending;
        void pending
            .finally(() => {
                if (this.pending === pending) this.pending = undefined;
            })
            .catch(() => {});
        return pending;
    }
    private async run(now: number): Promise<void> {
        if (this.errors.length) throw this.errors.shift();
        for (const task of await this.store.due(now)) {
            if (this.stopped) return;
            const attempt = randomUUID();
            if (!(await this.store.claim(task.id, attempt))) continue;
            task.attempt = attempt;
            if (this.stopped) return;
            try {
                const delivery = await this.delivery.prepare(task);
                if (this.stopped) return;
                if ("error" in delivery) {
                    await this.store.fail(task.id, delivery.error, attempt);
                    continue;
                }
                // 管理员可以在异步权限校验期间取消；迟到校验不能重新投递。
                const current = await this.store.get(task.id);
                if (current?.status !== "running" || current.attempt !== attempt) continue;
                if (this.stopped) return;
                const result = await this.delivery.dispatch(delivery.session, task, delivery.ownerId);
                void result.outcome
                    .then(async (outcome) => {
                        if (this.stopped) return;
                        if (outcome === "completed") await this.store.complete(task.id, attempt);
                        else if (["explicit_silence", "empty_send", "no_reply"].includes(outcome)) await this.store.silent(task.id, outcome, attempt);
                        else await this.store.fail(task.id, outcome, attempt);
                    })
                    .catch((error) => {
                        this.errors.push(error);
                    });
            } catch {
                // 可能已投递；失败状态不会自动重试外部副作用。
                await this.store.fail(task.id, "dispatch_failed_requires_retry", attempt);
            }
        }
    }
}
