import { Schema } from "koishi";

/**
 * 多级缓存记忆模型管理配置
 */
export interface HistoryConfig {
    /* === L1 工作记忆 === */
    l1_memory: {
        /** 工作记忆中最多包含的消息数量，超出部分将被平滑裁剪 */
        maxMessages: number;
        /** pending 状态的轮次在多长时间内没有新消息后被强制关闭（秒） */
        pendingTurnTimeoutSec: number;
        /** 保留完整 Agent 响应（思考、行动、观察）的最新轮次数 */
        keepFullTurnCount: number;
    };

    /* === L2 语义索引 === */
    l2_memory: {
        /** 启用 L2 记忆检索 */
        enabled: boolean;
        /** 检索时返回的最大记忆片段数量 */
        retrievalK: number;
        /** 检索结果的最低向量相似度，数值越高筛选越严格 */
        retrievalMinSimilarity: number;
        /** 每个语义记忆片段包含的消息数量 */
        messagesPerChunk: number;
        /** 是否扩展相邻chunk */
        includeNeighborChunks: boolean;
    };

    /* === L3 长期存档 === */
    l3_memory: {
        /** 启用 L3 日记功能 */
        enabled: boolean;
        /** 每日生成日记的时间 (HH:mm) */
        diaryGenerationTime: string;
        scheduled?: boolean;
        messageThreshold?: number;
        failureCooldownSeconds?: number;
        failureMaxCooldownSeconds?: number;
    };
    ignoreSelfMessage: boolean;
    onebotHistory?: { enabled: boolean; intervalSeconds: number; backend?: "napcat" | "snowluma" | "llbot" };

    /* === 清理 === */
    logLengthLimit?: number;
    allowGlobalRetention?: boolean;
    dataRetentionDays: number;
    cleanupIntervalSec: number;
}

export const HistoryConfigSchema: Schema<HistoryConfig> = Schema.intersect([
    Schema.object({
        l1_memory: Schema.object({
            maxMessages: Schema.natural().min(1).default(50).description("近期上下文最多保留的消息数，超出后裁剪较早消息"),
            pendingTurnTimeoutSec: Schema.natural().min(1).default(1800).description("等待处理的交互轮次在多长时间无新消息后被强制关闭（秒）"),
            keepFullTurnCount: Schema.natural().default(2).description("保留完整 Agent 响应（思考、行动、观察）的最新轮次数"),
        })
            .collapse()
            .description("L1 工作记忆"),

        l2_memory: Schema.object({
            enabled: Schema.boolean().default(true).description("启用 L2 语义记忆检索功能 (RAG)"),
            retrievalK: Schema.natural().default(8).description("每次从 L2 检索的最大记忆片段数量"),
            retrievalMinSimilarity: Schema.number().min(0).max(1).default(0.55).description("检索结果的最低向量相似度，数值越高筛选越严格"),
            messagesPerChunk: Schema.natural().min(1).default(4).description("每个语义记忆片段包含的消息数量"),
            includeNeighborChunks: Schema.boolean().default(true).description("是否扩展前后相邻的记忆片段"),
        })
            .collapse()
            .description("L2 语义记忆检索"),

        l3_memory: Schema.object({
            enabled: Schema.boolean().default(false).description("启用 L3 长期日记功能"),
            scheduled: Schema.boolean().default(true).description("每天在指定时间整理前一天的对话。当天的消息数触发规则独立生效。"),
            messageThreshold: Schema.number()
                .min(0)
                .max(10000)
                .step(1)
                .default(0)
                .description(
                    "每个频道单独计数。收到新消息时，若当天记录比上次日记多出指定条数，就更新当日日记。补录计入总数，但不会立即触发。首次至少 5 条，填 0 关闭。",
                ),
            failureCooldownSeconds: Schema.number().min(1).max(3600).default(30).description("自动日记失败后的首次等待时间（秒），连续失败会逐步延长"),
            failureMaxCooldownSeconds: Schema.number().min(1).max(3600).default(300).description("自动日记连续失败时的最长等待时间（秒），手动生成不受影响"),
            diaryGenerationTime: Schema.string().default("04:00").description("每日生成日记的时间（HH:mm 格式，使用服务器本地时区）"),
        })
            .collapse()
            .description("L3 长期日记"),

        onebotHistory: Schema.object({
            enabled: Schema.boolean().default(false).description("为本次运行已观察到的 OneBot 会话定期补录近期历史"),
            backend: Schema.union(["napcat", "snowluma", "llbot"]).default("napcat").description("历史分页所用的 OneBot 后端"),
            intervalSeconds: Schema.number().min(15).max(3600).step(1).default(60).description("补录检查间隔（秒）"),
        })
            .collapse()
            .description("OneBot 历史补录"),
        ignoreSelfMessage: Schema.boolean().default(false).description("忽略平台回传的机器人账号自身发言，不影响插件发送回执的记录"),
    }).description("历史记录与上下文"),
    Schema.object({
        logLengthLimit: Schema.natural().default(100).description("清理时每个交互日志文件保留的最近行数，0 不限，必要的召回记录另行保留"),
        allowGlobalRetention: Schema.boolean().default(false).description("明确授权全库过期删除；仅限独占数据库或各实例统一保留策略，默认关闭"),
        dataRetentionDays: Schema.natural().default(30).description("授权全库清理后生效，0 表示清理时不保留历史。共用数据库的实例应使用相同设置"),
        cleanupIntervalSec: Schema.natural().max(2147483).default(1800).description("后台清理任务间隔（秒）；0 停用此实例的定时清理"),
    })
        .collapse()
        .description("历史维护"),
]);
