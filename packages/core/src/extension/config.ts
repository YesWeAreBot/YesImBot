import { Schema } from "koishi";

export interface ToolServiceConfig {
    extra?: Record<string, { enabled?: boolean; [key: string]: any }>;
    /** 工具超时与重试 */
    advanced?: {
        maxRetry?: number;
        retryDelay?: number;
        timeout?: number;
        toolTimeouts?: Record<string, number>;
    };
}

export const ToolServiceConfigSchema = Schema.object({
    extra: Schema.dynamic("toolService.availableExtensions").default({}),

    advanced: Schema.object({
        maxRetry: Schema.number().default(3).description("只读工具重试次数（发消息等写操作不重试）"),
        retryDelay: Schema.number().default(1000).description("重试等待时间（毫秒）"),
        timeout: Schema.number().min(0).default(10000).description("默认超时（毫秒，0 为 10000）"),
        toolTimeouts: Schema.dict(Schema.number().min(1)).default({}).description("按工具名单独设超时（毫秒）"),
    })
        .collapse()
        .description("工具超时与重试"),
});
