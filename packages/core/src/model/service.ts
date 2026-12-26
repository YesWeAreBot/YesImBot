import { GenerateTextResult } from "@xsai/generate-text";
import { Context, Logger, Schema } from "koishi";

import { Config } from "../config";
import { ContextBudgetError } from "../contracts/context-budget";
import type { LoggerService } from "../logger";
import { recordConversationReport } from "../logger/conversation-report";
import { systemPromptRenderers } from "../prompt/model-prompt";
import { AppError, ErrorDefinitions } from "../shared/errors";
import { YesImBotService } from "../shared/service";
import { isNotEmpty } from "../shared/utils";
import { BaseModel, formatModelIdentity } from "./base-model";
import { ChatRequestOptions, IChatModel, resolveChatUseStream } from "./chat-model";
import {
    eligibleForDynamicContext,
    isModelReference,
    CircuitBreakerPolicy,
    ContentFailureAction,
    ModelAbility,
    ModelDescriptor,
    ModelSwitchingStrategy,
    TaskType,
} from "./config";
import { ContextLimitResult } from "./context-limit";
import { IEmbedModel } from "./embed-model";
import { EvaluationModel } from "./evaluation-model";
import { ProviderFactoryRegistry } from "./factories";
import { sanitizeCrossProtocolToolHistory } from "./native/shared";
import { ProviderInstance } from "./provider-instance";
import { getUsageLedger, normalizeUsage, UsageScope, withUsageScope } from "./usage";
import { bindUsageOwner } from "./usage-owner";

const withoutImages = (request: ChatRequestOptions): ChatRequestOptions => ({
    ...request,
    messages: request.messages.map((message) => {
        if (!Array.isArray(message.content) || !message.content.some((part) => part.type === "image_url")) return message;
        const content = message.content.filter((part) => part.type !== "image_url");
        return { ...message, content: content.length ? content : "[图片：当前模型不支持识图]" } as typeof message;
    }),
});

enum CircuitBreakerState {
    CLOSED, // 允许请求
    OPEN, // 阻止请求
    HALF_OPEN, // 允许一次探测请求
}

class CircuitBreaker {
    private state = CircuitBreakerState.CLOSED;
    private failureCount = 0;
    private lastFailureTime: number = 0;
    private generation = 0;
    private probeInFlight = false;
    private readonly logger: Logger;

    constructor(
        private readonly policy: CircuitBreakerPolicy,
        parentLogger: Logger,
        private readonly modelId: string,
    ) {
        this.logger = parentLogger.extend(`[断路器][${modelId}]`);
    }

    /** 同步申请请求资格，半开时最多允许一个探测请求 */
    public tryAcquire(): number | undefined {
        if (this.state === CircuitBreakerState.OPEN) {
            const now = Date.now();
            if (now - this.lastFailureTime > this.policy.cooldownSeconds * 1000) {
                this.state = CircuitBreakerState.HALF_OPEN;
                this.logger.info(`状态变更: OPEN -> HALF_OPEN (冷却期结束，准备探测)`);
            } else {
                return undefined; // 仍然在冷却期，保持打开
            }
        }
        if (this.state === CircuitBreakerState.HALF_OPEN) {
            if (this.probeInFlight) return undefined;
            this.probeInFlight = true;
        }
        return this.generation;
    }

    /** 取消等异常退出时释放探测资格，不记为提供商失败 */
    public release(generation: number): void {
        if (generation === this.generation) this.probeInFlight = false;
    }

    /** 记录一次成功调用 */
    public recordSuccess(generation: number): void {
        if (generation !== this.generation) return;
        if (this.state !== CircuitBreakerState.CLOSED) {
            this.logger.success(`状态变更: -> CLOSED (探测成功，恢复服务)`);
            this.generation++;
        }
        this.state = CircuitBreakerState.CLOSED;
        this.failureCount = 0;
        this.probeInFlight = false;
    }

    /** 记录一次失败调用 */
    public recordFailure(generation: number): void {
        if (generation !== this.generation) return;
        this.failureCount++;
        this.lastFailureTime = Date.now();

        if (this.state === CircuitBreakerState.HALF_OPEN) {
            this.state = CircuitBreakerState.OPEN;
            this.generation++;
            this.probeInFlight = false;
            this.logger.warn(`状态变更: HALF_OPEN -> OPEN (探测失败，重新开启断路器)`);
        } else if (this.failureCount >= this.policy.failureThreshold) {
            if (this.state !== CircuitBreakerState.OPEN) {
                this.state = CircuitBreakerState.OPEN;
                this.generation++;
                this.logger.warn(`状态变更: -> OPEN (达到失败阈值 ${this.policy.failureThreshold})`);
            }
        }
    }
}

