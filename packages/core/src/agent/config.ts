import { Computed, Schema } from "koishi";

import { SystemConfig } from "../config";
import { DEFAULT_BACKGROUND_TOOLS, type BackgroundToolsConfig } from "../contracts/background-tools";
import { MultiModalSystemBaseTemplate, SystemBaseTemplate, UserBaseTemplate } from "../contracts/prompt-templates";
import type { TopicConfig } from "./topics";

export { DEFAULT_BACKGROUND_TOOLS, type BackgroundToolsConfig } from "../contracts/background-tools";
export { MultiModalSystemBaseTemplate, SystemBaseTemplate, UserBaseTemplate } from "../contracts/prompt-templates";

export type ChannelDescriptor = {
    platform: string;
    type: "private" | "guild";
    id: string;
};

/** Agent 的唤醒条件配置 */
export interface ArousalConfig {
    /** 允许 Agent 响应的频道 */
    allowedChannels: ChannelDescriptor[];
    /** 合并连续消息的等待时间（毫秒），收到新的有效触发后重新计时，防止短时间内对相同模式的重复响应 */
    debounceMs: number;
    prioritizeMentions?: boolean;
}

export const ArousalConfigSchema: Schema<ArousalConfig> = Schema.object({
    allowedChannels: Schema.array(
        Schema.object({
            platform: Schema.string().required().description("平台"),
            type: Schema.union([Schema.const("private").description("私聊"), Schema.const("guild").description("群组")])
                .default("guild")
                .description("频道类型"),
            id: Schema.string().required().description("频道或用户 ID"),
        }).description("响应频道"),
    )
        .role("table")
        .default([{ platform: "onebot", type: "guild", id: "*" }])
        .description("允许回复的群或私聊，* 表示全部"),
    prioritizeMentions: Schema.boolean().default(false).description("被 @ 时直接进入回复调度（暂停回复时不生效）"),
    debounceMs: Schema.number().default(1000).description("合并连续消息的等待时间（毫秒）"),
});

export interface SystemOneConfig {
    mode: "off" | "observe" | "adjust";
    evaluationModel: { providerName: string; modelId: string };
    timeoutMs: number;
    historyLimit: number;
    interests: string;
    influence: number;
}

export interface ContinuationConfig {
    enabled: boolean;
    mode: "trigger" | "willingness";
    willingnessGain: number;
    maxDurationSeconds: number;
}

export interface WillingnessConfig {
    continuation?: ContinuationConfig;
    topics?: TopicConfig;
    participation?: {
        enabled: boolean;
        durationSeconds: number;
        influence: number;
    };
    systemOne?: SystemOneConfig;
    base: {
        /** 收到普通文本消息的基础分。这是对话的基石 */
        text: Computed<number>;
    };

    // 如果消息满足以下属性，在基础分之上额外增加的分数。可以叠加。
    attribute: {
        /** 被 @ 提及时的额外加成。这是最高优先级的信号 */
        atMention: Computed<number>;
        /** 作为"回复/引用"出现时的额外加成。表示对话正在延续 */
        isQuote: Computed<number>;
        /** 在私聊场景下的额外加成。私聊通常期望更高的响应度 */
        isDirectMessage: Computed<number>;
    };

    // 基于内容计算一个乘数，影响最终得分。
    interest: {
        /** 触发"高兴趣"的关键词列表 */
        keywords: Computed<string[]>;
        /** 消息包含关键词时，应用此乘数。>1 表示增强，<1 表示削弱 */
        keywordMultiplier: Computed<number>;
        /** 默认乘数（当没有关键词匹配时）。设为1表示不影响 */
        defaultMultiplier: Computed<number>;
    };

