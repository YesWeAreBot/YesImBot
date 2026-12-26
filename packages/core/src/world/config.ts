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
            maxMessages: Schema.natural().min(1).default(50).description("上下文最多保留最近几条消息"),
            pendingTurnTimeoutSec: Schema.natural().min(1).default(1800).description("未完成轮次多久无新消息自动关闭（秒）"),
            keepFullTurnCount: Schema.natural().default(2).description("最近几轮保留完整思考和工具过程"),
        })
            .collapse()
            .description("L1 工作记忆"),

        l2_memory: Schema.object({
            enabled: Schema.boolean().default(true).description("开启语义记忆检索"),
            retrievalK: Schema.natural().default(8).description("每次最多召回几条记忆"),
            retrievalMinSimilarity: Schema.number().min(0).max(1).default(0.55).description("最低相似度（越高越严格）"),
            messagesPerChunk: Schema.natural().min(1).default(4).description("每段记忆打包几条消息"),
            includeNeighborChunks: Schema.boolean().default(true).description("顺带取出前后相邻片段"),
        })
            .collapse()
            .description("L2 语义记忆检索"),

        l3_memory: Schema.object({
            enabled: Schema.boolean().default(false).description("开启每日日记"),
            scheduled: Schema.boolean().default(true).description("每天定时总结前一天的对话"),
            messageThreshold: Schema.number().min(0).max(10000).step(1).default(0).description("当天每新增这么多条消息更新一次日记（首次至少 5 条，0 关闭）"),
            failureCooldownSeconds: Schema.number().min(1).max(3600).default(30).description("失败后首次重试等待（秒）"),
            failureMaxCooldownSeconds: Schema.number().min(1).max(3600).default(300).description("连续失败最长等待（秒）"),
            diaryGenerationTime: Schema.string().default("04:00").description("每天生成时间（HH:mm，服务器时区）"),
        })
            .collapse()
            .description("L3 长期日记"),

        onebotHistory: Schema.object({
            enabled: Schema.boolean().default(false).description("定期从 OneBot 补录漏掉的近期消息"),
            backend: Schema.union(["napcat", "snowluma", "llbot"]).default("napcat").description("OneBot 服务端类型"),
            intervalSeconds: Schema.number().min(15).max(3600).step(1).default(60).description("补录检查间隔（秒）"),
        })
            .collapse()
            .description("OneBot 历史补录"),
        ignoreSelfMessage: Schema.boolean().default(false).description("忽略平台回传的自身发言"),
    }).description("历史记录与上下文"),
    Schema.object({
        logLengthLimit: Schema.natural().default(100).description("每个交互日志最多留几行（0 不限）"),
        allowGlobalRetention: Schema.boolean().default(false).description("允许自动删除过期历史（多实例共库请慎开）"),
        dataRetentionDays: Schema.natural().default(30).description("历史保留天数（开全库清理后生效，0 清空全部）"),
        cleanupIntervalSec: Schema.natural().max(2147483).default(1800).description("自动清理间隔（秒，0 关闭）"),
    })
        .collapse()
        .description("历史维护"),
]);