export class ModelService extends YesImBotService<Config> {
    private readonly providerInstances = new Map<string, ProviderInstance>();
    private readonly chatGroupSwitchers = new Map<string, ChatModelSwitcher>();
    private readonly chatModelSwitchers = new Map<string, { model: IChatModel; switcher: ChatModelSwitcher }>();
    private resolvedTasks = new Map<string, string | undefined>();
    private logger: Logger;
    public readonly usageOwner: { context: Context };
    public readonly initializationError?: Error;

    public get hasFatalConfigError(): boolean {
        return !!this.initializationError && (this.config.providers?.length ?? 0) > 0;
    }

    constructor(
        ctx: Context,
        config: Config,
        private readonly logging: LoggerService,
    ) {
        super(ctx, config);
        this.usageOwner = { context: ctx };
        bindUsageOwner(ctx, this.usageOwner);
        this.logger = logging.getLogger("[模型服务]");

        try {
            this.validateConfig();
            this.initializeProviders();
            this.registerSchemas();
        } catch (error) {
            this.initializationError = error instanceof Error ? error : new Error(String(error));
            this.logger.error(`模型服务初始化失败 | ${this.initializationError.message}`);
            ctx.notifier.create({ type: "danger", content: `模型服务初始化失败 | ${this.initializationError.message}` });
        }
    }

    private initializeProviders(): void {
        let totalModels = 0;
        for (const providerConfig of this.config.providers) {
            const providerId = `${providerConfig.name} (${providerConfig.type})`;

            const factory = ProviderFactoryRegistry.get(providerConfig.type);
            if (!factory) {
                this.logger.error(`提供商类型不受支持 · ${providerId}`);
                continue;
            }

            try {
                const client = factory.createClient(providerConfig);
                const instance = new ProviderInstance(this.ctx, providerConfig, client, this.logging, this.usageOwner, this.config.dynamicContext);
                this.providerInstances.set(instance.name, instance);
                totalModels += providerConfig.models.length;
                this.logger.debug(`提供商就绪 · ${providerId} · ${providerConfig.models.length} 个模型`);
            } catch (error) {
                this.logger.error(`提供商初始化失败 · ${providerId} · ${error.message}`);
            }
        }
        this.logger.info(`模型提供商就绪 · ${this.providerInstances.size} 个提供商 / ${totalModels} 个模型`);
    }

    public withUsageScope<T>(scope: UsageScope, callback: () => T): T {
        // An external worker declares its own source, independently of its triggering chat.
        return withUsageScope(scope, callback, false);
    }

    public getContextLimit(providerName: string, modelId: string): Promise<ContextLimitResult> {
        const provider = this.providerInstances.get(providerName);
        return provider ? provider.getContextLimit(modelId) : Promise.resolve({ mode: "unset", status: "unknown", reason: "未找到提供商" });
    }

    public peekContextLimit(providerName: string, modelId: string): ContextLimitResult {
        return this.providerInstances.get(providerName)?.peekContextLimit(modelId) ?? { mode: "unset", status: "unknown", reason: "未找到提供商" };
    }

    public getEvaluationModel(providerName: string, modelId: string): EvaluationModel | null {
        return this.providerInstances.get(providerName)?.getEvaluationModel(modelId) ?? null;
    }

    public getChatModel(providerName: string, modelId: string): IChatModel | null {
        const instance = this.providerInstances.get(providerName);
        return instance ? instance.getChatModel(modelId) : null;
    }

