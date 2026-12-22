import { Schema } from "koishi";

import { ContextCapacityRow, ContextLimitConfig, contextCapacityRows, parseContextLimit } from "./context-limit";

export function isModelReference(value: unknown): value is { providerName: string; modelId: string } {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const ref = value as Record<string, unknown>;
    return typeof ref.providerName === "string" && !!ref.providerName.trim() && typeof ref.modelId === "string" && !!ref.modelId.trim();
}

/** 模型切换策略 */
export enum ModelSwitchingStrategy {
    Failover = "failover", // 故障转移 (默认)
    RoundRobin = "round-robin", // 轮询
}

/** 内容验证失败时的处理动作 */
export enum ContentFailureAction {
    FailoverToNext = "failover_to_next", // 切换到模型组中的下一可用模型到下一个模型
    AugmentAndRetry = "augment_and_retry", // 增强提示词并在当前模型重试
}

/** 定义超时策略 */
export interface TimeoutPolicy {
    /** 首次响应超时 (秒) */
    firstTokenTimeout?: number;
    /** 总请求超时 (秒) */
    totalTimeout: number;
}

/** 定义重试策略 */
export interface RetryPolicy {
    /** 最大重试次数 (在同一模型上) */
    maxRetries: number;
    /** 内容验证失败时的动作 */
    onContentFailure: ContentFailureAction;
}

/** 定义断路器策略 */
export interface CircuitBreakerPolicy {
    /** 触发断路的连续失败次数 */
    failureThreshold: number;
    /** 断路器开启后的冷却时间 (秒) */
    cooldownSeconds: number;
}

// =================================================================
// 1. 核心与共享类型 (Core & Shared Types)
// =================================================================

/** 定义模型支持的能力 */
export enum ModelAbility {
    Vision = "视觉",
    WebSearch = "网络搜索",
    Reasoning = "推理",
    FunctionCalling = "函数调用",
    Embedding = "嵌入",
    Chat = "对话",
    Evaluation = "评估",
}

/**
 * @enum TaskType
 * @description 定义了系统中的核心AI任务类型，用于类型安全地分配模型组。
 */
export enum TaskType {
    Chat = "chat",
    Embedding = "embed",
    Summarization = "summarize",
    Memory = "memory",
}

/** 描述一个模型在特定提供商中的位置 */
export type ModelDescriptor = {
    providerName: string;
    modelId: string;
};

// =================================================================
// 2. 配置项 - 按UI逻辑分组
// =================================================================

export interface ModelConfig {
    providerName?: string;
    providerProtocol?: string;
    modelId: string;
    abilities: ModelAbility[];
    /** Declared maximum context, scoped to this provider/model. */
    contextLimit?: ContextLimitConfig;
    disableNativeToolCalling?: boolean;
    deferredTools?: string[];
    interactionUpdates?: boolean;
    continuationInstruction?: string;
    experimentProvider?: ProviderType;
    /** Set by native providers that only accept one current user turn. */
    statelessUserInput?: boolean;
    parameters?: {
        temperature?: number;
        topP?: number;
        stream?: boolean;
        custom?: Array<{ key: string; type: "string" | "number" | "boolean" | "object"; value: string }>;
    };
    /** 超时策略 */
    timeoutPolicy?: TimeoutPolicy;
    /** 重试策略 */
    retryPolicy?: RetryPolicy;
    /** 断路器策略 */
    circuitBreakerPolicy?: CircuitBreakerPolicy;
}

// A fresh table row keeps its amount empty until the user supplies a valid capacity.
const contextCapacityRowSchema: Schema<ContextCapacityRow> = Schema.object({
    amount: Schema.number().min(0).required().description("数值"),
    unit: Schema.union(["token", "K", "M"]).default("K").description("单位"),
});