    lifecycle: {
        /** 意愿值上限 */
        maxWillingness: Computed<number>;
        /** 意愿值衰减到一半所需的时间（秒）。这是一个基础值，会受对话热度影响 */
        decayHalfLifeSeconds: Computed<number>;
        /** 将意愿值转换为回复概率的"激活门槛" */
        probabilityThreshold: Computed<number>;
        /** 超过门槛后，转换为概率时的放大系数 */
        probabilityAmplifier: Computed<number>;
        /** 普通对话成功回复后扣除的意愿值基础值 */
        replyCost: Computed<number>;
    };

    readonly system?: SystemConfig;
}

const WillingnessConfigSchema: Schema<WillingnessConfig> = Schema.object({
    continuation: Schema.object({
        enabled: Schema.boolean().default(false).description("允许模型主动等待用户继续发言"),
        mode: Schema.union([Schema.const("trigger").description("进入回复判断"), Schema.const("willingness").description("只提高意愿")])
            .default("trigger")
            .description("等待的用户发送后续消息时"),
        willingnessGain: Schema.number().min(0).max(1000000).default(35).description("提高的意愿值"),
        maxDurationSeconds: Schema.number().min(1).max(86400).default(300).description("最长等待时长（秒）"),
    })
        .collapse()
        .description("等待后续消息"),
    topics: Schema.object({
        enabled: Schema.boolean().default(false).experimental().description("根据当前话题调整回复意愿（实验性）"),
        model: Schema.dynamic("modelService.selectableModels").description("识别话题用的模型"),
        minIntervalMs: Schema.number().min(1000).max(3600000).default(30000).description("两次分析的最短间隔（毫秒）"),
        messagesPerAnalysis: Schema.natural().min(1).max(100).default(6).description("至少新来几条消息再分析"),
        historyLimit: Schema.natural().min(1).default(20).description("参考最近几条消息"),
        timeoutMs: Schema.number().min(100).max(30000).default(5000).description("分析超时（毫秒）"),
        maxTopics: Schema.natural().min(1).max(8).default(4).description("每个会话最多记几个话题"),
        idleTimeoutSeconds: Schema.number().min(10).max(86400).default(600).description("冷场多久清空话题（秒）"),
        influence: Schema.number().min(0).max(1).default(0.5).description("话题对意愿的影响强度"),
        latestTopicPreference: Schema.number().min(0).max(100).step(1).role("slider").default(70).description("当前话题权重（%，越高越偏向最新话题）"),
    })
        .collapse()
        .experimental()
        .description("话题识别（实验性）"),
    participation: Schema.object({
        enabled: Schema.boolean().default(false).description("回复后短时间内更容易接着聊"),
        durationSeconds: Schema.number().min(1).max(86400).default(60).description("持续时长（秒）"),
        influence: Schema.number().min(0).max(1).default(0.5).description("对回复意愿的加成强度"),
    })
        .collapse()
        .description("对话参与保持"),
    systemOne: Schema.object({
        mode: Schema.union([
            Schema.const("off").description("关闭"),
            Schema.const("observe").description("只记录不生效"),
            Schema.const("adjust").description("调整回复意愿"),
        ])
            .default("off")
            .description("工作模式"),
        evaluationModel: Schema.dynamic("modelService.evaluationModels").description("接话判断模型（需先为模型勾选「评估」能力）"),
        timeoutMs: Schema.number().min(100).max(30000).default(3000).description("判断超时（毫秒）"),
        historyLimit: Schema.natural().default(8).description("参考最近几条消息"),
        interests: Schema.string().role("textarea").default("").description("感兴趣的话题（留空用兴趣关键词）"),
        influence: Schema.number().min(0).max(1).default(0.5).description("意愿调整强度"),
    })
        .collapse()
        .description("System One 接话判断（会额外调用所选模型）"),
    base: Schema.object({
        text: Schema.computed<Schema<number>>(Schema.number().default(12)).default(12).description("每条普通消息增加的意愿值"),
    })
        .collapse()
        .description("基础意愿"),
    attribute: Schema.object({
        atMention: Schema.computed<Schema<number>>(Schema.number().default(100)).default(100).description("被 @ 时的加成"),
        isQuote: Schema.computed<Schema<number>>(Schema.number().default(15)).default(15).description("被引用回复时的加成"),
        isDirectMessage: Schema.computed<Schema<number>>(Schema.number().default(40)).default(40).description("私聊时的加成"),
    })
        .collapse()
        .description("消息属性加成"),
    interest: Schema.object({
        keywords: Schema.computed<Schema<string[]>>(Schema.array(Schema.string()).role("table").default([])).default([]).description("高兴趣关键词"),
        keywordMultiplier: Schema.computed<Schema<number>>(Schema.number().default(1.2)).default(1.2).description("包含关键词时的乘数"),
        defaultMultiplier: Schema.computed<Schema<number>>(Schema.number().default(1)).default(1).description("默认乘数"),
    })
        .collapse()
        .description("兴趣关键词与乘数"),
    lifecycle: Schema.object({
        maxWillingness: Schema.computed<Schema<number>>(Schema.number().min(10).default(100)).default(100).description("意愿值上限"),
        decayHalfLifeSeconds: Schema.computed<Schema<number>>(Schema.number().min(5).default(600)).default(600).description("意愿值衰减到一半所需的时间（秒）"),
        probabilityThreshold: Schema.computed<Schema<number>>(Schema.number().min(0).default(55)).default(55).description("触发回复的最低意愿值"),
        probabilityAmplifier: Schema.computed<Schema<number>>(Schema.number().min(0.01).max(1).default(0.04))
            .default(0.04)
            .description("超门槛后每点意愿增加的概率（0.04 即 4%）"),
        replyCost: Schema.computed<Schema<number>>(Schema.number().min(0).default(35)).default(35).description("每次回复扣除的意愿值"),
        // refractoryPeriodMs: Schema.computed<Schema<number>>(Schema.number())
        //     .min(0)
        //     .default(3000)
        //     .description("回复后的“不应期”（毫秒），防止AI连续发言"),
    })
        .collapse()
        .description("意愿衰减与回复概率"),
});