    /** Fixed selection with the same cancellation, timeout, retry and breaker policy as groups. */
    public useChatModel(providerName: string, modelId: string): IChatModel | null {
        const key = JSON.stringify([providerName, modelId]);
        let entry = this.chatModelSwitchers.get(key);
        if (!entry) {
            const model = this.getChatModel(providerName, modelId);
            if (!model) return null;
            const switcher = new ChatModelSwitcher(
                this.ctx,
                { name: `${providerName}/${modelId}`, models: [{ providerName, modelId }] },
                () => model,
                this.logging,
            );
            entry = { model, switcher };
            this.chatModelSwitchers.set(key, entry);
        } else if (!this.providerInstances.has(providerName)) {
            this.chatModelSwitchers.delete(key);
            return null;
        }
        const { model, switcher } = entry;
        return new Proxy(model, {
            get(target, prop) {
                if (prop === "chat") return switcher.chat.bind(switcher);
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }

    public getEmbedModel(providerName: string, modelId: string): IEmbedModel | null {
        const instance = this.providerInstances.get(providerName);
        return instance ? instance.getEmbedModel(modelId) : null;
    }

    /** 返回按模型组名托管的 ChatModelSwitcher，共享轮转游标与断路器状态。 */
    public useChatGroup(name: string): ChatModelSwitcher | undefined {
        const groupName = this.resolveGroupName(name);
        if (!groupName) return undefined;

        const cached = this.chatGroupSwitchers.get(groupName);
        if (cached) return cached;

        const group = this.config.modelGroups.find((g) => g?.name === groupName);
        if (!group) {
            this.logger.warn(`查找模型组失败 | 组名不存在: ${groupName}`);
            return undefined;
        }
        try {
            const switcher = new ChatModelSwitcher(this.ctx, group, this.getChatModel.bind(this), this.logging);
            this.chatGroupSwitchers.set(groupName, switcher);
            return switcher;
        } catch (error) {
            this.logger.error(`创建模型组 "${groupName}" 失败 | ${error.message}`);
            return undefined;
        }
    }

    /**
     * 验证是否有无效配置
     * 1. 至少有一个 Provider
     * 2. 每个 Provider 至少有一个模型
     * 3. 每个模型组至少有一个模型，且模型存在于已启用的 Provider 中
     * 4. 为核心任务分配的模型组存在
     */
    private validateConfig(): void {
        let modified = false;
        // this.logger.debug("开始验证服务配置");
        if (!this.config.providers || this.config.providers.length === 0) {
            throw new AppError(ErrorDefinitions.CONFIG.INVALID, {
                args: ["至少需要配置一个提供商"],
            });
        }

        const providerNames = new Set<string>();
        for (const [index, provider] of this.config.providers.entries()) {
            if (!provider || typeof provider.name !== "string" || !provider.name.trim() || !Array.isArray(provider.models) || !provider.models.length) {
                throw new AppError(ErrorDefinitions.CONFIG.INVALID, { args: [`providers[${index}] 缺少提供商名称或模型列表`] });
            }
            if (providerNames.has(provider.name)) {
                throw new AppError(ErrorDefinitions.CONFIG.INVALID, { args: [`提供商名称重复: ${provider.name}`] });
            }
            providerNames.add(provider.name);
            for (const [modelIndex, model] of provider.models.entries()) {
                if (!model || typeof model.modelId !== "string" || !model.modelId.trim()) {
                    throw new AppError(ErrorDefinitions.CONFIG.INVALID, { args: [`providers[${index}].models[${modelIndex}].modelId 缺少有效的模型 ID`] });
                }
            }
        }

        if (this.config.modelGroups.length === 0) {
            const defaultGroup = {
                name: "default",
                models: this.config.providers.map((p) => p.models.map((m) => ({ providerName: p.name, modelId: m.modelId }))).flat(),
                strategy: ModelSwitchingStrategy.Failover,
            };
            this.config.modelGroups.push(defaultGroup);
            modified = true;
        }

        const names = new Set<string>();
        for (const [index, group] of this.config.modelGroups.entries()) {
            if (!group || typeof group.name !== "string" || !group.name.trim() || !Array.isArray(group.models) || !group.models.length) {
                throw new AppError(ErrorDefinitions.CONFIG.INVALID, { args: [`modelGroups[${index}] 缺少名称或有效模型列表`] });
            }
            if (names.has(group.name)) throw new AppError(ErrorDefinitions.CONFIG.INVALID, { args: [`模型组名称重复: ${group.name}`] });
            names.add(group.name);
            for (const [modelIndex, ref] of group.models.entries()) {
                if (!isModelReference(ref)) this.logger.warn(`忽略无效的模型引用：modelGroups[${index}].models[${modelIndex}]`);
            }
        }

        const defaultGroup = this.config.modelGroups.find((g) => g.models.length > 0);

        const supportsEmbedding = (group: NonNullable<typeof defaultGroup>) =>
            group.models.some((descriptor) => {
                if (!isModelReference(descriptor)) return false;
                const provider = this.config.providers.find((p) => p.name === descriptor.providerName);
                const model = provider?.models.find((m) => m.modelId === descriptor.modelId);
                if (!provider || !model?.abilities?.includes(ModelAbility.Embedding)) return false;
                try {
                    return !!ProviderFactoryRegistry.get(provider.type)?.createClient(provider).embed;
                } catch {
                    return false;
                }
            });
        (this.resolvedTasks ??= new Map()).clear();
        for (const task of new Set([...Object.keys(this.config.task), TaskType.Chat, TaskType.Embedding])) {
            const groupName = (this.config.task as Record<string, string | undefined>)[task];
            const selected = this.config.modelGroups.find((group) => group.name === groupName);
            if (task === TaskType.Embedding) {
                if (selected && supportsEmbedding(selected)) {
                    this.resolvedTasks.set(task, selected.name);
                    continue;
                }
                const fallback = this.config.modelGroups.find(supportsEmbedding);
                if (fallback) {
                    this.resolvedTasks.set(task, fallback.name);
                    this.logger.warn(`嵌入任务配置不可用，已改用具备嵌入能力的模型组 ${fallback.name}`);
                } else {
                    this.resolvedTasks.set(task, undefined);
                    if (groupName !== undefined) {
                        this.logger.warn(`嵌入任务的模型组 ${groupName} 不可用 · 已在运行期忽略该任务分配`);
                    }
                }
            } else if (!selected) {
                this.resolvedTasks.set(task, defaultGroup!.name);
                this.logger.warn(`配置错误: 为任务 ${task} 分配的模型组 ${groupName} 不存在，已在运行期回退到默认组 ${defaultGroup!.name}`);
            } else {
                this.resolvedTasks.set(task, selected.name);
            }
        }
        if (modified) {
            this.ctx.scope.update(this.config);
        }
    }

    private registerSchemas() {
        this.ctx.schema.set(
            "modelService.evaluationModels",
            Schema.union([
                ...this.config.providers.flatMap((p) =>
                    p.models
                        .filter((m) => m.abilities?.includes(ModelAbility.Evaluation))
                        .map((m) => Schema.const({ providerName: p.name, modelId: m.modelId }).description(`${p.name} / ${m.modelId}`)),
                ),
                Schema.object({ providerName: Schema.string(), modelId: Schema.string() }).description("自定义评估模型"),
            ]).default({ providerName: "", modelId: "" }),
        );
        const models = this.config.providers.map((p) => p.models.map((m) => ({ providerName: p.name, modelId: m.modelId }))).flat();

        const eligible = this.config.providers.flatMap((p) =>
            p.models
                .filter((m) => eligibleForDynamicContext(p.type, m))
                .map((m) => Schema.const({ providerName: p.name, modelId: m.modelId }).description(p.name + " / " + m.modelId)),
        );
        this.ctx.schema.set(
            "modelService.dynamicContextModels",
            Schema.union([
                Schema.const({ providerName: "", modelId: "" }).description(
                    eligible.length ? "请选择模型" : "请先配置支持原生工具的 DeepSeek Flash 或 Gemini 4 并重载",
                ),
                ...eligible,
            ]).default({ providerName: "", modelId: "" }),
        );
        const selectableModels = models
            .filter((m) => isNotEmpty(m.modelId) && isNotEmpty(m.providerName))
            .map((m) => {
                /* prettier-ignore */
                return Schema.const({ providerName: m.providerName, modelId: m.modelId }).description(`${m.providerName} - ${m.modelId}`);
            });
        this.ctx.schema.set(
            "modelService.selectableModels",
            Schema.union([
                ...selectableModels,
                Schema.object({
                    providerName: Schema.string().required().description("提供商名称"),
                    modelId: Schema.string().required().description("模型ID"),
                })
                    .role("table")
                    .description("自定义模型"),
            ]).default({ providerName: "", modelId: "" }),
        );

        this.ctx.schema.set(
            "modelService.availableGroups",
            Schema.union([
                ...this.config.modelGroups.map((group) => {
                    return Schema.const(group.name).description(group.name);
                }),
                Schema.string().description("自定义模型组"),
            ]).default("default"),
        );
    }

    public async start(): Promise<void> {
        await getUsageLedger(this.ctx, this.usageOwner).ready();
        for (const provider of this.config.providers) {
            for (const model of provider.models) {
                if (model.contextLimit?.mode === "auto") void this.getContextLimit(provider.name, model.modelId).catch(() => {});
            }
        }
    }

    public useEmbeddingGroup(name: string): ModelSwitcher<IEmbedModel> | undefined {
        if (
            name === TaskType.Embedding &&
            !this.resolvedTasks?.get(name) &&
            !this.config.task[name] &&
            !this.config.modelGroups.some((group) => group?.name === name)
        )
            return undefined;
        const groupName = this.resolveGroupName(name);
        if (!groupName) return undefined; // resolveGroupName 内部会记录日志

        const group = this.config.modelGroups.find((g) => g?.name === groupName);
        if (!group) {
            this.logger.warn(`查找模型组失败 | 组名不存在: ${groupName}`);
            return undefined;
        }
        try {
            // 直接创建 ModelSwitcher<IEmbedModel> 实例
            return new ModelSwitcher<IEmbedModel>(this.ctx, group, this.getEmbedModel.bind(this), this.logging);
        } catch (error) {
            this.logger.error(`创建模型组 "${groupName}" 失败 | ${error.message}`);
            return undefined;
        }
    }

    private resolveGroupName(name: string): string | undefined {
        if (this.resolvedTasks?.has(name)) return this.resolvedTasks.get(name);
        if (Object.hasOwn(this.config.task, name) && (this.config.task as Record<string, string>)[name]) {
            return (this.config.task as Record<string, string>)[name];
        }
        if (this.config.modelGroups.some((group) => group?.name === name)) return name;

        this.logger.warn(`[切换器] ⚠ 无效的任务或模型组名称 | 名称: ${String(name)}`);
        return undefined;
    }
}

// --- 新增: 请求执行器 (RequestExecutor) ---
// 职责：封装单次请求的全部执行逻辑，包括重试、超时、断路器检查和故障转移。
function describePromptModel(groupName: string, members: readonly IChatModel[], model: IChatModel) {
    return {
        name: model.id,
        id: model.id,
        group: { name: groupName, models: members.map((member) => ({ name: member.id, id: member.id, selected: member === model })) },
    };
}

function decideRequestRetry(error: AppError | undefined, attempt: number, maxRetries: number) {
    const status = error?.context?.httpStatus;
    const permanent = typeof status === "number" && status >= 400 && status < 500 && ![408, 425, 429].includes(status);
    if (permanent || (error && ["invalid_input", "configuration", "permission_denied", "not_found", "conflict", "source_invalid"].includes(error.category)))
        return { reason: "deterministic", message: "确定性请求错误，不重复发送相同请求" } as const;
    if (attempt >= maxRetries) return { reason: "exhausted", message: "重试次数已耗尽" } as const;
    const hint = status === 429 || status === 503 ? error?.context?.retryAfterMs : undefined;
    if (typeof hint === "number" && hint > 300_000) return { reason: "retry_after_limit", message: "Retry-After 超过最大等待时间 300000ms" } as const;
    const delayMs = Math.max(500 * (attempt + 1), typeof hint === "number" && Number.isFinite(hint) ? hint : 0);
    return { reason: "retry", delayMs } as const;
}

type AttemptResult = { success: true; data: GenerateTextResult } | { success: false; error: Error; providerFailure?: boolean };

class RequestExecutor {
    private readonly logger: Logger;
    private attempts = 0;
    private readonly accumulatedErrors: Array<{ providerName?: string; modelId: string; error: Error }> = [];

    constructor(
        ctx: Context,
        private readonly groupName: string,
        private readonly candidateModels: IChatModel[],
        private readonly circuitBreakers: Map<BaseModel, CircuitBreaker>,
        logging: LoggerService,
    ) {
        this.logger = logging.getLogger(`[请求执行器][${groupName}]`);
    }

    public async execute(
        options: ChatRequestOptions,
        onFirstAttempt?: (model: IChatModel) => void,
        groupMembers = this.candidateModels,
    ): Promise<GenerateTextResult> {
        let unavailable = 0;
        for (const model of this.candidateModels) {
            options.abortSignal?.throwIfAborted();
            const breaker = this.circuitBreakers.get(model);
            const generation = breaker?.tryAcquire();
            if (breaker && generation === undefined) {
                unavailable++;
                this.logger.debug(`模型 ${formatModelIdentity({ ...model.config, modelId: model.id })} · 熔断或已有恢复探测 · 已跳过`);
                continue;
            }
            let result: AttemptResult;
            try {
                // Advance selection once, after atomic breaker admission and before any asynchronous model work.
                onFirstAttempt?.(model);
                onFirstAttempt = undefined;

                // 执行单个模型的请求尝试（包含内部重试）
                const fallback = model.config.disableNativeToolCalling ? options.nativeToolCallingFallback : undefined;
                const modelOptions = fallback
                    ? {
                          ...fallback,
                          abortSignal:
                              options.abortSignal && fallback.abortSignal
                                  ? AbortSignal.any([options.abortSignal, fallback.abortSignal])
                                  : (options.abortSignal ?? fallback.abortSignal),
                      }
                    : options;
                const originalMessages = JSON.parse(JSON.stringify(modelOptions.messages)) as ChatRequestOptions["messages"];
                for (const [index, message] of modelOptions.messages.entries()) {
                    const render = systemPromptRenderers.get(message);
                    if (!render) continue;
                    originalMessages[index].content = render(describePromptModel(this.groupName, groupMembers, model));
                }
                const sanitizedMessages = sanitizeCrossProtocolToolHistory(
                    originalMessages as any[],
                    model.config.providerProtocol ?? "chat-completions",
                ) as ChatRequestOptions["messages"];
                result = await this.tryRequestWithModel(model, modelOptions, sanitizedMessages);
                options.abortSignal?.throwIfAborted();
            } catch (error) {
                breaker?.release(generation!);
                throw error;
            }

            // 如果成功，立即返回
            if (result.success === true) {
                breaker?.recordSuccess(generation!);
                return result.data;
            } else {
                // 如果失败，记录错误并继续尝试下一个模型（故障转移）
                if (result.providerFailure === false) breaker?.release(generation!);
                else breaker?.recordFailure(generation!);
                this.accumulatedErrors.push({ providerName: model.config.providerName, modelId: model.id, error: result.error });
                this.logger.info(`[故障转移] 模型 ${formatModelIdentity({ ...model.config, modelId: model.id })} 已放弃，检查下一个候选模型`);
            }
        }

        // 所有模型都尝试失败后
        this.logger.error(`模型组请求失败 · 模型调用 ${this.attempts} 次 · 候选 ${this.candidateModels.length} 个 · 熔断或探测中跳过 ${unavailable} 个`);
        const individualErrors = this.accumulatedErrors.map((e) => e.error);
        throw new AppError(ErrorDefinitions.MODEL.ALL_FAILED_IN_GROUP, {
            args: [this.groupName],

            cause: new AggregateError(individualErrors, "所有模型均失败"),
            context: {
                failedModels: this.accumulatedErrors.map((e) => ({ providerName: e.providerName, modelId: e.modelId, errorCode: (e.error as AppError).code })),
                accumulatedErrors: this.accumulatedErrors,
            },
        });
    }

    // Give cooperative clients one event-loop turn to attach stream diagnostics.
    // A client ignoring AbortSignal must not hold the channel lock indefinitely.
    private async invoke(model: IChatModel, options: ChatRequestOptions, signal: AbortSignal): Promise<GenerateTextResult> {
        signal.throwIfAborted();
        let pending: ReturnType<typeof setImmediate> | undefined;
        let onAbort!: () => void;
        const stopped = new Promise<never>((_, reject) => {
            onAbort = () => {
                pending = setImmediate(() => reject(signal.reason));
            };
            signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
            const result = await Promise.race([model.chat(options), stopped]);
            signal.throwIfAborted();
            return result;
        } finally {
            signal.removeEventListener("abort", onAbort);
            if (pending) clearImmediate(pending);
        }
    }

    private async waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                reject(signal?.reason);
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
            }, delayMs);
            signal?.addEventListener("abort", onAbort, { once: true });
        });
    }

    private async tryRequestWithModel(
        model: IChatModel,
        options: ChatRequestOptions,
        originalMessages: ChatRequestOptions["messages"],
    ): Promise<AttemptResult> {
        const retryPolicy = model.config.retryPolicy ?? {
            maxRetries: 0,
            onContentFailure: ContentFailureAction.FailoverToNext,
        };
        const timeoutPolicy = model.config.timeoutPolicy ?? { totalTimeout: 90 };
        // 每个模型使用独立的请求副本，修复消息仅用于当前模型，不修改调用方选项。
        options = { ...options, messages: originalMessages };

        for (let attempt = 0; attempt <= retryPolicy.maxRetries; attempt++) {
            options.abortSignal?.throwIfAborted();
            const attemptLogger = this.logger.extend(
                `${formatModelIdentity({ ...model.config, modelId: model.id })} [尝试 ${attempt + 1}/${retryPolicy.maxRetries + 1}]`,
            );
            const controller = new AbortController();
            const startedAt = Date.now();
            attemptLogger.debug(`开始请求 | 首字超时: ${timeoutPolicy.firstTokenTimeout ?? "未配置"}s | 总超时: ${timeoutPolicy.totalTimeout}s`);

            const useStream = resolveChatUseStream(model.config, options);
            const firstTokenTimeoutId =
                useStream && timeoutPolicy.firstTokenTimeout !== undefined
                    ? setTimeout(() => {
                          const timeoutError = new Error(`First token not received within ${timeoutPolicy.firstTokenTimeout}s`);
                          timeoutError.name = "TimeoutError";
                          (timeoutError as unknown as Record<string, unknown>)["duration"] = timeoutPolicy.firstTokenTimeout;
                          controller.abort(timeoutError);
                      }, timeoutPolicy.firstTokenTimeout * 1000)
                    : undefined;

            const timeoutId = setTimeout(() => {
                const timeoutError = new Error(`Request timed out after ${timeoutPolicy.totalTimeout}s`);
                timeoutError.name = "TimeoutError";
                (timeoutError as unknown as Record<string, unknown>)["duration"] = timeoutPolicy.totalTimeout;
                controller.abort(timeoutError);
            }, timeoutPolicy.totalTimeout! * 1000);

            const options_copy = { ...options };

            options_copy.abortSignal = options.abortSignal ? AbortSignal.any([controller.signal, options.abortSignal]) : controller.signal;

            let streamStarted = false;
            options_copy.onStreamStart = () => {
                if (streamStarted || options_copy.abortSignal?.aborted) return;
                streamStarted = true;
                clearTimeout(firstTokenTimeoutId);
                options.onStreamStart?.();
            };

            try {
                //attemptLogger.info("发送请求...");
                this.attempts++;
                const result = await this.invoke(model, options_copy, options_copy.abortSignal);
                clearTimeout(timeoutId);
                clearTimeout(firstTokenTimeoutId);
                const usage = normalizeUsage(result.usage);
                attemptLogger.info(
                    `模型请求成功 | 耗时: ${Date.now() - startedAt}ms | Tokens: ${usage.total ?? "未知"} (输入: ${usage.in ?? "未知"}, 输出: ${usage.out ?? "未知"}, 缓存读: ${usage.cr ?? "未知"}, 缓存写: ${usage.cw ?? "未知"}) | 结束原因: ${result.finishReason ?? "未知"}`,
                );
                return { success: true, data: result };
            } catch (error) {
                clearTimeout(timeoutId);
                clearTimeout(firstTokenTimeoutId);
                options.abortSignal?.throwIfAborted();
                const reason = controller.signal.reason;
                error =
                    controller.signal.aborted && !(error instanceof AppError && error.code === ErrorDefinitions.LLM.TIMEOUT.code)
                        ? new AppError(ErrorDefinitions.LLM.TIMEOUT, {
                              args: [reason.duration],
                              cause: reason,
                              context: { timeoutSeconds: reason.duration, model: model.id },
                          })
                        : error instanceof Error
                          ? error
                          : new Error("模型请求抛出非 Error 异常", { cause: error });
                // Local capacity rejection is candidate-specific, not a provider outage.
                if (error instanceof ContextBudgetError) {
                    attemptLogger.info("上下文超过当前模型容量，直接尝试下一个候选模型");
                    return { success: false, error, providerFailure: false };
                }

                const appError = error instanceof AppError ? error : undefined;
                attemptLogger.debug(
                    `请求失败详情 | 耗时: ${Date.now() - startedAt}ms | 错误码: ${appError?.code ?? "未知"} | HTTP: ${appError?.context?.httpStatus ?? "未知"} | 原因类型: ${(error as Error)?.cause instanceof Error ? ((error as Error).cause as Error).name : ((error as Error)?.name ?? "未知")}`,
                );

                // 内容验证失败的特定处理
                if (error instanceof AppError && error.code === ErrorDefinitions.LLM.OUTPUT_PARSING_FAILED.code) {
                    const willRetry = retryPolicy.onContentFailure === ContentFailureAction.AugmentAndRetry && attempt < retryPolicy.maxRetries;
                    recordConversationReport("model.validation_failed", {
                        provider: model.config.providerName,
                        model: model.id,
                        attempt: attempt + 1,
                        details: error.context?.details,
                        willRetry,
                    });
                    if (willRetry) {
                        const rawResponse = error.context?.rawResponse;
                        const failedOutput = typeof rawResponse === "string" ? rawResponse.slice(0, 8000) : "";
                        attemptLogger.warn("内容校验失败，保留原上下文并请求纠正；无效响应未执行工具");
                        options.messages = [
                            ...originalMessages,
                            ...(failedOutput && !model.config.statelessUserInput ? [{ role: "assistant" as const, content: failedOutput }] : []),
                            {
                                role: "system",
                                content:
                                    "The previous response failed output validation. No actions from that invalid response were executed. Regenerate a complete response following the original task, persona, tool definitions and required output format. Correct the format instead of commenting on this validation feedback.",
                            },
                        ];
                        attemptLogger.info("下一步: 修正响应并重试 | 等待: 0ms");
                        continue;
                    } else {
                        attemptLogger.warn(
                            `内容无效，放弃重试 | 错误码: ${appError?.code ?? "未知"} | HTTP: ${appError?.context?.httpStatus ?? "未知"} | 耗时: ${Date.now() - startedAt}ms | 错误: ${error.message}`,
                        );
                        attemptLogger.info("下一步: 放弃当前模型 | 内容校验失败或重试已耗尽");
                        return { success: false, error }; // 放弃当前模型
                    }
                }

                // 其他错误（网络，API限流等）
                attemptLogger.warn(
                    `本次尝试失败 | 错误码: ${appError?.code ?? "未知"} | HTTP: ${appError?.context?.httpStatus ?? "未知"} | 耗时: ${Date.now() - startedAt}ms | 错误: ${error.message}`,
                );
                const decision = decideRequestRetry(appError, attempt, retryPolicy.maxRetries);
                recordConversationReport("model.retry_decision", {
                    provider: model.config.providerName,
                    model: model.id,
                    attempt: attempt + 1,
                    code: appError?.code,
                    httpStatus: appError?.context?.httpStatus,
                    reason: decision.reason,
                    willRetry: decision.reason === "retry",
                    delayMs: decision.delayMs,
                });
                if (decision.reason !== "retry") {
                    attemptLogger.info(`下一步: 放弃当前模型 | ${decision.message}`);
                    return { success: false, error, providerFailure: decision.reason !== "deterministic" };
                }
                attemptLogger.info(`下一步: 重试当前模型 | 等待: ${decision.delayMs}ms`);
                await this.waitForRetry(decision.delayMs, options.abortSignal);
            } finally {
                clearTimeout(firstTokenTimeoutId);
                clearTimeout(timeoutId);
            }
        }
        return {
            success: false,
            error: new AppError(ErrorDefinitions.MODEL.RETRY_EXHAUSTED, { args: [model.id] }),
        };
    }
}