export const ModelConfigSchema: Schema<ModelConfig> = Schema.object({
    modelId: Schema.string().required().description("模型 ID"),
    abilities: Schema.array(
        Schema.union([
            ModelAbility.Chat,
            ModelAbility.Vision,
            ModelAbility.WebSearch,
            ModelAbility.Reasoning,
            ModelAbility.FunctionCalling,
            ModelAbility.Embedding,
            ModelAbility.Evaluation,
        ]),
    )
        .role("checkbox")
        .default([ModelAbility.Chat, ModelAbility.FunctionCalling])
        .description("模型支持的能力"),

    contextLimit: Schema.intersect([
        Schema.object({
            mode: Schema.union([
                Schema.const("unset").description("未填写"),
                Schema.const("custom").description("自定义数值"),
                Schema.const("auto").description("auto（尝试从 API 获取）"),
            ])
                .default("unset")
                .description("最大上下文"),
        }),
        Schema.union([
            Schema.object({ mode: Schema.const("unset").default("unset") }),
            Schema.object({
                mode: Schema.const("custom").required(),
                value: Schema.union([
                    Schema.array(contextCapacityRowSchema)
                        .min(1)
                        .max(1)
                        .role("table")
                        .default([{ unit: "K" }]),
                    Schema.transform(Schema.string(), contextCapacityRows, true),
                ])
                    .required()
                    .description("上下文容量（1K = 1000 token；1M = 1000000 token）"),
            }),
            Schema.object({ mode: Schema.const("auto").required() }),
        ]),
        // Keep capacity validation separate from the visible table fields.
        Schema.transform(Schema.any<ContextLimitConfig>(), parseContextLimit).hidden(),
    ])
        .collapse()
        .description("上下文容量（未填写时保持原行为；auto 获取失败时显示未知）"),
    disableNativeToolCalling: Schema.boolean().default(false).description("对此模型禁用原生工具调用，改用 JSON 动作"),

    parameters: Schema.object({
        temperature: Schema.number().default(0.85).description("采样温度"),
        topP: Schema.number().default(0.95).description("核采样概率"),
        stream: Schema.boolean().default(true).description("流式传输"),
        custom: Schema.array(
            Schema.object({
                key: Schema.string().required(),
                type: Schema.union(["string", "number", "boolean", "object"]).default("string"),
                value: Schema.string().required(),
            }),
        )
            .role("table")
            .description("自定义参数"),
    })
        .collapse()
        .description("生成参数"),

    timeoutPolicy: Schema.object({
        firstTokenTimeout: Schema.number().default(15).description("首字响应超时 (秒)"),
        totalTimeout: Schema.number().default(60).description("总请求超时 (秒)"),
    })
        .collapse()
        .description("超时策略"),

    retryPolicy: Schema.object({
        maxRetries: Schema.number().default(1).description("在切换到下一个模型前，在当前模型上的最大重试次数"),
        onContentFailure: Schema.union([
            Schema.const(ContentFailureAction.FailoverToNext).description("切换到模型组中的下一可用模型"),
            Schema.const(ContentFailureAction.AugmentAndRetry).description("补充纠错提示并重试当前模型"),
        ])
            .default(ContentFailureAction.AugmentAndRetry)
            .description("响应内容无效时的处理方式"),
    })
        .collapse()
        .description("重试策略"),

    circuitBreakerPolicy: Schema.object({
        failureThreshold: Schema.number().default(3).description("连续失败多少次后开启断路器"),
        cooldownSeconds: Schema.number().default(300).description("连续失败后暂停使用该模型的时长（秒）"),
    })
        .collapse()
        .description("断路器策略"),
}).description("单个模型配置");

// Anthropic models have differing sampling constraints; leave sampling unset unless explicitly configured.
const NativeAnthropicModelConfigSchema = Schema.object({
    ...ModelConfigSchema.dict!,
    parameters: Schema.object({
        ...ModelConfigSchema.dict!.parameters.dict!,
        temperature: Schema.number().description("采样温度（可选，请遵循模型限制）"),
        topP: Schema.number().description("核采样概率（可选，请遵循模型限制）"),
    })
        .collapse()
        .description("生成参数"),
}).description("单个模型配置") as Schema<ModelConfig>;

// LM Studio native chat exposes server integrations, not client-owned function tools.
const NativeLMStudioModelConfigSchema = Schema.object({
    ...ModelConfigSchema.dict!,
    abilities: Schema.array(Schema.union(Object.values(ModelAbility)))
        .role("checkbox")
        .default([ModelAbility.Chat])
        .description("模型支持的能力"),
    disableNativeToolCalling: Schema.boolean().default(true).hidden(),
}).description("单个模型配置") as Schema<ModelConfig>;

