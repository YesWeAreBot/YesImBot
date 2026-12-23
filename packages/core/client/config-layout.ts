/** Presentation-only views over the unchanged, serialized runtime schema. */
export interface FormSchema {
    type: string;
    meta: Record<string, any>;
    dict?: Record<string, FormSchema>;
    list?: FormSchema[];
    [key: string]: any;
}
const fieldNames: Record<string, string> = {
    providers: "模型提供商",
    dynamicContext: "缓存友好的动态上下文管理",
    modelGroups: "模型组",
    task: "任务分配",
    systemOne: "System One",
    allowedChannels: "响应范围",
    prioritizeMentions: "优先处理 @ 消息",
    debounceMs: "消息合并窗口",
    busyFollowUp: "忙时续接覆盖项",
    newMessageStrategy: "忙时消息策略",
    deferredProcessingTime: "安静期",
    deferredQueueCapacity: "等待会话上限",
    scheduledQueueCapacity: "定时触发队列上限",
    deferredMaxWaitSeconds: "最长等待时间",
    replySuppression: "暂停回复",
    participation: "对话参与保持",
    continuation: "等待后续消息",
    base: "基础意愿",
    attribute: "消息属性加成",
    interest: "兴趣关键词",
    lifecycle: "意愿衰减与回复概率",
    topics: "话题识别",
    ignoreSelfMessage: "忽略账号自身消息",
    contextInputBudgetTokens: "上下文输入预算",
    l1_memory: "近期对话（L1）",
    l2_memory: "语义检索（L2）",
    l3_memory: "长期日记（L3）",
    onebotHistory: "OneBot 历史补录",
    coreMemoryPath: "核心记忆路径",
    enableVision: "原生视觉",
    allowedImageTypes: "允许的图片格式",
    maxImagesInContext: "单次附图上限",
    imageLifecycleCount: "历史图片使用次数",
    imageFollowUpWindowSeconds: "图片追问时限",
    imageFollowUpMaxTurns: "图片追问轮数",
    detail: "图片细节",
    image: "图片处理",
    systemTemplate: "系统提示词",
    userTemplate: "用户消息模板",
    multiModalSystemTemplate: "图片占位符说明",
    injectionPlaceholder: "扩展注入位置",
    nativeToolCalling: "原生工具调用",
    nativeToolCorrectionRetries: "工具调用纠错次数",
    heartbeat: "每轮决策上限",
    backgroundTools: "后台任务",
    advanced: "工具超时与重试",
    storagePath: "资源目录",
    driver: "存储方式",
    assetEndpoint: "资源访问地址",
    maxFileSize: "文件大小上限",
    downloadTimeout: "下载超时",
    recoveryEnabled: "资源恢复",
    autoClear: "过期资源清理",
    logLengthLimit: "交互记录保留行数",
    allowGlobalRetention: "授权全库过期清理",
    dataRetentionDays: "历史保留天数",
    cleanupIntervalSec: "清理间隔",
    logging: "日志",
    errorReporting: "错误上报",
    decisionRecording: "决策记录与回放",
    "extra.core_util.vision": "辅助识图",
    "extra.core_util": "核心工具集",
};
export function configFieldLabel(path: string[]) {
    const key = path.join(".");
    return Object.hasOwn(fieldNames, key) ? fieldNames[key] : path.at(-1);
}
export interface ConfigEntry {
    path: string[];
    schema: FormSchema;
    omit?: string[];
    editor?: "search-engines";
}
export interface ConfigGroup {
    id: string;
    label: string;
    entries: ConfigEntry[];
    fold?: boolean;
    note?: string;
}
export interface ConfigCategory {
    id: string;
    label: string;
    groups: ConfigGroup[];
}

// An intersect groups fields at the same runtime path; array members and nested
// object properties belong to their original native editor and are not flattened.
export function collectConfigFields(schema: FormSchema): Record<string, FormSchema> {
    const fields: Record<string, FormSchema> = {};
    const visit = (node: FormSchema) => {
        if (!node || node.meta?.hidden) return;
        if (node.type === "object") {
            for (const [key, field] of Object.entries(node.dict ?? {})) {
                if (!fields[key] || (fields[key].meta?.hidden && !field.meta?.hidden)) fields[key] = field;
            }
        } else if (node.type === "intersect" || node.type === "union") {
            for (const child of node.list ?? []) visit(child);
        }
    };
    visit(schema);
    return fields;
}