// --- 简化的模型切换器 (ModelSwitcher) ---
// 职责：管理一个模型组中的模型列表，并根据上下文（如是否包含图片）提供合适的模型。
export class ModelSwitcher<T extends BaseModel> {
    protected readonly logger: Logger;
    protected readonly _models: T[];
    private readonly circuitBreakers = new Map<BaseModel, CircuitBreaker>();

    constructor(
        protected readonly ctx: Context,
        protected readonly groupConfig: { name: string; models: ModelDescriptor[]; strategy?: ModelSwitchingStrategy },
        modelGetter: (providerName: string, modelId: string) => T | null,
        protected readonly logging: LoggerService,
    ) {
        this.logger = logging.getLogger(`[模型组][${groupConfig.name}]`);

        const breakersByIdentity = new Map<string, CircuitBreaker>();
        this._models = (groupConfig.models ?? [])
            .filter(isModelReference)
            .map((desc) => {
                const model = modelGetter(desc.providerName, desc.modelId);
                if (model?.config.circuitBreakerPolicy) {
                    const identity = JSON.stringify([desc.providerName, desc.modelId]);
                    let breaker = breakersByIdentity.get(identity);
                    if (!breaker) {
                        breaker = new CircuitBreaker(model.config.circuitBreakerPolicy, this.logger, formatModelIdentity(desc));
                        breakersByIdentity.set(identity, breaker);
                    }
                    this.circuitBreakers.set(model, breaker);
                }
                return model;
            })
            .filter((model): model is T => {
                //if (!model) this.logger.warn(`模型加载失败，将从组中移除`);
                return model !== null;
            });

        if (this._models.length === 0) {
            const errorMsg = "模型组中无任何可用的模型 (请检查模型配置和能力声明)";
            this.logger.error(`❌ 加载失败 | ${errorMsg}`);

            throw new AppError(ErrorDefinitions.MODEL.GROUP_INIT_FAILED, { args: [groupConfig.name] });
        }

        //this.logger.debug(`✅ 加载成功 | 可用模型数: ${this._models.length}`);
    }

