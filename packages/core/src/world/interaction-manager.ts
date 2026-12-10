import fs from "fs/promises";
import path from "path";

import { Context, h, Logger } from "koishi";
import { v4 as uuidv4 } from "uuid";

import { assertReplyTurn } from "../contracts/reply-turn";
import type { LoggerService } from "../logger";
import { getInstanceDirectory } from "../shared";
import { TableName } from "../shared/constants";
import { sanitizeDiagnostic } from "../shared/diagnostic-sanitizer";
import { AppError, ErrorDefinitions, handleError } from "../shared/errors";
import { parseConversationChannelId } from "../shared/utils/conversation-scope";
import { HISTORY_CHANNELS } from "./channel-metadata";
import { HistoryConfig } from "./config";
import { retainPendingRecalls } from "./manual-recall";
import {
    AgentActionLog,
    AgentHeartbeatLog,
    AgentLogEntry,
    AgentObservationLog,
    AgentThoughtLog,
    InteractionLogEntry,
    L1HistoryItem,
    MessageData,
    SystemEventData,
} from "./types";

const logMutations = new Map<string, Promise<void>>();

/**
 * L1 工作记忆管理器 (混合模式)
 * 负责将核心事件（消息、系统事件）持久化到数据库，
 * 将高频的 Agent 内部事件（思考、动作、观察）记录到本地文件系统，
 * 并提供统一的方法来检索和组合这些来源的数据，以构建线性的历史记录。
 */
// 移除路径中的特殊字符
function clear(str: string) {
    return str.replace(/[:/\\]/g, "_");
}

export class InteractionManager {
    private logger: Logger;
    private resolvedBasePath?: string;

    private get basePath(): string {
        return (this.resolvedBasePath ??= getInstanceDirectory(this.ctx, "data/yesimbot/interactions", (message) => this.logger.warn(message)));
    }

    constructor(
        private ctx: Context,
        private config: HistoryConfig,
        logging: LoggerService,
    ) {
        this.logger = logging.getLogger("[L1 记忆]");
        // Loader attaches the instance key after plugin construction. Resolve
        // the directory on first use; appendToLog creates it before writing.
    }

    // --- 文件日志系统 ---

    private getLogFilePath(platform: string, channelId: string): string {
        // Topic storage keys contain JSON quotes; encode them for Windows-safe filenames.
        const fileId = parseConversationChannelId(platform, channelId).guildId ? encodeURIComponent(channelId) : clear(channelId);
        return path.join(this.basePath, clear(platform), `${fileId}.agent.jsonl`);
    }

    private canIdentifyLegacyLogOwner(filePath: string, channelId?: string, channelType?: "private" | "guild" | "all"): boolean {
        const legacyId = path.basename(filePath, ".agent.jsonl");
        // 下划线可能来自原始冒号、斜线或下划线，平台目录和频道名都不能据此猜测归属。
        return !path.basename(path.dirname(filePath)).includes("_") && (!channelId || !legacyId.includes("_")) && (!channelType || channelType === "all");
    }

    private async ensureDirExists(dirPath: string): Promise<void> {
        try {
            await fs.mkdir(dirPath, { recursive: true });
        } catch (error) {
            this.logger.error(`创建日志目录失败: ${dirPath}`, error);
        }
    }

    private async mutateLogs<T>(operation: () => Promise<T>): Promise<T> {
        // 追加、截断和清理共享同一屏障，避免重写覆盖刚追加的记录。
        const result = (logMutations.get(this.basePath) || Promise.resolve()).then(operation);
        const settled = result.then(
            () => undefined,
            () => undefined,
        );
        logMutations.set(this.basePath, settled);
        try {
            return await result;
        } finally {
            if (logMutations.get(this.basePath) === settled) logMutations.delete(this.basePath);
        }
    }

    private async appendToLog(platform: string, channelId: string, entry: AgentLogEntry): Promise<void> {
        await this.mutateLogs(async () => {
            assertReplyTurn();
            const filePath = this.getLogFilePath(platform, channelId);
            await this.ensureDirExists(path.dirname(filePath));
            const [channel] = await this.ctx.database.get(HISTORY_CHANNELS, { platform, channelId });
            assertReplyTurn();
            const line = JSON.stringify({ ...entry, platform, channelId, channelType: channel?.channelType || undefined }) + "\n";
            try {
                await fs.appendFile(filePath, line);
            } catch (error) {
                this.logger.error(`写入Agent日志失败 | 文件: ${filePath} | ID: ${entry.id}`);
                this.logger.debug(error);
            }
        });
    }