type CategoryDefinition = [string, string, Array<[string, string, string[]]>];
const definitions: CategoryDefinition[] = [
    [
        "models",
        "模型与连接",
        [
            ["providers", "模型提供商", ["providers"]],
            ["model-groups", "模型组与任务分配", ["modelGroups", "task"]],
            ["dynamic-context", "缓存友好的动态上下文管理", ["dynamicContext"]],
        ],
    ],
    [
        "reply",
        "对话与回复",
        [
            ["scope", "响应范围与唤醒", ["allowedChannels", "prioritizeMentions", "debounceMs"]],
            [
                "reply-flow",
                "忙时消息处理与会话续接",
                [
                    "newMessageStrategy",
                    "busyFollowUp",
                    "deferredProcessingTime",
                    "scheduledQueueCapacity",
                    "deferredQueueCapacity",
                    "deferredMaxWaitSeconds",
                    "replySuppression",
                    "participation",
                    "continuation",
                ],
            ],
            ["willingness", "回复意愿与话题偏好", ["base", "attribute", "interest", "lifecycle", "topics"]],
            ["systemOne", "System One 接话判断", ["systemOne"]],
            ["typing", "发送节奏与送达超时", []],
        ],
    ],
    [
        "memory",
        "记忆与上下文",
        [
            ["context", "本轮上下文", ["ignoreSelfMessage", "contextInputBudgetTokens"]],
            ["l1", "近期对话与完整轮次", ["l1_memory", "onebotHistory"]],
            ["core-memory", "核心记忆文件", ["coreMemoryPath"]],
            ["l2", "语义记忆检索", ["l2_memory"]],
            ["l3", "长期日记", ["l3_memory"]],
        ],
    ],
    [
        "vision",
        "视觉与图片",
        [
            [
                "vision-input",
                "视觉开关与附图规则",
                [
                    "enableVision",
                    "allowedImageTypes",
                    "maxImagesInContext",
                    "imageLifecycleCount",
                    "imageFollowUpWindowSeconds",
                    "imageFollowUpMaxTurns",
                    "detail",
                ],
            ],
            ["vision-auxiliary", "辅助识图模型与超时", []],
            ["image-processing", "图片压缩与动图处理", ["image"]],
            ["vision-prompt", "图片占位符说明", ["multiModalSystemTemplate"]],
        ],
    ],
    [
        "persona",
        "角色与提示词",
        [
            ["templates", "角色与对话模板", ["systemTemplate", "userTemplate"]],
            ["rendering", "模板注入占位符", ["injectionPlaceholder"]],
        ],
    ],
    [
        "tools",
        "工具与任务",
        [
            ["execution", "工具调用与单轮执行", ["nativeToolCalling", "nativeToolCorrectionRetries", "heartbeat"]],
            ["background", "后台任务", ["backgroundTools"]],
            ["tool-policy", "工具超时与重试", ["advanced"]],
            ["extensions", "扩展工具开关与设置", ["extra"]],
        ],
    ],
    [
        "maintenance",
        "存储与维护",
        [
            ["storage", "文件存储与资源清理", ["storagePath", "driver", "assetEndpoint", "maxFileSize", "downloadTimeout", "recoveryEnabled", "autoClear"]],
            ["history-cleanup", "历史保留与清理", ["logLengthLimit", "allowGlobalRetention", "dataRetentionDays", "cleanupIntervalSec"]],
            ["diagnostics", "日志、错误上报与决策回放", ["logging", "errorReporting", "decisionRecording"]],
            ["other", "其他设置", []],
        ],
    ],
];

// Simple rows already have labels and controls in the native editor. A
// surrounding fold is useful for a feature with its own settings, such as L2
// memory or TypeSafe, but adds a second heading to standalone fields.
const directGroups = new Set(["scope", "context", "core-memory", "vision-input", "vision-prompt", "rendering", "execution", "other"]);

const projectedCoreFields = ["vision", "typing", "deliveryTimeoutMs"];
const configuredSearchFields = ["engines", "strategy", "selectedEngines", "engineOptions"];
const legacySearchFields = ["endpoint", "sources", "format"];