    public getModels(): readonly T[] {
        return this._models;
    }

    protected getCircuitBreakers(): Map<BaseModel, CircuitBreaker> {
        return this.circuitBreakers;
    }
}

// --- 专用于聊天的模型切换器 ---
// 职责：提供一个简单的 `.chat()` 接口，内部处理视觉/非视觉模型选择，并调用 RequestExecutor。
export class ChatModelSwitcher extends ModelSwitcher<IChatModel> {
    public getPromptModels() {
        return this._models.map((model) => describePromptModel(this.groupConfig.name, this._models, model));
    }

    private readonly visionModels: IChatModel[];
    private readonly nonVisionModels: IChatModel[];
    // Candidate pools rotate independently and live only as long as this switcher.
    private readonly roundRobinCursors = new Map<readonly IChatModel[], number>();

    constructor(
        ctx: Context,
        groupConfig: { name: string; models: ModelDescriptor[]; strategy?: ModelSwitchingStrategy },
        modelGetter: (providerName: string, modelId: string) => IChatModel | null,
        logging: LoggerService,
    ) {
        super(ctx, groupConfig, modelGetter, logging);

        // 根据能力对模型进行分类
        this.visionModels = this._models.filter((m) => m.isVisionModel?.());
        this.nonVisionModels = this._models.filter((m) => !m.isVisionModel?.());
        //this.logger.debug(`模型能力分类 | 视觉: ${this.visionModels.length} | 非视觉: ${this.nonVisionModels.length}`);
    }