    public async recordThought(
        turnId: string,
        platform: string,
        channelId: string,
        thoughts: AgentThoughtLog["thoughts"],
        consumedRecallIds?: string[],
        consumedSourceIds?: string[],
    ): Promise<void> {
        const logEntry: AgentThoughtLog = {
            type: "agent_thought",
            id: uuidv4(),
            turnId,
            timestamp: new Date().toISOString(),
            thoughts,
            ...(consumedRecallIds?.length ? { consumedRecallIds } : {}),
            ...(consumedSourceIds?.length ? { consumedSourceIds } : {}),
        };
        await this.appendToLog(platform, channelId, logEntry);
    }

    public async recordAction(
        turnId: string,
        platform: string,
        channelId: string,
        action: { function: string; params: Record<string, unknown> },
        consumedRecallIds?: string[],
        consumedSourceIds?: string[],
    ): Promise<string> {
        const actionId = uuidv4();
        const logEntry: AgentActionLog = {
            type: "agent_action",
            id: actionId,
            turnId,
            timestamp: new Date().toISOString(),
            function: action.function,
            params: action.params,
            ...(consumedRecallIds?.length ? { consumedRecallIds } : {}),
            ...(consumedSourceIds?.length ? { consumedSourceIds } : {}),
        };
        await this.appendToLog(platform, channelId, logEntry);
        return actionId;
    }

    public async recordObservation(
        actionId: string,
        platform: string,
        channelId: string,
        observation: Omit<AgentObservationLog, "id" | "type" | "actionId" | "timestamp">,
    ): Promise<void> {
        const logEntry: AgentObservationLog = {
            type: "agent_observation",
            id: uuidv4(),
            actionId,
            timestamp: new Date().toISOString(),
            ...observation,
        };
        await this.appendToLog(platform, channelId, logEntry);
    }

    public async recordHeartbeat(turnId: string, platform: string, channelId: string, current: number, max: number) {
        const logEntry: AgentHeartbeatLog = {
            type: "agent_heartbeat",
            id: uuidv4(),
            turnId,
            timestamp: new Date().toISOString(),
            current,
            max,
        };
        await this.appendToLog(platform, channelId, logEntry);
    }

    private async getAgentHistoryFromFile(
        platform: string,
        channelId: string,
        limit: number,
    ): Promise<{ events: L1HistoryItem[]; consumedSourceIds: Set<string> }> {
        const filePath = this.getLogFilePath(platform, channelId);
        try {
            const content = await fs.readFile(filePath, "utf-8");
            const legacyAllowed = this.canIdentifyLegacyLogOwner(filePath, channelId);
            const history: L1HistoryItem[] = [];
            const consumedSourceIds = new Set<string>();
            for (const line of content.split("\n")) {
                if (!line.trim()) continue;
                try {
                    const entry = JSON.parse(line) as InteractionLogEntry & { platform?: unknown; channelId?: unknown; consumedSourceIds?: unknown };
                    if (!entry || typeof entry !== "object") continue;
                    if (typeof entry.platform === "string" && entry.platform !== platform) continue;
                    if (typeof entry.channelId === "string" && entry.channelId !== channelId) continue;
                    if ((typeof entry.platform !== "string" || typeof entry.channelId !== "string") && !legacyAllowed) continue;
                    if (Array.isArray(entry.consumedSourceIds)) {
                        for (const id of entry.consumedSourceIds) if (typeof id === "string") consumedSourceIds.add(id);
                    }
                    const item = this.logEntryToHistoryItem(entry);
                    if (item && Number.isFinite(item.timestamp.getTime())) history.push(item);
                } catch {
                    // 坏行不应使同一文件中的有效记录全部丢失。
                }
            }
            history.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
            return { events: retainPendingRecalls(history, limit), consumedSourceIds };
        } catch (error) {
            if (error.code === "ENOENT") return { events: [], consumedSourceIds: new Set() };
            this.logger.error(`读取Agent日志失败: ${filePath}`, error);
            return { events: [], consumedSourceIds: new Set() };
        }
    }

    // --- 数据库系统 ---

