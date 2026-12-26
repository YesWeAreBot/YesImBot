import { createHash } from "node:crypto";

import { Context, Schema, h, type Session } from "koishi";
import * as shared from "koishi-plugin-yesimbot";

import { dispatchReminder, type ReminderEmit, type ReminderWorld } from "./dispatch";
import { currentTargetAllowed, prepareDelivery, type DeliveryRuntime } from "./policy";
import { registerModels, TaskAcceptedAfterInvalidation, TaskStore, taskOwner, type TaskTarget } from "./store";
import { TaskWorker } from "./worker";

export const name = "yesimbot-durable-tasks";
export const inject = ["database", "yesimbot"];
interface Route {
    name: string;
    platform: string;
    selfId: string;
    origin: string;
    originGuild?: string;
    watch: string;
    watchGuild?: string;
    allowReplies?: boolean;
}
const routeKey = (r: Route) =>
    createHash("sha256")
        .update(JSON.stringify([r.name, r.platform, r.selfId, r.origin, r.originGuild || "", r.watch, r.watchGuild || ""]))
        .digest("hex");
const replyKey = (r: Route) =>
    createHash("sha256")
        .update("reply:" + routeKey(r))
        .digest("hex");
function originMatches(r: Route, t: TaskTarget) {
    return !t.isDirect && t.platform === r.platform && t.selfId === r.selfId && t.channelId === r.origin && t.guildId === (r.originGuild || "");
}
export interface Config {
    routes?: Route[];
    enabled: boolean;
    pollIntervalSeconds: number;
}
export const Config: Schema<Config> = Schema.object({
    routes: Schema.array(
        Schema.object({
            name: Schema.string().required().description("触发规则名"),
            platform: Schema.string().required().description("平台"),
            selfId: Schema.string().required().description("机器人账号"),
            origin: Schema.string().required().description("预约与回复频道"),
            originGuild: Schema.string().description("预约群组 ID"),
            watch: Schema.string().required().description("监听频道"),
            allowReplies: Schema.boolean().default(false).description("允许引用机器人消息时唤醒原群（OneBot）"),
            watchGuild: Schema.string().description("监听群组 ID"),
        }),
    )
        .role("table")
        .default([])
        .description("跨群监听白名单（仅监听目标发言并回调原群，不转发原文）"),
    enabled: Schema.boolean().default(false).description("开启定时提醒"),
    pollIntervalSeconds: Schema.number().min(1).max(60).default(5).description("到期检查间隔（秒）"),
});
interface ToolRegistry {
    capabilities?: { trustedToolSession?: number };
    registerTool(tool: unknown, ownerContext?: Context): void | (() => void);
}
interface Services {
    yesimbot: {
        ready: Promise<void>;
        isReady?: boolean;
        tool: ToolRegistry;
        world: ReminderWorld & DeliveryRuntime["world"];
    };
}
const success = (result: unknown) => ({ status: "success" as const, result });
const failure = (error: unknown) => ({ status: "error" as const, error: { name: "ReminderError", message: String(error) } });
function target(session: Session): TaskTarget {
    return {
        platform: session.platform,
        selfId: session.selfId,
        channelId: session.channelId || "",
        requester: session.userId || "",
        guildId: session.guildId || "",
        isDirect: !!session.isDirect,
    };
}
function sameTarget(task: TaskTarget, session: Session): boolean {
    return (
        task.platform === session.platform &&
        task.selfId === session.selfId &&
        task.channelId === session.channelId &&
        task.isDirect === !!session.isDirect &&
        task.guildId === (session.guildId || "")
    );
}
export function apply(ctx: Context, config: Config) {
    if (!config.enabled) return;
    const services = ctx as unknown as Services;
    const tools = services.yesimbot.tool;
    const world = services.yesimbot.world;
    const logger = ctx.logger(name);
    const getScope = (shared as unknown as { getInstanceScope?: (ctx: Context, warn?: (message: string) => void, options?: { owner: Context }) => string })
        .getInstanceScope;
    if (!getScope || !world.stimulusOwnerId || !world.l2_manager?.getHistoryGeneration || tools.capabilities?.trustedToolSession !== 1) {
        throw new Error("持久提醒需要支持实例 scope、定向 stimulus、历史 generation 与可信工具会话的 YesImBot core");
    }
    registerModels(ctx);
    let store: TaskStore;
    let worker: TaskWorker | undefined;
    const ownerId = world.stimulusOwnerId;
    let active = true;
    let initialized = false;
    const fences = new Set<(t: TaskTarget) => boolean>();
    const writes = new Set<Promise<unknown>>();
    const tracked = async <T>(write: Promise<T>) => {
        writes.add(write);
        try {
            return await write;
        } finally {
            writes.delete(write);
        }
    };
    const allowed = (session: Session) =>
        active &&
        initialized &&
        ![...fences].some((matches) => matches(target(session))) &&
        ctx.filter(session) &&
        world.stimulusOwnerId === ownerId &&
        world.isChannelAllowed(session);
    const runtime: DeliveryRuntime = {
        bots: ctx.bots,
        filter: (session) => active && ctx.filter(session),
        world,
        // Fail closed if core has not prepared its durable reply-control table.
        rules: (task) =>
            (ctx.database as unknown as { get(table: string, query: object): Promise<Array<{ blocked: string[]; expiresAt: number | null }>> }).get(
                "yesimbot.reply_rules",
                { id: JSON.stringify([task.platform, task.selfId, shared.conversationChannelId(task)]) },
            ),
    };
    const routes = config.routes ?? [];
    const canReply = (r: Route) =>
        !!r.allowReplies &&
        r.platform === "onebot" &&
        r.origin !== r.watch &&
        r.origin === r.originGuild &&
        r.watch === r.watchGuild &&
        [r.origin, r.watch].every((id) =>
            world.isChannelAllowed({ platform: r.platform, selfId: r.selfId, channelId: id, guildId: id, isDirect: false } as Session),
        );
    const authorized = (task: import("./store").DurableTask) =>
        !task.watchKey ||
        routes.some((r) => originMatches(r, task) && (task.replyUser ? canReply(r) && replyKey(r) === task.watchKey : routeKey(r) === task.watchKey));
    if (routes.length)
        ctx.on("yesimbot/before-user-stimulus", async (session, observedAt) => {
            if (!allowed(session) || session.isDirect || !session.userId || session.userId === session.selfId || session.author?.isBot || !session.messageId)
                return;
            const ingressAt = typeof observedAt === "number" && Number.isFinite(observedAt) ? observedAt : Date.now();
            for (const r of routes) {
                if (
                    session.platform !== r.platform ||
                    session.selfId !== r.selfId ||
                    session.channelId !== r.watch ||
                    (session.guildId || "") !== (r.watchGuild || "")
                )
                    continue;
                if (!allowed(session)) return;
                await tracked(store.signal(routeKey(r), session.userId, ingressAt));
                if (allowed(session) && canReply(r) && session.quote?.user?.id === session.selfId && session.quote.id)
                    await tracked(store.signalReply(replyKey(r), session.userId, session.quote.id, ingressAt));
            }
        });
    const createWorker = () =>
        new TaskWorker(store, {
            prepare: async (task) => (authorized(task) ? prepareDelivery(runtime, task, ownerId) : { error: "watch_grant_revoked" }),
            dispatch: (session, task, id) =>
                dispatchReminder(
                    world,
                    ctx.emit.bind(ctx) as ReminderEmit,
                    async () => {
                        if (!allowed(session) || !currentTargetAllowed(runtime, session, id)) return false;
                        const rules = await runtime.rules(task);
                        // Read cancellation after every asynchronous policy lookup.
                        const current = await store.get(task.id);
                        if (current?.status !== "running" || current.attempt !== task.attempt || !authorized(task)) return false;
                        return (
                            active &&
                            currentTargetAllowed(runtime, session, id) &&
                            !rules.some(
                                (rule) =>
                                    (rule.expiresAt === null || rule.expiresAt > Date.now()) &&
                                    rule.blocked.some((category) => category === "all" || category === "scheduled"),
                            )
                        );
                    },
                    session,
                    task,
                    id,
                ),
        });
    const removers: Array<() => void> = [];
    ctx.on("dispose", () => {
        active = false;
        initialized = false;
        worker?.stop();
        for (const remove of removers) remove();
    });
    const register = (tool: { name: string } & Record<string, unknown>) => {
        const remove = tools.registerTool(tool, ctx);
        if (typeof remove !== "function") throw new Error("持久提醒需要支持按注册实例注销工具的 core");
        removers.push(remove);
    };
    register({
        name: "list_reminders",
        readOnly: true,
        description:
            "查询本人在当前会话最近 20 个提醒的状态、时间和编号，列出 wait_for 规则；replyRules 为支持等待指定成员引用机器人消息的目标群。不得猜测规则。",
        parameters: Schema.object({}),
        isSupported: (session: Session) => !!session && allowed(session),
        async execute({ session }: { session?: Session }) {
            try {
                if (!session?.userId || !allowed(session)) throw new Error("当前会话未启用持久提醒");
                const bound = target(session);
                const rows = await store.own(bound);
                if (!allowed(session) || !sameTarget(bound, session) || session.userId !== bound.requester) throw new Error("提醒查询失效");
                return success({
                    replyRules: routes.filter((r) => originMatches(r, bound) && canReply(r)).map((r) => ({ name: r.name, group_id: r.watch })),
                    rules: routes.filter((r) => originMatches(r, bound)).map((r) => r.name),
                    tasks: rows.map(({ id, status, deadline, error, content }) => ({ id, status, deadline, error, preview: content.slice(0, 100) })),
                });
            } catch (error) {
                return failure(error);
            }
        },
    });
    register({
        name: "schedule_reminder",
        description:
            "在当前会话创建持久提醒。deadline 为 Unix 毫秒时间，也可用 delay_seconds 指定相对秒数，二选一，最多 366 天，idempotency_key 用于同一次请求去重。content 是普通提醒正文，不能用于执行工具。到期重新检查权限并唤醒 Agent；成功创建或 completed 均不代表已发消息。不能指定其他机器人或频道。可选 wait_for 指定 list_reminders 返回的规则名，等待预约者本人在规则对应群的下一条消息，超时作废，结果仍返回当前群。若目标在 replyRules 中，可同时传 reply_user_id 和 reply_message_id（目标群机器人发送回执中的消息 ID），改为仅等该成员引用该消息，最长一天。只通知事件不转发原文。",
        parameters: Schema.object({
            wait_for: Schema.string(),
            reply_user_id: Schema.string(),
            reply_message_id: Schema.string(),
            deadline: Schema.number(),
            delay_seconds: Schema.number().min(1).max(31622400),
            content: Schema.string().required(),
            idempotency_key: Schema.string().required(),
        }),
        isSupported: (session: Session) => !!session && allowed(session),
        async execute(args: {
            session?: Session;
            wait_for?: string;
            reply_user_id?: string;
            reply_message_id?: string;
            deadline?: number;
            delay_seconds?: number;
            content: string;
            idempotency_key: string;
        }) {
            try {
                if (!args.session || !allowed(args.session)) throw new Error("当前会话未启用持久提醒");
                const session = args.session;
                const boundTarget = target(session);
                const isCurrent = () => allowed(session) && sameTarget(boundTarget, session) && boundTarget.requester === session.userId;
                if (
                    (args.deadline === undefined) === (args.delay_seconds === undefined) ||
                    (args.delay_seconds !== undefined && (!Number.isSafeInteger(args.delay_seconds) || args.delay_seconds < 1))
                )
                    throw new Error("deadline 和 delay_seconds 必须且只能指定一个，延迟须为正整数秒");
                const matches = routes.filter((r) => originMatches(r, boundTarget) && r.name === args.wait_for);
                if (args.wait_for !== undefined && (!args.wait_for || matches.length !== 1)) throw new Error("当前会话未授权该触发规则或规则重名");
                const route = matches[0];
                const reply = args.reply_user_id !== undefined || args.reply_message_id !== undefined;
                if (
                    reply &&
                    (!route ||
                        !canReply(route) ||
                        !/^[1-9][0-9]{0,19}$/.test(args.reply_user_id ?? "") ||
                        args.reply_user_id === session.selfId ||
                        !/^-?[0-9]{1,20}$/.test(args.reply_message_id ?? ""))
                )
                    throw new Error("请使用 replyRules 中的授权规则、成员账号及机器人消息回执 ID");
                const watch = route
                    ? {
                          watchKey: reply ? replyKey(route) : routeKey(route),
                          ...(reply ? { replyUser: args.reply_user_id, replyMessage: args.reply_message_id } : {}),
                          watchedChannel: shared.conversationChannelId({
                              platform: route.platform,
                              channelId: route.watch,
                              guildId: route.watchGuild,
                              isDirect: false,
                          }),
                      }
                    : {};
                const deadline = args.deadline ?? Date.now() + args.delay_seconds! * 1000;
                if (reply && deadline > Date.now() + 86400000) throw new Error("指定回复最长等待一天");
                const task = await tracked(
                    store.enqueue({ ...boundTarget, ...watch, deadline, content: args.content, idempotencyKey: args.idempotency_key }, Date.now(), isCurrent),
                );
                if (!isCurrent()) throw new TaskAcceptedAfterInvalidation(task);
                return success({
                    id: task.id,
                    status: task.status,
                    deadline: task.deadline,
                    meaning: task.replyUser
                        ? "等待指定成员引用机器人指定消息；不转发原文"
                        : task.watchKey
                          ? "等待指定群本人发言，超时作废"
                          : "到期提交 Agent 处理，不保证发送消息",
                });
            } catch (error) {
                if (error instanceof TaskAcceptedAfterInvalidation) return { ...failure(error), accepted: { id: error.task.id, status: error.task.status } };
                return failure(error);
            }
        },
    });
    register({
        name: "cancel_reminder",
        description: "取消自己在当前机器人、当前频道创建的待处理提醒。已经投递的唤醒无法撤回。",
        parameters: Schema.object({ id: Schema.string().required() }),
        isSupported: (session: Session) => !!session && allowed(session),
        async execute(args: { session?: Session; id: string }) {
            try {
                if (!args.session || !allowed(args.session)) throw new Error("当前会话未启用持久提醒");
                const session = args.session;
                const boundTarget = target(session);
                const isCurrent = () => allowed(session) && sameTarget(boundTarget, session) && boundTarget.requester === session.userId;
                const task = await store.get(args.id);
                if (!isCurrent()) throw new Error("reminder_request_invalidated");
                if (!task || !sameTarget(task, args.session) || task.requester !== args.session.userId) throw new Error("提醒不存在或不属于当前用户与会话");
                const cancelled = await store.cancel(task.id);
                if (!isCurrent())
                    return {
                        ...failure(`请求失效；提醒 ${task.id} 的取消操作${cancelled ? "已被数据库接受" : "未改变状态"}，已提交的操作无法撤回`),
                        applied: { id: task.id, cancelled },
                    };
                return success({ id: task.id, cancelled });
            } catch (error) {
                return failure(error);
            }
        },
    });
    ctx.command("reminder", "提醒管理", { authority: 3 });
    ctx.command("reminder.list", "列出本会话最近提醒", { authority: 3 }).action(async ({ session }) => {
        if (!session || !allowed(session)) return h.text("当前会话未启用持久提醒");
        const boundTarget = target(session);
        const rows = await store.list(boundTarget);
        if (!allowed(session) || !sameTarget(boundTarget, session)) return h.text("当前会话未启用持久提醒");
        return h.text(rows.map((row) => `${row.id} ${row.status} ${new Date(row.deadline).toISOString()} ${row.error}`).join("\n") || "暂无提醒");
    });
    for (const action of ["cancel", "retry"] as const) {
        ctx.command(`reminder.${action} <id:string>`, action === "cancel" ? "取消提醒" : "重试失败的提醒（可能重复提交）", {
            authority: 3,
        }).action(async ({ session }, id) => {
            if (!session || !allowed(session)) return h.text("当前会话未启用持久提醒");
            const boundTarget = target(session);
            const isCurrent = () => allowed(session) && sameTarget(boundTarget, session) && boundTarget.requester === session.userId;
            const task = id && (await store.get(id));
            if (!isCurrent()) return h.text("当前会话未启用持久提醒");
            if (!task || !sameTarget(task, session)) return h.text("提醒不存在或不属于当前会话");
            const changed = action === "cancel" ? await store.cancel(task.id) : await store.retry(task.id, Date.now());
            if (!isCurrent()) return h.text(`会话已失效；数据库${action}操作${changed ? "已接受" : "未改变状态"}，已提交的操作无法撤回`);
            return h.text(
                changed
                    ? action === "cancel"
                        ? "已取消；已经投递的唤醒无法撤回"
                        : "已排队重试；completed 表示回复轮次成功，silent 表示未回复"
                    : "状态不允许此操作",
            );
        });
    }
    ctx.on("ready", async () => {
        const coreReady = () => services.yesimbot.isReady !== false;
        await services.yesimbot.ready;
        if (!active || !coreReady()) return;
        await ctx.database.prepared();
        if (!active || !coreReady()) return;
        store = new TaskStore(
            ctx.database,
            taskOwner(
                getScope(ctx, (message) => logger.warn(message)),
                getScope(ctx, (message) => logger.warn(message), { owner: ctx }),
            ),
        );
        shared.registerHistoryResetParticipant(ctx, {
            prepare(scope) {
                const matches = (task: TaskTarget) =>
                    "platform" in scope
                        ? task.platform === scope.platform && shared.conversationChannelId(task) === scope.channelId
                        : scope.type === "all" || task.isDirect === (scope.type === "private");
                fences.add(matches);
                const ready = (async () => {
                    await Promise.allSettled(writes);
                    if ("platform" in scope) {
                        const parsed = shared.parseConversationChannelId(scope.platform, scope.channelId);
                        await store.purge({ platform: scope.platform, ...parsed });
                        await store.purgeWatched(scope.platform, scope.channelId);
                    } else await store.purge(scope.type === "all" ? {} : { isDirect: scope.type === "private" });
                })();
                return {
                    ready,
                    release: () => {
                        fences.delete(matches);
                    },
                };
            },
        });
        const readyWorker = (worker = createWorker());
        await readyWorker.start();
        if (!active) return;
        initialized = true;
        const tick = () => {
            void readyWorker.tick().catch((error) => logger.warn(`持久提醒检查失败：${String(error)}`));
        };
        ctx.setInterval(tick, config.pollIntervalSeconds * 1000);
        tick();
    });
}
