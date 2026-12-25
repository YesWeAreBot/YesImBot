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
        .description("允许 Agent 响应的频道。使用 * 作为通配符"),
    prioritizeMentions: Schema.boolean()
        .default(false)
        .description("明确 @ 机器人时直接触发回复判断后的调度，沿用处理新消息策略；当前会话存在回复抑制规则时不生效"),
    debounceMs: Schema.number().default(1000).description("合并连续消息的等待时间（毫秒），收到新的有效触发后重新计时"),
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
        enabled: Schema.boolean().default(false).description("允许模型登记等待后续消息；无需额外判断模型"),
        mode: Schema.union([Schema.const("trigger").description("进入模型回合"), Schema.const("willingness").description("仅增加意愿")])
            .default("trigger")
            .description("等待的用户发送后续消息时"),
        willingnessGain: Schema.number().min(0).max(1000000).default(35).description("仅增加意愿模式的增益"),
        maxDurationSeconds: Schema.number().min(1).max(86400).default(300).description("单次等待的最长有效时间（秒）"),
    })
        .collapse()
        .description("会话续接（模型显式登记，默认关闭；仍遵守回复控制与新消息处理策略）"),
    topics: Schema.object({
        enabled: Schema.boolean().default(false).experimental().description("启用实验性话题意愿，默认关闭；识别可能滞后或不准确，请按实际聊天效果调整"),
        model: Schema.dynamic("modelService.selectableModels").description("话题总结模型（需具备对话能力；启用后会发送近期聊天内容）"),
        minIntervalMs: Schema.number().min(1000).max(3600000).default(30000).description("两次话题分析的最短间隔（毫秒）"),
        messagesPerAnalysis: Schema.natural().min(1).max(100).default(6).description("再次分析前至少收到的新消息数"),
        historyLimit: Schema.natural().min(1).default(20).description("分析时参考的近期消息数"),
        timeoutMs: Schema.number().min(100).max(30000).default(5000).description("话题分析超时（毫秒），失败后沿用普通意愿"),
        maxTopics: Schema.natural().min(1).max(8).default(4).description("每个会话最多保留的话题数"),
        idleTimeoutSeconds: Schema.number().min(10).max(86400).default(600).description("无新消息多久后清除话题状态（秒）"),
        influence: Schema.number().min(0).max(1).default(0.5).description("话题兴趣对本条消息意愿增益的影响强度"),
        latestTopicPreference: Schema.number()
            .min(0)
            .max(100)
            .step(1)
            .role("slider")
            .default(70)
            .description("当前话题偏好（%）：80 表示 80% 当前话题偏好 + 20% 话题占比，再结合各话题意愿选择回复重点"),
    })
        .collapse()
        .experimental()
        .description("话题意愿（实验性；兴趣沿用 System One 的角色兴趣，留空使用兴趣关键词）"),
    participation: Schema.object({
        enabled: Schema.boolean().default(false).description("成功回复后短暂保持对话参与，默认关闭"),
        durationSeconds: Schema.number().min(1).max(86400).default(60).description("参与保持的持续时间（秒，最多一天），仅成功回复会刷新"),
        influence: Schema.number().min(0).max(1).default(0.5).description("参与保持对本条消息意愿增益的影响强度"),
    })
        .collapse()
        .description("对话参与保持（不强制回复，沿用回复控制规则）"),
    systemOne: Schema.object({
        mode: Schema.union([
            Schema.const("off").description("关闭"),
            Schema.const("observe").description("仅记录判断结果"),
            Schema.const("adjust").description("调整回复意愿"),
        ])
            .default("off")
            .description("System One 接话判断模式"),
        evaluationModel: Schema.dynamic("modelService.evaluationModels").description(
            "决策模型（选择已勾选「评估」的 TypeSafe Jev、Google Gemini Decision 或 OpenAI GPT-6 Luna 模型）",
        ),
        timeoutMs: Schema.number().min(100).max(30000).default(3000).description("判断超时（毫秒），失败后沿用原意愿"),
        historyLimit: Schema.natural().default(8).description("判断时参考的近期消息数"),
        interests: Schema.string().role("textarea").default("").description("角色兴趣，留空使用高兴趣关键词"),
        influence: Schema.number().min(0).max(1).default(0.5).description("本条消息意愿增益的调整强度"),
    })
        .collapse()
        .description("System One 接话判断（启用后会将近期对话发送给所选服务商，观察模式也会产生请求）"),
    base: Schema.object({
        text: Schema.computed<Schema<number>>(Schema.number().default(12))
            .default(12)
            .description("每条普通文本消息增加的基础意愿值，可通过「添加分支」按条件设置"),
    })
        .collapse()
        .description("基础意愿"),
    attribute: Schema.object({
        atMention: Schema.computed<Schema<number>>(Schema.number().default(100)).default(100).description("机器人被明确 @ 时额外增加的意愿值"),
        isQuote: Schema.computed<Schema<number>>(Schema.number().default(15)).default(15).description("作为回复/引用时的额外加成"),
        isDirectMessage: Schema.computed<Schema<number>>(Schema.number().default(40)).default(40).description("在私聊场景下的额外加成"),
    })
        .collapse()
        .description("消息属性加成"),
    interest: Schema.object({
        keywords: Schema.computed<Schema<string[]>>(Schema.array(Schema.string()).role("table").default([])).default([]).description("触发高兴趣的关键词"),
        keywordMultiplier: Schema.computed<Schema<number>>(Schema.number().default(1.2)).default(1.2).description("包含关键词时的乘数"),
        defaultMultiplier: Schema.computed<Schema<number>>(Schema.number().default(1)).default(1).description("默认乘数"),
    })
        .collapse()
        .description("兴趣关键词与乘数"),
    lifecycle: Schema.object({
        maxWillingness: Schema.computed<Schema<number>>(Schema.number().min(10).default(100)).default(100).description("意愿值上限"),
        decayHalfLifeSeconds: Schema.computed<Schema<number>>(Schema.number().min(5).default(600)).default(600).description("意愿值衰减到一半所需的时间（秒）"),
        probabilityThreshold: Schema.computed<Schema<number>>(Schema.number().min(0).default(55))
            .default(55)
            .description("普通消息的回复门槛，意愿值超过此值后才计算回复概率"),
        probabilityAmplifier: Schema.computed<Schema<number>>(Schema.number().min(0.01).max(1).default(0.04))
            .default(0.04)
            .description("超过门槛后每点意愿增加的回复概率，0.04 表示增加 4 个百分点"),
        replyCost: Schema.computed<Schema<number>>(Schema.number().min(0).default(35)).default(35).description("普通对话成功回复后扣除的意愿值"),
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
    enableVision: Schema.boolean().default(false).description("允许向声明支持视觉的模型直接附图，辅助识图工具另行配置"),
    allowedImageTypes: Schema.array(Schema.string()).default(["image/jpeg", "image/png"]).description("允许附带的图片 MIME 类型，例如 image/png"),
    maxImagesInContext: Schema.number().default(3).description("在上下文中允许包含的最大图片数量"),
    imageLifecycleCount: Schema.number()
        .default(2)
        .min(0)
        .description("普通历史图片可随成功用户任务附带的次数；同任务内部心跳只计一次，当前发图、明确引用与有限近图追问优先保留"),
    imageFollowUpWindowSeconds: Schema.number()
        .default(600)
        .min(0)
        .max(86400)
        .description("同一用户近图追问保留时间（秒）；0关闭额外近图保留，普通历史图片寿命仍生效"),
    imageFollowUpMaxTurns: Schema.number()
        .default(4)
        .min(0)
        .max(20)
        .description("近图最多跟随后续用户消息次数；内部工具心跳不计数，0关闭额外近图保留，普通历史图片寿命仍生效"),
    detail: Schema.union(["low", "high", "auto"]).default("low").description("图片细节等级（仅对支持 detail 参数的模型生效）"),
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
            enabled: Schema.boolean().default(false).description("允许模型提交支持后台执行的工具任务"),
            allowedTools: Schema.dynamic("toolService.backgroundEligibleTools")
                .default([...DEFAULT_BACKGROUND_TOOLS])
                .description("允许后台执行的工具（取消勾选不影响普通调用）"),
            maxConcurrent: Schema.natural().min(1).max(32).default(4).description("同时执行的后台任务数上限"),
            completionQueueCapacity: Schema.natural()
                .min(1)
                .max(1024)
                .default(128)
                .description("每个会话等待续接的后台结果数上限。满额时放弃新增续接，任务记录仍按保留上限管理。"),
            maxRetained: Schema.natural().min(1).max(1024).default(128).description("后台任务保留上限（含排队、运行和已完成的任务）"),
            timeoutMs: Schema.natural().min(1000).max(3600000).default(120000).description("后台任务超时（毫秒，含排队时间，工具自身超时更短时以较短者为准）"),
        })
            .collapse()
            .description("后台工具任务"),
        nativeToolCalling: Schema.boolean().default(false).description("使用模型原生工具调用（需模型支持），关闭时沿用 JSON 动作"),
        nativeToolCorrectionRetries: Schema.natural()
            .max(Number.MAX_SAFE_INTEGER)
            .default(1)
            .description("原生工具调用参数或格式异常时的追加纠正次数，默认 1；0 关闭自动纠正。仅在工具尚未执行时生效，多次纠正会增加请求耗时与用量"),
        contextInputBudgetTokens: Schema.natural()
            .default(16000)
            .description("上下文软输入预算（估算 Token，默认 16000；0 关闭）。优先保留本次触发消息、引用原文和近期完整轮次；模型容量与输出预留仍独立检查"),
        heartbeat: Schema.number().min(1).max(10).default(5).role("slider").step(1).description("每轮回复最多进行几次模型决策（工具执行后继续决策也会计入）"),
        newMessageStrategy: Schema.union([
            Schema.const("skip").description("仅保留历史，跳过本次回复"),
            Schema.const("immediate").description("当前回复结束后处理"),
            Schema.const("deferred").description("当前回复结束并经过安静期后处理"),
        ])
            .default("skip")
            .description("正在回复时如何处理新消息"),
        busyFollowUp: Schema.object({
            draftMode: Schema.union([
                Schema.const("off").description("不提供草稿"),
                Schema.const("full").description("展示未发送的全文和编号"),
                Schema.const("reference").description("仅提供编号和分段数，不重复注入正文"),
            ])
                .default("off")
                .description("仅在发送前或段间复查时生效。允许复用、追加或替换一个分段；只在该次决策中有效。"),
            betweenSegmentsRefresh: Schema.boolean()
                .default(false)
                .description("已确认前段后，原提问者有新补充时允许暂停未发尾段并复查。与首次发送前复查共用每轮一次额度，需有剩余 heartbeat。"),
            afterSendRefresh: Schema.boolean()
                .default(false)
                .description("本会话发送确认后，允许对原提问者的新触发或有效关注补充在同一轮复查。与发送前、段间共用一次额度，不额外启动任务。"),
            beforeSendRefresh: Schema.boolean()
                .default(false)
                .description("当前用户有新补充时，在首次发送前最多复查一次。占用剩余 heartbeat 次数，仅对复查覆盖的本人补充去重；skip 不生效。"),
            dedupeRead: Schema.boolean().default(false).description("同轮有效决策已看到全部待续接触发的正文时，不再补回。看见不代表已经回答。"),
            minMessages: Schema.natural()
                .min(1)
                .max(256)
                .description("忙时消息数门槛（含触发消息）。与权重满足任一即可；已触发的明确 @ 或引用机器人可直接通过。"),
            minWeight: Schema.number().min(0.001).max(1000000).description("忙时消息意愿增量之和的门槛，留空不限制。仅筛选已有触发，不能单独唤醒。"),
            delayMs: Schema.natural().max(86400000).description("回复结束后的合并窗口（毫秒）。留空沿用预设，0 表示不额外等待。"),
            resetOn: Schema.union([
                Schema.const("none").description("固定窗口，合并时不延长"),
                Schema.const("eligible").description("替换为新触发时重置"),
                Schema.const("any").description("任何通过会话限制的用户消息都重置"),
            ]).description("窗口重置条件"),
            priority: Schema.union([
                Schema.const("user").description("用户优先，窗口内暂缓定时任务与后台结果，视为普通防抖"),
                Schema.const("background").description("允许定时任务与后台结果先执行，等待时会话仍视为忙碌"),
            ]).description("合并窗口内的调度顺序"),
            maxWaitSeconds: Schema.natural().min(1).max(86400).description("从最近一次接受触发起的最长等待（秒），包含当前回复用时。超时放弃。"),
            capacity: Schema.natural().min(1).max(4096).description("可同时等待的会话数上限"),
        })
            .collapse()
            .description("忙时续接覆盖项。留空继承所选预设，跳过策略不生效。"),
        pendingTriggerCapacity: Schema.natural()
            .min(1)
            .max(4096)
            .default(256)
            .description("启动与历史清理期间共享的暂存触发数上限。清理期间同一会话仅保留最新普通消息，后台结果单独排队。满额时跳过新增触发。"),
        scheduledQueueCapacity: Schema.number()
            .min(1)
            .max(4096)
            .step(1)
            .default(64)
            .description("每个会话最多排队的定时触发数。超出时拒绝新触发，持久提醒记录失败原因，可手动重试。"),
        deferredQueueCapacity: Schema.number()
            .min(1)
            .max(4096)
            .step(1)
            .default(64)
            .description("延迟处理最多等待的会话数。每个会话合并为一次触发，满额时跳过新会话的延迟回复，保留消息历史。"),
        deferredMaxWaitSeconds: Schema.number()
            .min(1)
            .max(86400)
            .step(1)
            .default(180)
            .description("延迟触发最长等待时间（秒），包含当前回复耗时和安静期。替换为新触发后重新计时，超时放弃补回。"),
        deferredProcessingTime: Schema.number().default(10000).description("延迟处理策略的安静期时间（毫秒），仅 deferred 策略使用"),
    })
        .collapse()
        .description("执行策略"),
    WillingnessConfigSchema.description("响应意愿"),
    VisionConfigSchema.collapse().description("视觉与图片上下文"),
    Schema.object({
        replySuppression: Schema.object({
            defaultDurationSeconds: Schema.number().min(1).default(60).description("回复暂停命令的默认时长（秒），命令参数仅覆盖本次操作"),
        }).description("回复暂停"),
        decisionRecording: Schema.object({
            enabled: Schema.boolean().default(false).description("保存本地决策记录以供离线回放，默认关闭"),
            directory: Schema.string()
                .default("data/yesimbot/decisions")
                .description("记录根目录，相对 Koishi 工作目录，也可使用绝对路径；按插件实例保存，旧共享记录不自动加载"),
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
            .description("系统提示词模板。支持 model.name、model.id、model.group.name，以及 model.group.models 成员区段。"),
        userTemplate: Schema.string()
            .default(UserBaseTemplate)
            .role("textarea", { rows: [2, 4] })
            .description("用户提示词模板"),
        multiModalSystemTemplate: Schema.string()
            .default(MultiModalSystemBaseTemplate)
            .role("textarea", { rows: [2, 4] })
            .description("多模态系统提示词 (用于向模型解释图片占位符)"),
    })
        .collapse()
        .description("提示词模板"),
]);