    public async recordMessage(message: MessageData): Promise<"stored" | "duplicate" | "failed"> {
        try {
            if (message.channelType)
                await this.ctx.database.upsert(HISTORY_CHANNELS, [
                    {
                        platform: message.platform,
                        channelId: message.channelId,
                        channelType: message.channelType,
                    },
                ]);
            try {
                await this.ctx.database.create(TableName.Messages, message);
                return "stored";
            } catch (error) {
                if (error?.code !== "duplicate-entry" && !/^UNIQUE constraint failed: worldstate\.messages\./.test(error?.message || "")) throw error;
            }
            const origin = message.sender?.origin;
            if (origin === "model" || origin === "framework") {
                // A self-message echo can be inserted before the confirmed send.
                await this.ctx.database.set(
                    TableName.Messages,
                    {
                        platform: message.platform,
                        channelId: message.channelId,
                        id: message.id,
                        "sender.id": message.sender.id,
                        $or: [{ "sender.origin": "operator" }, { "sender.origin": { $exists: false } }],
                    },
                    { "sender.origin": origin },
                );
            }
            this.logger.debug(`历史记录已存在 · ${message.platform}:${message.channelId} · 消息 ${message.id}`);
            return "duplicate";
        } catch (error) {
            const code = typeof error?.code === "string" && /^[\w.-]{1,60}$/.test(error.code) ? error.code : "UNKNOWN";
            handleError(
                this.logger,
                new AppError(ErrorDefinitions.SYSTEM.DATABASE_ERROR, {
                    args: [code],
                    cause: error,
                    context: { platform: message.platform, channelId: message.channelId, messageId: message.id },
                }),
                "写入消息历史",
            );
            return "failed";
        }
    }

    public async recordSystemEvent(event: SystemEventData): Promise<void> {
        try {
            if (event.channelType)
                await this.ctx.database.upsert(HISTORY_CHANNELS, [
                    {
                        platform: event.platform,
                        channelId: event.channelId,
                        channelType: event.channelType,
                    },
                ]);
            await this.ctx.database.create(TableName.SystemEvents, event);
            this.logger.debug(`记录系统事件 | ${event.type} | ${event.message}`);
        } catch (error) {
            this.logger.error(`记录系统事件到数据库失败 | ID: ${event.id}`);
            this.logger.debug(error);
            throw error;
        }
    }

    // --- 统一历史记录检索 ---

    /**
     * 获取指定频道的 L1 线性历史记录。
     * @param channelId 频道 ID
     * @param limit 检索的事件数量上限
     * @returns 按时间升序排列的事件数组
     */
    public async getL1History(platform: string, channelId: string, limit: number, selfId?: string): Promise<L1HistoryItem[]> {
        const channelEvents = {
            platform,
            channelId,
            eventScope: { $nin: ["bot", "mind", "global"] },
            $or: [{ botKey: { $exists: false } }, { botKey: "" }, ...(selfId ? [{ botKey: JSON.stringify([platform, selfId]) }] : [])],
        };
        const [messages, systemEvents, agentEvents] = await Promise.all([
            this.ctx.database.get(TableName.Messages, { platform, channelId }, { limit, sort: { timestamp: "desc" } }),
            this.ctx.database.get(
                TableName.SystemEvents,
                selfId
                    ? {
                          $or: [
                              channelEvents,
                              { eventScope: "bot", botKey: JSON.stringify([platform, selfId]) },
                              { eventScope: "global", type: { $ne: "history-cleared" } },
                          ],
                      }
                    : channelEvents,
                { limit, sort: { timestamp: "desc" } },
            ),
            this.getAgentHistoryFromFile(platform, channelId, limit),
        ]);

        const combinedEvents: L1HistoryItem[] = [
            ...messages.map((m): L1HistoryItem => ({
                type: "message",
                id: m.id,
                sender: m.sender,
                content: m.content,
                elements: h.parse(m.content),
                timestamp: m.timestamp,
                quoteId: m.quoteId,
                wasConsumed: agentEvents.consumedSourceIds.has(JSON.stringify(["message", m.id])),
            })),
            ...systemEvents.map((s): L1HistoryItem => ({
                type: "system_event",
                id: s.id,
                wasConsumed: agentEvents.consumedSourceIds.has(JSON.stringify(["system_event", s.id])),
                eventType: s.type,
                message: s.message,
                eventDetails: escapeEventData({
                    eventId: s.id,
                    type: s.type,
                    occurredAt: s.timestamp.toISOString(),
                    platform: s.platform,
                    channelId: s.channelId,
                    scope: s.eventScope || "channel",
                    botKey: s.botKey,
                    details: s.payload,
                }),
                timestamp: s.timestamp,
            })),
            ...agentEvents.events,
        ];

        combinedEvents.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

        return retainPendingRecalls(combinedEvents, limit);
    }

