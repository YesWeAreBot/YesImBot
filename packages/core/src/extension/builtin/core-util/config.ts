import { Schema } from "koishi";

import type { ModelDescriptor } from "../../../model";

export interface CoreUtilConfig {
    groupMemberLookup?: boolean;
    destinationGrants?: Array<{
        sourcePlatform: string;
        sourceSelfId: string;
        sourceChannelId: string;
        sourceDirect: boolean;
        sourceGuildId?: string;
        platform: string;
        selfId: string;
        channelId: string;
        direct: boolean;
        guildId?: string;
    }>;
    deliveryTimeoutMs?: number;
    typing: {
        baseDelay: number;
        charPerSecond: number;
        minDelay: number;
        maxDelay: number;
    };
    vision: {
        timeoutMs?: number;
        allowAuxiliary?: boolean;
        model: ModelDescriptor;
        detail: "low" | "high" | "auto";
    };
}

export const CoreUtilConfigSchema: Schema<CoreUtilConfig> = Schema.object({
    groupMemberLookup: Schema.boolean().default(false).description("允许在白名单目标群里查成员"),
    destinationGrants: Schema.array(
        Schema.object({
            sourcePlatform: Schema.string().required(),
            sourceSelfId: Schema.string().required(),
            sourceChannelId: Schema.string().required(),
            sourceDirect: Schema.boolean().default(false),
            sourceGuildId: Schema.string(),
            platform: Schema.string().required(),
            selfId: Schema.string().required(),
            channelId: Schema.string().required(),
            direct: Schema.boolean().default(false),
            guildId: Schema.string(),
        }),
    )
        .default([])
        .description("跨群/跨私聊发送白名单（默认限当前会话）"),
    deliveryTimeoutMs: Schema.number().min(0).default(0).description("发送超时（毫秒，0 自动计算）"),
    typing: Schema.object({
        baseDelay: Schema.number().default(500).description("基础延迟 (毫秒)"),
        charPerSecond: Schema.number().default(5).description("每秒字符数"),
        minDelay: Schema.number().default(800).description("最小延迟 (毫秒)"),
        maxDelay: Schema.number().default(4000).description("最大延迟 (毫秒)"),
    }),
    vision: Schema.object({
        timeoutMs: Schema.number().min(0).default(0).description("辅助识图超时（毫秒，0 自动）"),
        allowAuxiliary: Schema.boolean().default(false).description("聊天模型能看图时，仍允许调辅助识图"),
        model: Schema.dynamic("modelService.selectableModels").description("用于图片描述的多模态模型"),
        detail: Schema.union(["low", "high", "auto"]).default("low").description("图片细节程度"),
    }),
});