// Clone only schema structure, never mutate the live console registry or change
// defaults in the server validator. Omit both union branches, including hidden
// disabled-state fields, so the original location has no second editing source.
function omitSchemaFields(schema: FormSchema, omitted: string[]): FormSchema {
    const meta = { ...schema.meta };
    if (meta.default && typeof meta.default === "object" && !Array.isArray(meta.default)) {
        meta.default = Object.fromEntries(Object.entries(meta.default).filter(([key]) => !omitted.includes(key)));
    }
    return {
        ...schema,
        meta,
        ...(schema.dict ? { dict: Object.fromEntries(Object.entries(schema.dict).filter(([key]) => !omitted.includes(key))) } : {}),
        ...(schema.list ? { list: schema.list.map((child) => omitSchemaFields(child, omitted)) } : {}),
    };
}

export function createConfigLayout(schema: FormSchema, dynamicSchemas: Record<string, FormSchema> = {}, config: any = {}): ConfigCategory[] {
    const fields = collectConfigFields(schema);
    const used = new Set<string>();
    const categories: ConfigCategory[] = definitions.map(([id, label, groups]) => ({
        id,
        label,
        groups: groups.map(([id, label, names]) => ({
            id,
            label,
            fold: !directGroups.has(id),
            entries: names.flatMap((name) => {
                const field = fields[name];
                if (!field || field.meta?.hidden || used.has(name)) return [];
                used.add(name);
                return [{ path: [name], schema: field }];
            }),
        })),
    }));
    const group = (id: string) => categories.flatMap((category) => category.groups).find((group) => group.id === id)!;
    const registry = dynamicSchemas["toolService.availableExtensions"];
    if (registry) {
        const extensions = collectConfigFields(registry);
        const extensionGroup = group("extensions");
        extensionGroup.entries = [];
        for (const [name, extensionSchema] of Object.entries(extensions)) {
            if (extensionSchema.meta?.hidden) continue;
            if (name === "search") {
                const searchFields = collectConfigFields(extensionSchema);
                // Old registry payloads still use the original editor.
                if (searchFields.engineSelection && searchFields.selectedEngines) {
                    const searchConfig = config?.extra?.search;
                    const configured = searchConfig?.engineSelection === "configured";
                    const shown = configured && searchConfig?.enabled !== false;
                    const omitted = configured ? [...legacySearchFields, "selectedEngines"] : configuredSearchFields;
                    extensionGroup.entries.push({ path: ["extra", name], schema: omitSchemaFields(extensionSchema, omitted), omit: omitted });
                    if (shown)
                        extensionGroup.entries.push({
                            path: ["extra", name, "selectedEngines"],
                            schema: searchFields.selectedEngines,
                            editor: "search-engines",
                        });
                    continue;
                }
            }
            if (name !== "core_util") {
                extensionGroup.entries.push({ path: ["extra", name], schema: extensionSchema });
                continue;
            }
            const coreFields = collectConfigFields(extensionSchema);
            const moved = projectedCoreFields.filter((name) => coreFields[name] && !coreFields[name].meta?.hidden);
            extensionGroup.entries.push({ path: ["extra", name], schema: omitSchemaFields(extensionSchema, moved), omit: moved });
            if (config?.extra?.core_util?.enabled === false) {
                group("vision-auxiliary").note = "核心工具集已关闭。启用“工具与任务”中的核心工具集后，可设置辅助识图。";
                group("typing").note = "核心工具集已关闭。启用后可设置发送节奏与送达超时。";
                continue;
            }
            for (const key of moved) {
                group(key === "vision" ? "vision-auxiliary" : "typing").entries.push({ path: ["extra", name, key], schema: coreFields[key] });
            }
        }
    }
    const fallback = group("other");
    for (const [name, field] of Object.entries(fields)) {
        if (!used.has(name) && !field.meta?.hidden) fallback.entries.push({ path: [name], schema: field });
    }
    return categories.map((category) => ({ ...category, groups: category.groups.filter((group) => group.entries.length || group.note) }));
}

export function readConfigEntry(config: any, entry: ConfigEntry): any {
    const value = entry.path.reduce((value, key) => value?.[key], config);
    if (!entry.omit || value == null) return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !entry.omit!.includes(key)));
}

export function writeConfigEntry(config: any, entry: ConfigEntry, value: any): any {
    const update = (current: any, index: number): any => {
        const key = entry.path[index];
        const next = { ...current };
        if (index < entry.path.length - 1) next[key] = update(current?.[key], index + 1);
        else {
            const preserved = entry.omit ? Object.fromEntries(Object.entries(current?.[key] ?? {}).filter(([key]) => entry.omit!.includes(key))) : {};
            if (value == null && !Object.keys(preserved).length) delete next[key];
            else next[key] = entry.omit ? { ...value, ...preserved } : value;
        }
        return next;
    };
    return update(config, 0);
}