    private logEntryToHistoryItem(entry: InteractionLogEntry): L1HistoryItem {
        const timestamp = new Date(entry.timestamp);
        switch (entry.type) {
            case "agent_thought":
                return {
                    type: "agent_thought",
                    turnId: entry.turnId,
                    timestamp,
                    observe: entry.thoughts.observe,
                    analyze_infer: entry.thoughts.analyze_infer,
                    plan: entry.thoughts.plan,
                    consumedRecallIds: entry.consumedRecallIds,
                    consumedSourceIds: entry.consumedSourceIds,
                };
            case "agent_action":
                return {
                    type: "agent_action",
                    actionId: entry.id,
                    turnId: entry.turnId,
                    timestamp,
                    function: entry.function,
                    params: entry.params,
                    consumedRecallIds: entry.consumedRecallIds,
                    consumedSourceIds: entry.consumedSourceIds,
                };
            case "agent_observation":
                return {
                    type: "agent_observation",
                    actionId: entry.actionId,
                    turnId: entry.turnId,
                    timestamp,
                    function: entry.function,
                    status: entry.status,
                    result: entry.result,
                    metadata: entry.metadata,
                    manualRecall: entry.manualRecall,
                    error: entry.error ? escapeEventData(entry.error) : undefined,
                };
            case "agent_heartbeat":
                return {
                    type: "agent_heartbeat",
                    turnId: entry.turnId,
                    timestamp,
                    current: entry.current,
                    max: entry.max,
                };
            // 下面的 case 理论上不会被这个私有方法调用，因为消息和系统事件直接从数据库转换
            case "message":
            case "system_event":
            default:
                // This path should not be taken in the new flow
                return null as never;
        }
    }