/** 视觉与多模态相关配置 */
export interface VisionConfig {
    /** 允许向声明支持视觉的模型直接附图，辅助识图工具另行配置 */
    enableVision: boolean;
    /** 允许附带的图片 MIME 类型，例如 image/png */
    allowedImageTypes: string[];
    /** 允许在上下文中包含的最大图片数量 */
    maxImagesInContext: number;
    /**
     * 普通历史图片可随成功用户任务附带的次数；内部心跳不重复计数。
     * 当前发图、明确引用和有限近图追问优先保留。
     */
    imageLifecycleCount: number;
    imageFollowUpWindowSeconds?: number;
    imageFollowUpMaxTurns?: number;
    detail: "low" | "high" | "auto";
}

export const VisionConfigSchema: Schema<VisionConfig> = Schema.object({
    enableVision: Schema.boolean().default(false).description("直接把图片发给支持视觉的模型"),
    allowedImageTypes: Schema.array(Schema.string()).default(["image/jpeg", "image/png"]).description("允许的图片类型（MIME）"),
    maxImagesInContext: Schema.number().default(3).description("上下文最多带几张图"),
    imageLifecycleCount: Schema.number().default(2).min(0).description("历史图片最多随后续对话附带几次"),
    imageFollowUpWindowSeconds: Schema.number().default(600).min(0).max(86400).description("发图后追问保留时长（秒，0 关闭）"),
    imageFollowUpMaxTurns: Schema.number().default(4).min(0).max(20).description("发图后最多跟随几条消息（0 关闭）"),
    detail: Schema.union(["low", "high", "auto"]).default("low").description("图片清晰度（需模型支持）"),
});

