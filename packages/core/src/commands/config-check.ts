import type { Config } from "../config/index";
import { eligibleForDynamicContext } from "../model/config";

type ReferenceIssue = { path: string; message: string; signature: string; detail?: string };

export function isModelReference(value: unknown): value is { providerName: string; modelId: string } {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const ref = value as Record<string, unknown>;
    return typeof ref.providerName === "string" && !!ref.providerName.trim() && typeof ref.modelId === "string" && !!ref.modelId.trim();
}

export function findBrokenModelReferences(config: Config): ReferenceIssue[] {
    const providers = config.providers ?? [];
    const groups = config.modelGroups ?? [];
    const issues: ReferenceIssue[] = [];
    const add = (path: string, message: string, ref: unknown) => {
        const detail = isModelReference(ref) ? `${ref.providerName} / ${ref.modelId}` : typeof ref === "string" ? ref : undefined;
        issues.push({ path, message, signature: JSON.stringify([path, message, detail]), detail });
    };
    const check = (path: string, ref: unknown, optional = false) => {
        if (optional && (!ref || (typeof ref === "object" && "providerName" in ref && !ref.providerName && "modelId" in ref && !ref.modelId))) return;
        if (!isModelReference(ref)) {
            add(path, "缺少有效的提供商名称或模型 ID", ref);
            return;
        }
        const provider = providers.find((item) => item?.name === ref.providerName);
        if (!provider) add(path, "引用的提供商不存在", ref);
        else if (!provider.models?.some((model) => model?.modelId === ref.modelId)) add(path, "引用的模型不存在", ref);
    };
    for (const [i, group] of groups.entries()) {
        const path = `modelGroups[${i}]`;
        if (!group || typeof group.name !== "string" || !group.name.trim() || !Array.isArray(group.models) || !group.models.length) {
            add(path, "模型组缺少名称或有效模型列表", group?.name);
            continue;
        }
        for (const [j, ref] of group.models.entries()) check(`${path}.models[${j}]`, ref);
    }
    for (const [task, name] of Object.entries(config.task ?? {})) {
        if (name && !groups.some((group) => group?.name === name)) add(`task.${task}`, "引用的模型组不存在", name);
    }
    const seen = new Set<string>();
    for (const [index, row] of (config.dynamicContext?.models ?? []).entries()) {
        const path = `dynamicContext.models[${index}].model`;
        check(path, row?.model);
        if (!isModelReference(row?.model)) continue;
        const ref = row.model;
        const provider = providers.find((p) => p?.name === ref.providerName);
        const model = provider?.models?.find((m) => m?.modelId === ref.modelId);
        if (model && !eligibleForDynamicContext(provider?.type, model)) add(path, "该模型不支持动态上下文或未启用原生工具能力", ref);
        const key = JSON.stringify([row.model.providerName, row.model.modelId]);
        if (seen.has(key)) add(path, "重复的动态上下文模型", row.model);
        seen.add(key);
    }
    check("topics.model", config.topics?.model, true);
    check("systemOne.evaluationModel", config.systemOne?.evaluationModel, true);
    check("extra.core_util.vision.model", config.extra?.core_util?.vision?.model, true);
    return issues;
}

export function findModelConfigurationIssues(config: Config): ReferenceIssue[] {
    const providers = config.providers ?? [];
    const groups = config.modelGroups ?? [];
    const issues: ReferenceIssue[] = [];
    const add = (path: string, message: string, detail?: string) => {
        issues.push({ path, message, signature: JSON.stringify([path, message, detail]), detail });
    };

    const seenProviders = new Set<string>();
    for (const [i, provider] of providers.entries()) {
        const path = `providers[${i}]`;
        if (!provider || typeof provider.name !== "string" || !provider.name.trim() || !Array.isArray(provider.models) || !provider.models.length) {
            add(path, "缺少提供商名称或模型列表", typeof provider?.name === "string" ? provider.name : undefined);
            continue;
        }
        if (seenProviders.has(provider.name)) {
            add(`${path}.name`, "提供商名称重复", provider.name);
        }
        seenProviders.add(provider.name);
        for (const [j, model] of provider.models.entries()) {
            if (!model || typeof model.modelId !== "string" || !model.modelId.trim()) {
                add(`${path}.models[${j}].modelId`, "缺少有效的模型 ID");
            }
        }
    }

    const seenGroups = new Set<string>();
    for (const [i, group] of groups.entries()) {
        if (!group || typeof group.name !== "string" || !group.name.trim()) continue;
        if (seenGroups.has(group.name)) {
            add(`modelGroups[${i}].name`, "模型组名称重复", group.name);
        }
        seenGroups.add(group.name);
    }

    issues.push(...findBrokenModelReferences(config));
    return issues;
}

/** A local configuration check. Never include credentials or endpoint URLs. */
export function checkConfiguration(config: Config): string {
    const providers = config.providers ?? [],
        groups = config.modelGroups ?? [];
    const issues: string[] = [];
    if (!providers.length) issues.push("尚未配置模型提供商，请先添加提供商和对话模型。");
    issues.push(...findModelConfigurationIssues(config).map(({ path, message, detail }) => `${path} ${message}${detail ? ` ${detail}` : ""}。`));
    const tasks = config.task ?? {};
    if (!tasks.chat) issues.push("未指定对话模型组，请为 chat 选择模型组。");
    const embedding = groups.find((group) => group?.name === tasks.embed);
    if (config.l2_memory?.enabled && !embedding) issues.push("未分配嵌入模型组；语义检索不可用，关键词召回仍可使用。请为 embed 分配支持嵌入的模型组。");
    if (
        embedding &&
        !embedding.models?.some(
            (ref) =>
                isModelReference(ref) &&
                providers.find((p) => p?.name === ref.providerName)?.models?.some((m) => m?.modelId === ref.modelId && m.abilities?.includes("嵌入" as any)),
        )
    )
        issues.push(`嵌入模型组 ${embedding.name} 没有声明嵌入能力的模型，请检查能力勾选及提供商支持。`);
    const capabilities = providers.flatMap((provider) =>
        (provider?.models ?? [])
            .filter(Boolean)
            .map(
                (model) =>
                    `${provider.name} / ${model.modelId}：${(model.abilities ?? []).join("、") || "未声明能力"}${model.disableNativeToolCalling ? "；原生工具已关闭，使用 JSON 动作" : ""}`,
            ),
    );
    return [
        "配置检查（本地检查，不会发起模型请求）",
        issues.length ? issues.map((issue) => `• ${issue}`).join("\n") : "未发现模型引用或任务分配错误。",
        "模型能力声明（是否实际可用需以提供商响应为准）：",
        ...capabilities,
        "网络搜索能力标记不会自动启用提供商原生联网。",
    ].join("\n");
}