    public async pruneOldData(): Promise<void> {
        await this.mutateLogs(async () => {
            let directories: string[];
            try {
                directories = await fs.readdir(this.basePath);
            } catch (error) {
                if (error.code === "ENOENT") return;
                throw error;
            }
            for (const dir of directories) {
                const dirPath = path.join(this.basePath, dir);
                const stat = await fs.stat(dirPath);
                if (!stat.isDirectory()) continue;

                for (const file of await fs.readdir(dirPath)) {
                    const filePath = path.join(dirPath, file);
                    try {
                        const content = await fs.readFile(filePath, "utf-8");
                        const lines = content.trim().split("\n").filter(Boolean);
                        const linesToKeep = retainManualRecallReceipts(
                            lines,
                            this.config.logLengthLimit ? lines.slice(-this.config.logLengthLimit) : [...lines],
                        );
                        // Carry consumption independently of thought/action display retention. The
                        // receipt may live on the final heartbeat/observation after log compaction.
                        const snapshots = new Map<string, { entry: Record<string, any>; ids: Set<string> }>();
                        for (const line of lines) {
                            try {
                                const entry = JSON.parse(line);
                                if (typeof entry?.platform !== "string" || typeof entry?.channelId !== "string") continue;
                                const key = JSON.stringify([entry.platform, entry.channelId]);
                                const snapshot = snapshots.get(key) ?? { entry, ids: new Set<string>() };
                                snapshot.entry = entry;
                                for (const id of Array.isArray(entry.consumedSourceIds) ? entry.consumedSourceIds : [])
                                    if (typeof id === "string") snapshot.ids.add(id);
                                snapshots.set(key, snapshot);
                            } catch {
                                /* Keep malformed rows under the ordinary retention policy. */
                            }
                        }
                        for (const { entry, ids } of snapshots.values()) {
                            if (!ids.size) continue;
                            const sourceIds = { message: [] as string[], system_event: [] as string[] };
                            for (const id of ids) {
                                try {
                                    const [kind, sourceId] = JSON.parse(id) as [string, unknown];
                                    if ((kind === "message" || kind === "system_event") && typeof sourceId === "string") sourceIds[kind].push(sourceId);
                                } catch {
                                    /* Ignore invalid receipt metadata. */
                                }
                            }
                            const options = { limit: this.config.l1_memory.maxMessages, sort: { timestamp: "desc" as const } };
                            const messages = sourceIds.message.length
                                ? (await this.ctx.database.get(TableName.Messages, { platform: entry.platform, channelId: entry.channelId }, options)).filter(
                                      (row) => ids.has(JSON.stringify(["message", row.id])),
                                  )
                                : [];
                            // Bound each IN clause for SQLite and other parameter-limited drivers.
                            let events: SystemEventData[] = [];
                            for (let offset = 0; offset < sourceIds.system_event.length; offset += 200) {
                                events.push(
                                    ...(await this.ctx.database.get(
                                        TableName.SystemEvents,
                                        { id: { $in: sourceIds.system_event.slice(offset, offset + 200) } },
                                        options,
                                    )),
                                );
                            }
                            events = events.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime()).slice(0, options.limit);
                            entry.consumedSourceIds = [
                                ...messages.map((row) => JSON.stringify(["message", row.id])),
                                ...events.map((row) => JSON.stringify(["system_event", row.id])),
                            ];
                            const index = linesToKeep.findIndex((line) => {
                                try {
                                    const row = JSON.parse(line);
                                    return row.id === entry.id && row.platform === entry.platform && row.channelId === entry.channelId;
                                } catch {
                                    return false;
                                }
                            });
                            if (index >= 0) linesToKeep[index] = JSON.stringify(entry);
                            else linesToKeep.push(JSON.stringify(entry));
                        }
                        await fs.writeFile(filePath, linesToKeep.join("\n") + "\n");
                    } catch (error) {
                        this.logger.error(`清理日志文件失败: ${filePath}`, error);
                    }
                }
            }
        });
    }

    /** Strict backup snapshot: never infer legacy ownership from lossy filenames. */
    public async withAgentHistorySnapshot<T>(
        target: { platform: string; channelId: string },
        maxBytes: number,
        operation: (snapshot: { records: Array<Record<string, any>>; unknown: number; malformed: number }) => Promise<T>,
    ): Promise<T> {
        return this.mutateLogs(async () => {
            const snapshot = { records: [] as Array<Record<string, any>>, unknown: 0, malformed: 0 };
            const filePath = this.getLogFilePath(target.platform, target.channelId);
            let content = "";
            try {
                const stat = await fs.stat(filePath);
                if (!stat.isFile() || stat.size > maxBytes) throw new Error("Agent日志大小超过备份上限");
                content = await fs.readFile(filePath, "utf8");
                if (Buffer.byteLength(content) > maxBytes) throw new Error("Agent日志大小超过备份上限");
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
            for (const line of content.split("\n")) {
                if (!line.trim()) continue;
                let entry: any;
                try {
                    entry = JSON.parse(line);
                } catch {
                    snapshot.malformed++;
                    continue;
                }
                if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                    snapshot.malformed++;
                    continue;
                }
                if (typeof entry.platform !== "string" || typeof entry.channelId !== "string") {
                    snapshot.unknown++;
                    continue;
                }
                if (entry.platform !== target.platform || entry.channelId !== target.channelId) continue;
                if (
                    !["agent_thought", "agent_action", "agent_observation", "agent_heartbeat"].includes(entry.type) ||
                    typeof entry.id !== "string" ||
                    !entry.id ||
                    !Number.isFinite(new Date(entry.timestamp).getTime())
                ) {
                    snapshot.malformed++;
                    continue;
                }
                if (snapshot.records.length >= 5000) throw new Error("Agent日志条数超过备份上限");
                snapshot.records.push(entry);
            }
            return operation(snapshot);
        });
    }

    public async clearAgentHistory(platform?: string, channelId?: string, channelType?: "private" | "guild" | "all"): Promise<number> {
        if (channelType !== undefined && !["private", "guild", "all"].includes(channelType)) {
            throw new Error("频道类型必须是 private、guild 或 all");
        }
        if (channelId && !platform) throw new Error("必须同时指定 platform 和 channelId");
        return this.mutateLogs(async () => {
            if (!platform && !channelId && (!channelType || channelType === "all")) {
                await fs.rm(this.basePath, { recursive: true, force: true });
                return 0;
            }
            let directories: string[];
            try {
                directories = platform
                    ? [path.dirname(this.getLogFilePath(platform, ""))]
                    : (await fs.readdir(this.basePath, { withFileTypes: true }))
                          .filter((entry) => entry.isDirectory())
                          .map((entry) => path.join(this.basePath, entry.name));
            } catch (error) {
                if (error.code === "ENOENT") return 0;
                throw error;
            }
            const channelTypes = new Map<string, string>();
            if (channelType && channelType !== "all") {
                for (const channel of await this.ctx.database.get(HISTORY_CHANNELS, {})) {
                    if (channel.channelType) channelTypes.set(JSON.stringify([channel.platform, channel.channelId]), channel.channelType);
                }
            }
            let preserved = 0;
            for (const directory of directories) {
                let files;
                try {
                    files = await fs.readdir(directory, { withFileTypes: true });
                } catch (error) {
                    if (error.code === "ENOENT") continue;
                    throw error;
                }
                for (const file of files) {
                    if (!file.isFile() || !file.name.endsWith(".agent.jsonl")) continue;
                    const filePath = path.join(directory, file.name);
                    if (channelId && filePath !== this.getLogFilePath(platform!, channelId)) continue;
                    const legacyAllowed = this.canIdentifyLegacyLogOwner(filePath, channelId, channelType);
                    let content: string;
                    try {
                        content = await fs.readFile(filePath, "utf8");
                    } catch (error) {
                        if (error.code === "ENOENT") continue;
                        throw error;
                    }
                    let unknown = 0;
                    const keep = content
                        .split(/(?<=\n)/)
                        .filter((line) => {
                            if (!line.trim()) return true;
                            let entry: { platform?: unknown; channelId?: unknown; channelType?: unknown } = {};
                            try {
                                entry = JSON.parse(line) || {};
                            } catch {
                                /* 无法解析的旧记录沿用同一归属保护。 */
                            }
                            if (typeof entry.platform === "string" && platform && entry.platform !== platform) return true;
                            if (typeof entry.channelId === "string" && channelId && entry.channelId !== channelId) return true;
                            if (typeof entry.platform !== "string" || typeof entry.channelId !== "string") {
                                if (!legacyAllowed) unknown++;
                                return !legacyAllowed;
                            }
                            const knownType =
                                entry.channelType === "private" || entry.channelType === "guild"
                                    ? entry.channelType
                                    : channelTypes.get(JSON.stringify([entry.platform, entry.channelId]));
                            if (channelType && channelType !== "all" && !knownType) unknown++;
                            return !(
                                (!platform || entry.platform === platform) &&
                                (!channelId || entry.channelId === channelId) &&
                                (!channelType || channelType === "all" || knownType === channelType)
                            );
                        })
                        .join("");
                    if (unknown) {
                        preserved += unknown;
                        this.logger.warn(`旧Agent日志归属不明，保留 ${unknown} 条记录: ${filePath}`);
                    }
                    if (keep === content) continue;
                    if (!keep.trim()) {
                        await fs.rm(filePath, { force: true });
                    } else {
                        const temporary = `${filePath}.${uuidv4()}.tmp`;
                        try {
                            await fs.writeFile(temporary, keep);
                            await fs.rename(temporary, filePath);
                        } finally {
                            await fs.rm(temporary, { force: true });
                        }
                    }
                }
            }
            this.logger.info("已清理指定范围的Agent日志");
            return preserved;
        });
    }

    public async getAgentChannels(knownChannels: Array<{ platform: string; channelId: string }> = []): Promise<Array<{ platform: string; channelId: string }>> {
        const channels = new Map<string, { platform: string; channelId: string }>();
        let directories;
        try {
            directories = await fs.readdir(this.basePath, { withFileTypes: true });
        } catch (error) {
            if (error.code === "ENOENT") return [];
            throw error;
        }
        const add = (channel: { platform: string; channelId: string }) => channels.set(JSON.stringify([channel.platform, channel.channelId]), channel);
        for (const directory of directories) {
            if (!directory.isDirectory()) continue;
            const directoryPath = path.join(this.basePath, directory.name);
            let files;
            try {
                files = await fs.readdir(directoryPath, { withFileTypes: true });
            } catch (error) {
                if (error.code === "ENOENT") continue;
                throw error;
            }
            for (const file of files) {
                if (!file.isFile() || !file.name.endsWith(".agent.jsonl")) continue;
                const filePath = path.join(directoryPath, file.name);
                let content: string;
                try {
                    content = await fs.readFile(filePath, "utf-8");
                } catch (error) {
                    if (error.code === "ENOENT") continue;
                    throw error;
                }
                let identified = false;
                for (const line of content.split("\n")) {
                    try {
                        const entry = JSON.parse(line) as AgentLogEntry;
                        if (typeof entry.platform !== "string" || typeof entry.channelId !== "string") continue;
                        if (this.getLogFilePath(entry.platform, entry.channelId) !== filePath) continue;
                        add({ platform: entry.platform, channelId: entry.channelId });
                        identified = true;
                    } catch {
                        /* 空行或损坏记录不参与会话发现。 */
                    }
                }
                if (identified) continue;
                const known = knownChannels.filter((channel) => this.getLogFilePath(channel.platform, channel.channelId) === filePath);
                if (known.length === 1) {
                    add(known[0]);
                    continue;
                }
                const channelId = path.basename(file.name, ".agent.jsonl");
                // 冒号和下划线在旧文件名中不可区分，不能凭文件名生成错误会话的日记。
                if (known.length > 1 || channelId.includes("_")) {
                    this.logger.warn(`旧日志缺少可确认的会话编号，跳过日记发现: ${filePath}`);
                    continue;
                }
                add({ platform: directory.name, channelId });
            }
        }
        return [...channels.values()];
    }

    public async getAgentHistoryForDateRange(
        platform: string,
        channelId: string,
        startDate: Date,
        endDate: Date,
        knownChannels?: Array<{ platform: string; channelId: string }>,
    ): Promise<AgentLogEntry[]> {
        const filePath = this.getLogFilePath(platform, channelId);
        try {
            const knownOwners =
                knownChannels &&
                new Set(
                    knownChannels
                        .filter((channel) => this.getLogFilePath(channel.platform, channel.channelId) === filePath)
                        .map((channel) => JSON.stringify([channel.platform, channel.channelId])),
                );
            const allowLegacy =
                !knownOwners ||
                (knownOwners.size === 1 && knownOwners.has(JSON.stringify([platform, channelId]))) ||
                (knownOwners.size === 0 && !path.basename(filePath, ".agent.jsonl").includes("_"));
            const content = await fs.readFile(filePath, "utf-8");
            const lines = content.trim().split("\n");
            const entries: AgentLogEntry[] = [];
            for (const line of lines) {
                if (!line) continue;
                const entry = JSON.parse(line) as AgentLogEntry;
                if ((entry.platform === undefined || entry.channelId === undefined) && !allowLegacy) continue;
                if (entry.platform !== undefined && entry.platform !== platform) continue;
                if (entry.channelId !== undefined && entry.channelId !== channelId) continue;
                const entryDate = new Date(entry.timestamp);
                if (entryDate >= startDate && entryDate < endDate) {
                    entries.push(entry);
                }
            }
            return entries;
        } catch (error) {
            if (error.code === "ENOENT") return [];
            this.logger.error(`读取Agent日志失败: ${filePath}`, error);
            return [];
        }
    }
}