export function supportsDynamicContext(type: ProviderType | undefined, id: string) {
    return (type === "DeepSeek" && id === "deepseek-flash") || (type === "Google Gemini" && /^gemini-4(?:[.-]|$)/.test(id.replace(/^models\//, "")));
}
export function eligibleForDynamicContext(type: ProviderType | undefined, model: ModelConfig) {
    return (
        !!model?.modelId &&
        supportsDynamicContext(type, model.modelId) &&
        model.abilities?.includes(ModelAbility.Chat) &&
        model.abilities.includes(ModelAbility.FunctionCalling) &&
        !model.disableNativeToolCalling
    );
}
export interface DynamicContextConfig {
    enabled: boolean;
    models: Array<{ model: ModelDescriptor; enabled: boolean }>;
    deepseek?: { deferredTools: string[] };
    gemini?: { continuationInstruction: string };
}

const dynamicContextSchema = Schema.object({
    enabled: Schema.boolean().default(false).description("启用缓存友好的动态上下文管理。关闭后保留下方配置。"),
    models: Schema.array(
        Schema.object({
            model: Schema.dynamic("modelService.dynamicContextModels").required().description("提供商 / 模型"),
            enabled: Schema.boolean().default(false).description("启用"),
        }),
    )
        .role("table")
        .default([])
        .description("仅对表中单独启用的模型生效。请使用原生工具调用。同一提供商和模型重复填写时停用该组合。"),
    deepseek: Schema.object({
        deferredTools: Schema.array(Schema.string())
            .default([])
            .experimental()
            .description(
                "延迟加载的工具名（仅 deepseek-flash 原生工具模式，留空关闭）。启用后使用非流式 Responses API，每次决策最多追加两次工具搜索请求。发送和静默工具始终保留。",
            ),
    }).description("DeepSeek · 延迟加载工具"),
    gemini: Schema.object({
        continuationInstruction: Schema.string().role("textarea").default("").description("首次工具执行后的补充系统指令。留空仅更新工具，不展开占位符。"),
    }).description("Gemini 4 · 对话中途更新指令与工具。使用非流式 Interactions API，Google 会保存交互。插件仅在本轮回复内续接。"),
})
    .experimental()
    .description("缓存友好的动态上下文管理");

const PROVIDERS = {
    TypeSafe: { baseURL: "https://api.typesafe.ai/v1/", link: "https://typesafe.ai/" },
    OpenAI: { baseURL: "https://api.openai.com/v1/", link: "https://platform.openai.com/account/api-keys" },
    "OpenAI Compatible": { baseURL: "https://api.openai.com/v1/", link: "https://platform.openai.com/account/api-keys" },
    Anthropic: { baseURL: "https://api.anthropic.com/v1/", link: "https://console.anthropic.com/settings/keys" },
    Fireworks: { baseURL: "https://api.fireworks.ai/inference/v1/", link: "https://console.fireworks.ai/api-keys" },
    DeepSeek: { baseURL: "https://api.deepseek.com/", link: "https://platform.deepseek.com/api_keys" },
    "Google Gemini": {
        baseURL: "https://generativelanguage.googleapis.com/v1beta/",
        link: "https://aistudio.google.com/app/apikey",
    },
    "LM Studio": { baseURL: "http://localhost:1234/", link: "https://lmstudio.ai/docs/developer/openai-compat" },
    "Workers AI": { baseURL: "https://api.cloudflare.com/client/v4/", link: "https://dash.cloudflare.com/?to=/:account/workers-ai" },
    Zhipu: { baseURL: "https://open.bigmodel.cn/api/paas/v4/", link: "https://open.bigmodel.cn/usercenter/apikeys" },
    "Silicon Flow": { baseURL: "https://api.siliconflow.cn/v1/", link: "https://console.siliconflow.cn/account/key" },
    Qwen: { baseURL: "https://dashscope.aliyuncs.com/api/v1/", link: "https://dashscope.console.aliyun.com/apiKey" },
    Ollama: { baseURL: "http://localhost:11434/", link: "https://ollama.com/" },
    // "Azure OpenAI": {
    //     baseURL: "https://<resource-name>.services.ai.azure.com/models/",
    //     link: "https://oai.azure.com/",
    // },
    Cerebras: { baseURL: "https://api.cerebras.ai/v1/", link: "https://inference-docs.cerebras.ai/api-reference/chat-completions" },
    DeepInfra: { baseURL: "https://api.deepinfra.com/v1/openai/", link: "https://deepinfra.com/dash/api_keys" },
    "Featherless AI": { baseURL: "https://api.featherless.ai/v1/", link: "https://featherless.ai/login" },
    "Fatherless AI": { baseURL: "https://api.featherless.ai/v1/", link: "https://featherless.ai/login" },
    Groq: { baseURL: "https://api.groq.com/openai/v1/", link: "https://console.groq.com/keys" },
    Minimax: { baseURL: "https://api.minimax.cn/v1/", link: "https://platform.minimaxi.com/api-key" },
    "Minimax (International)": { baseURL: "https://api.minimax.io/v1/", link: "https://platform.minimax.io/console/access" },
    Mistral: { baseURL: "https://api.mistral.ai/v1/", link: "https://console.mistral.ai/api-keys/" },
    Moonshot: { baseURL: "https://api.moonshot.cn/v1/", link: "https://platform.moonshot.cn/console/api-keys" },
    Novita: { baseURL: "https://api.novita.ai/v3/openai/", link: "https://novita.ai/get-started" },
    OpenRouter: { baseURL: "https://openrouter.ai/api/v1/", link: "https://openrouter.ai/keys" },
    Perplexity: { baseURL: "https://api.perplexity.ai/", link: "https://www.perplexity.ai/settings/api" },
    Stepfun: { baseURL: "https://api.stepfun.com/v1/", link: "https://platform.stepfun.com/my-keys" },
    "Tencent Hunyuan": { baseURL: "https://api.hunyuan.cloud.tencent.com/v1/", link: "https://console.cloud.tencent.com/hunyuan/start" },
    "Together AI": { baseURL: "https://api.together.xyz/v1/", link: "https://api.together.ai/settings/api-keys" },
    "XAI (Grok)": { baseURL: "https://api.x.ai/v1/", link: "https://docs.x.ai/docs/overview" },
} as const;

export const PROVIDER_TYPES = Object.keys(PROVIDERS) as ProviderType[];

export type ProviderType = keyof typeof PROVIDERS;

const DEFAULT_PROVIDER_TYPE: ProviderType = "OpenAI";

export type ProviderProtocol =
    | "chat-completions"
    | "gemini-native"
    | "anthropic-native"
    | "ollama-native"
    | "qwen-native"
    | "workers-native"
    | "lmstudio-native";

/** Provider type owns the wire protocol. Some official vendor APIs already use Chat Completions. */
export function getProviderProtocol(type: ProviderType): ProviderProtocol {
    if (type === "Google Gemini") return "gemini-native";
    if (type === "Anthropic") return "anthropic-native";
    if (type === "Ollama") return "ollama-native";
    if (type === "Qwen") return "qwen-native";
    if (type === "Workers AI") return "workers-native";
    if (type === "LM Studio") return "lmstudio-native";
    return "chat-completions";
}

export function getProviderBaseURL(config: Pick<ProviderConfig, "type" | "baseURL" | "accountId">): string {
    if (config.type === "Workers AI") {
        if (!config.accountId || !/^[a-zA-Z0-9_-]+$/.test(config.accountId)) throw new Error("Workers AI 需要有效的 Cloudflare 账户 ID");
        return `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/ai/`;
    }
    return config.baseURL ?? PROVIDERS[config.type]?.baseURL;
}

export interface ProviderConfig {
    name: string;
    type: ProviderType;
    baseURL?: string;
    accountId?: string;
    apiKey: string;
    proxy?: string;
    models: ModelConfig[];
}

export const ProviderConfigSchema: Schema<ProviderConfig> = Schema.intersect([
    // Adapt saved defaults before resolving the visible fields; keep their console schema unchanged.
    Schema.transform(Schema.any<ProviderConfig>(), (config) => {
        // Console validation reconstructs this callback without module scope.
        const roots: Record<string, [string, string]> = {
            "Google Gemini": ["https://generativelanguage.googleapis.com/v1beta/openai/", "https://generativelanguage.googleapis.com/v1beta/"],
            Qwen: ["https://dashscope.aliyuncs.com/compatible-mode/v1/", "https://dashscope.aliyuncs.com/api/v1/"],
            Ollama: ["http://localhost:11434/v1/", "http://localhost:11434/"],
        };
        const migration = roots[config?.type];
        if (migration && typeof config.baseURL === "string" && config.baseURL.replace(/\/?$/, "/") === migration[0]) {
            config.baseURL = migration[1];
        }
        return {};
    }).hidden(),
    Schema.object({
        name: Schema.string().required().description("提供商名称"),
        type: Schema.union(PROVIDER_TYPES.map((type) => Schema.const(type).description(type === "Fatherless AI" ? "Featherless AI（旧配置名称）" : type)))
            .default(DEFAULT_PROVIDER_TYPE)
            .description("提供商类型"),
    }),
    Schema.union(
        PROVIDER_TYPES.map((type) => {
            return Schema.object({
                // Provider type determines the wire protocol; compatible gateways use OpenAI Compatible.
                type: type === DEFAULT_PROVIDER_TYPE ? Schema.const(type) : Schema.const(type).required(),
                ...(type === "Workers AI"
                    ? {
                          accountId: Schema.string()
                              .pattern(/^[a-zA-Z0-9_-]+$/)
                              .required()
                              .description("Cloudflare 账户 ID"),
                      }
                    : {
                          baseURL: Schema.string()
                              .default(PROVIDERS[type].baseURL)
                              .role("link")
                              .description(
                                  ["Google Gemini", "Anthropic", "Qwen", "Ollama", "LM Studio"].includes(type)
                                      ? "原生 API 根地址（兼容服务请选择 OpenAI Compatible）"
                                      : "提供商的 API 地址",
                              ),
                      }),
                apiKey: Schema.string()
                    .role("secret")
                    .description(`提供商的 API 密钥${PROVIDERS[type].link ? ` (获取地址 - ${PROVIDERS[type].link})` : ""}`),
                proxy: Schema.string().description("代理地址"),
                models: Schema.array(
                    type === "Anthropic" ? NativeAnthropicModelConfigSchema : type === "LM Studio" ? NativeLMStudioModelConfigSchema : ModelConfigSchema,
                )
                    .required()
                    .description("模型列表"),
            });
        }),
    ),
])
    .collapse()
    .description("提供商配置");

export interface ModelServiceConfig {
    dynamicContext?: DynamicContextConfig;
    providers: ProviderConfig[];
    modelGroups: Array<{ name: string; models: ModelDescriptor[]; strategy: ModelSwitchingStrategy }>;
    task: {
        [TaskType.Chat]: string;
        [TaskType.Embedding]: string;
    };
}

export const ModelServiceConfigSchema: Schema<ModelServiceConfig> = Schema.object({
    dynamicContext: dynamicContextSchema,
    providers: Schema.array(ProviderConfigSchema).description("模型提供商，配置 API 地址、密钥和可用模型"),
    modelGroups: Schema.array(
        Schema.object({
            name: Schema.string().required().description("模型组名称"),
            strategy: Schema.union([
                Schema.const(ModelSwitchingStrategy.Failover).description("故障转移"),
                Schema.const(ModelSwitchingStrategy.RoundRobin).description("轮询/负载均衡"),
            ])
                .default(ModelSwitchingStrategy.Failover)
                .description("模型切换策略"),
            models: Schema.array(Schema.dynamic("modelService.selectableModels")).required().description("此模型组包含的模型"),
        })
            .collapse()
            .description("模型组"),
    )
        .role("yib-model-groups")
        .description("模型组，用于故障转移或分类。修改提供商或模型后，先启动/重载插件以更新可选模型"),
    task: Schema.object({
        [TaskType.Chat]: Schema.dynamic("modelService.availableGroups").description("聊天任务使用的模型组"),
        [TaskType.Embedding]: Schema.dynamic("modelService.availableGroups").description("语义记忆生成文本嵌入（Embedding）时使用的模型组"),
    }).description("任务与模型组映射"),
});