    public hasVisionCapability(): boolean {
        return this.visionModels.length > 0;
    }

    public async chat(options: ChatRequestOptions): Promise<GenerateTextResult> {
        /* prettier-ignore */
        // @ts-ignore
        const hasImages = options.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));

        let candidateModels: IChatModel[];

        if (hasImages) {
            if (this.visionModels.length > 0) {
                this.logger.debug("请求包含图片 · 限定视觉候选模型");
                candidateModels = this.visionModels;
            } else {
                this.logger.warn("检测到图片内容，但组内无视觉模型，将忽略图片按纯文本处理");
                candidateModels = this.nonVisionModels;
                options = {
                    ...withoutImages(options),
                    nativeToolCallingFallback: options.nativeToolCallingFallback ? withoutImages(options.nativeToolCallingFallback) : undefined,
                };
            }
        } else {
            candidateModels = this._models; // 无图片，使用所有模型
        }

        if (candidateModels.length === 0) {
            // throw new AppError(`模型组 "${this.groupConfig.name}" 中没有合适的模型来处理此请求`, {
            //     code: ErrorCodes.RESOURCE.NOT_FOUND,
            // });
            throw new AppError(ErrorDefinitions.MODEL.NO_SUITABLE_MODEL, {
                args: [this.groupConfig.name],
            });
        }

        let onFirstAttempt: ((model: IChatModel) => void) | undefined;
        if (this.groupConfig.strategy === ModelSwitchingStrategy.RoundRobin) {
            const pool = candidateModels;
            const cursor = this.roundRobinCursors.get(pool) ?? 0;
            const rotated = [...pool.slice(cursor), ...pool.slice(0, cursor)];
            candidateModels = rotated;
            onFirstAttempt = (model) => this.roundRobinCursors.set(pool, (cursor + rotated.indexOf(model) + 1) % pool.length);
        }

        const executor = new RequestExecutor(this.ctx, this.groupConfig.name, candidateModels, this.getCircuitBreakers(), this.logging);
        return executor.execute(options, onFirstAttempt, this._models);
    }
}