export interface BusyFollowUpConfig {
    draftMode?: "off" | "full" | "reference";
    afterSendRefresh?: boolean;
    beforeSendRefresh?: boolean;
    betweenSegmentsRefresh?: boolean;
    dedupeRead?: boolean;
    minMessages?: number;
    minWeight?: number;
    delayMs?: number;
    resetOn?: "none" | "eligible" | "any";
    priority?: "user" | "background";
    maxWaitSeconds?: number;
    capacity?: number;
}

export type AgentBehaviorConfig = ArousalConfig &
    WillingnessConfig &
    VisionConfig & {
        systemTemplate: string;
        userTemplate: string;
        multiModalSystemTemplate: string;
    } & {
        replySuppression?: { defaultDurationSeconds: number };
        decisionRecording?: { enabled: boolean; directory: string; maxEntries: number; maxBytes: number; retentionHours: number };
        /** @internal 流式解析已合并为默认有限选项，不再暴露于 Koishi 配置面板 */
        streamAction?: boolean;
        nativeToolCalling?: boolean;
        nativeToolCorrectionRetries?: number;
        backgroundTools?: BackgroundToolsConfig;
        heartbeat: number;
        /** Soft input packing budget; 0 disables packing. The model capacity guard remains authoritative. */
        contextInputBudgetTokens?: number;

        newMessageStrategy: "skip" | "immediate" | "deferred";
        busyFollowUp?: BusyFollowUpConfig;
        deferredProcessingTime?: number;
        pendingTriggerCapacity?: number;
        scheduledQueueCapacity?: number;
        deferredQueueCapacity?: number;
        deferredMaxWaitSeconds?: number;
    };