function escapeEventData(value: unknown): string {
    const text = JSON.stringify(sanitizeDiagnostic(value)) ?? "";
    return text.slice(0, 5000).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Protect pending pages and the original consumer of any retained consumed page. */
function retainManualRecallReceipts(lines: string[], recent: string[]): string[] {
    const pages = new Map<string, string>();
    const receipts = new Map<string, string>();
    for (const line of lines) {
        try {
            const entry = JSON.parse(line);
            if (!entry || typeof entry !== "object") continue;
            if (entry.type === "agent_observation" && entry.manualRecall === true && typeof entry.turnId === "string")
                pages.set(manualRecallKey(entry, entry.turnId), line);
            if ((entry.type === "agent_thought" || entry.type === "agent_action") && Array.isArray(entry.consumedRecallIds)) {
                for (const id of entry.consumedRecallIds) {
                    if (typeof id === "string" && !receipts.has(manualRecallKey(entry, id))) receipts.set(manualRecallKey(entry, id), line);
                }
            }
        } catch {
            /* Keep malformed lines under the ordinary retention policy. */
        }
    }
    const retained = new Set(recent);
    for (const [id, line] of pages) {
        if (!receipts.has(id)) retained.add(line);
        else if (retained.has(line)) retained.add(receipts.get(id)!);
    }
    return [...retained];
}

function manualRecallKey(entry: Record<string, any>, turnId: string): string {
    return JSON.stringify([entry.platform ?? null, entry.channelId ?? null, turnId]);
}