export const AgentBehaviorConfigSchema: Schema<AgentBehaviorConfig> = Schema.intersect([
    ArousalConfigSchema.description("唤醒条件"),
    Schema.object({
        backgroundTools: Schema.object({
            enabled: Schema.boolean().default(false).description("允许模型在后台运行耗时工具"),
            allowedTools: Schema.dynamic("toolService.backgroundEligibleTools")
                .default([...DEFAULT_BACKGROUND_TOOLS])
                .description("可后台运行的工具"),
            maxConcurrent: Schema.natural().min(1).max(32).default(4).description("最多同时跑几个后台任务"),
            completionQueueCapacity: Schema.natural().min(1).max(1024).default(128).description("单会话最多排队几个后台结果"),
            maxRetained: Schema.natural().min(1).max(1024).default(128).description("最多保留几条任务记录"),
            timeoutMs: Schema.natural().min(1000).max(3600000).default(120000).description("后台任务超时（毫秒，含排队）"),
        })
            .collapse()
            .description("后台工具任务"),
        nativeToolCalling: Schema.boolean().default(false).description("使用模型原生工具调用（关闭则用 JSON）"),
        nativeToolCorrectionRetries: Schema.natural().max(Number.MAX_SAFE_INTEGER).default(1).description("工具调用格式出错时的重试次数（0 关闭）"),
        contextInputBudgetTokens: Schema.natural().default(16000).description("输入上下文软预算（估算 token，0 不裁剪）"),
        heartbeat: Schema.number().min(1).max(10).default(5).role("slider").step(1).description("单轮回复最多请求几次模型（含工具调用）"),
        newMessageStrategy: Schema.union([
            Schema.const("skip").description("只记历史，不回复"),
            Schema.const("immediate").description("回完立刻处理"),
            Schema.const("deferred").description("等安静后再处理"),
        ])
            .default("skip")
            .description("正在回复时来了新消息"),
        busyFollowUp: Schema.object({
            draftMode: Schema.union([
                Schema.const("off").description("不带草稿"),
                Schema.const("full").description("带上全文和编号"),
                Schema.const("reference").description("只带编号和段数"),
            ])
                .default("off")
                .description("重决策时如何把未发草稿交给模型"),
            betweenSegmentsRefresh: Schema.boolean().default(false).description("分段发送时：提问者插话就暂停后续段并重新判断"),
            afterSendRefresh: Schema.boolean().default(false).description("发完后：刚收到新补充时再判断是否补一句或贴表情（限本轮 60 秒且 16,000 token 内）"),
            beforeSendRefresh: Schema.boolean().default(false).description("发送前：提问者又补充了消息就先重新判断"),
            dedupeRead: Schema.boolean().default(false).description("本轮已全部看到的待处理消息，结束后不再单独补回"),
            minMessages: Schema.natural().min(1).max(256).description("忙时攒够几条消息才追回（与权重满足其一；已触发的 @ 或引用直接通过）"),
            minWeight: Schema.number().min(0.001).max(1000000).description("回复期间攒够多少意愿增量才追回（留空不限）"),
            delayMs: Schema.natural().max(86400000).description("回复完后再等几毫秒合并新消息（留空用默认，0 不等）"),
            resetOn: Schema.union([
                Schema.const("none").description("不延长"),
                Schema.const("eligible").description("有新触发时重置"),
                Schema.const("any").description("收到新消息就重置"),
            ]).description("窗口重置条件"),
            priority: Schema.union([
                Schema.const("user").description("优先等用户消息"),
                Schema.const("background").description("允许后台和定时任务先跑"),
            ]).description("等待期间的优先级"),
            maxWaitSeconds: Schema.natural().min(1).max(86400).description("最长等几秒，超时放弃（含当前回复用时）"),
            capacity: Schema.natural().min(1).max(4096).description("最多同时等几个会话"),
        })
            .collapse()
            .description("忙时微调（留空用默认；每轮最多重新判断一次）"),
        pendingTriggerCapacity: Schema.natural().min(1).max(4096).default(256).description("启动或清历史时最多暂存几条触发"),
        scheduledQueueCapacity: Schema.number().min(1).max(4096).step(1).default(64).description("单会话最多排队几个定时触发"),
        deferredQueueCapacity: Schema.number().min(1).max(4096).step(1).default(64).description("延迟回复最多等几个会话"),
        deferredMaxWaitSeconds: Schema.number().min(1).max(86400).step(1).default(180).description("延迟回复最长等多久（秒），超时放弃"),
        deferredProcessingTime: Schema.number().default(10000).description("安静多久再回复（毫秒）"),
    })
        .collapse()
        .description("执行策略"),
    WillingnessConfigSchema.description("响应意愿"),
    VisionConfigSchema.collapse().description("视觉与图片上下文"),
    Schema.object({
        replySuppression: Schema.object({
            defaultDurationSeconds: Schema.number().min(1).default(60).description("chat.pause 默认暂停时长（秒）"),
        }).description("回复暂停"),
        decisionRecording: Schema.object({
            enabled: Schema.boolean().default(false).description("把回复决策存到本地方便回放"),
            directory: Schema.string().default("data/yesimbot/decisions").description("决策记录目录"),
            maxEntries: Schema.natural().min(1).max(100000).default(10000).description("最多保留的决策快照条数"),
            maxBytes: Schema.natural().min(1024).max(104857600).default(10485760).description("记录容量上限（字节），默认 10 MiB"),
            retentionHours: Schema.number().min(1).max(720).default(72).description("记录保留时长（小时）"),
        }).description("决策记录与回放"),
    })
        .collapse()
        .description("回复控制与决策记录"),
    Schema.object({
        systemTemplate: Schema.string()
            .default(SystemBaseTemplate)
            .role("textarea", { rows: [2, 4] })
            .description("系统提示词模板（支持 model.* 变量）"),
        userTemplate: Schema.string()
            .default(UserBaseTemplate)
            .role("textarea", { rows: [2, 4] })
            .description("用户提示词模板"),
        multiModalSystemTemplate: Schema.string()
            .default(MultiModalSystemBaseTemplate)
            .role("textarea", { rows: [2, 4] })
            .description("图片占位符提示词"),
    })
        .collapse()
        .description("提示词模板"),
]);
