import { h, type Command, type Context, type Session } from "koishi";

import { conversationChannelId } from "../shared/utils/conversation-scope";
import { sessionChannelType } from "./channel-metadata";
import { HistoryBackupManager, type BackupTarget } from "./history-backup";
import type { WorldStateService } from "./service";

const limitation =
    "备份包含当前平台与频道的消息、系统事件、L2记忆和L3日记，这四类历史由共库实例共享；备份标记用于核对导出实例。Agent日志仅导出和预检，不恢复；不含配置、人物资料、决策日志、用量统计或持久提醒。";
const count = (value: object) =>
    Object.entries(value)
        .map(([kind, total]) => `${kind}=${total}`)
        .join("，");
function receipt(report: any) {
    const status =
        report.status === "conflict"
            ? "冲突，未写入"
            : report.status === "partial"
              ? "恢复中断，部分记录可能已写入。请先检查备份，再重试。"
              : report.status === "restored"
                ? "四表增量恢复完成"
                : "预检通过";
    const conflicts = report.conflicts
        .slice(0, 10)
        .map((entry: any) => `${entry.kind}:${entry.id}`)
        .join("，");
    return `${status}\n缺失：${count(report.missing)}\n相同：${count(report.identical)}${report.inserted ? `\n本次已确认写入：${count(report.inserted)}` : ""}\n冲突 ${report.conflicts.length} 条${conflicts ? `：${conflicts}` : ""}\nAgent日志 ${report.agentLogs.exported} 条，仅导出和预检，不恢复。${report.metadata?.reason ? `\n${report.metadata.reason}` : ""}`;
}

export function registerHistoryBackup(ctx: Context, command: Command, world: WorldStateService) {
    const targetFor = (session?: Session): BackupTarget => {
        if (!session || !ctx.filter(session) || !world.isChannelAllowed(session)) throw new Error("当前会话未启用历史备份");
        const { platform, selfId } = session;
        const channelId = conversationChannelId(session);
        if (!platform || !channelId || !selfId) throw new Error("当前会话缺少平台、频道或机器人标识");
        const channelType = sessionChannelType(session);
        return { platform, channelId, selfId, ...(channelType ? { channelType } : {}) };
    };
    command
        .subcommand(".backup", "备份当前频道的聊天记录和记忆", { authority: 3 })
        .usage(limitation)
        .action(async ({ session }) => {
            try {
                const target = targetFor(session);
                const saved = await new HistoryBackupManager(ctx, world).save(target);
                return h.text(
                    `已保存备份 ${saved.id}\n文件：${saved.filePath}\n四表：${JSON.stringify(saved.counts)}；Agent日志 ${saved.agentLogs} 条。\n${limitation}`,
                );
            } catch (error) {
                return h.text(`备份失败：${String(error)}`);
            }
        });
    for (const restore of [false, true])
        command
            .subcommand(
                restore ? ".backup.restore [id:string]" : ".backup.check <id:string>",
                restore ? "补回当前频道缺失的记录，保留新消息" : "检查备份与现有记录的差异，不写入数据",
                {
                    authority: 3,
                },
            )
            .usage(
                `${restore ? "备份 ID 可选；history.backup.restore 默认恢复当前频道最新备份（仅选择当前实例、平台及机器人的有效备份）；history.backup.restore <备份ID> 恢复指定备份。无备份时请先执行 history.backup。 " : ""}${limitation} 恢复时只补缺失的记录，保留原时间和备份后的新消息。如果同一 ID 的内容不同，整批取消。写入中断时，部分记录可能已恢复，请先检查再重试。`,
            )
            .action(async ({ session }, id) => {
                try {
                    const target = targetFor(session);
                    const manager = new HistoryBackupManager(ctx, world);
                    const selected = restore && id === undefined ? await manager.loadLatest(target) : { id, input: await manager.load(id) };
                    if (selected === undefined) return h.text("当前频道暂无备份（未找到有效备份），请先执行 history.backup。");
                    const report = restore ? await manager.restore(target, selected.input) : await manager.preflight(target, selected.input);
                    return h.text(`备份 ${selected.id}\n${receipt(report)}`);
                } catch (error) {
                    return h.text(`${restore ? "恢复" : "预检"}失败：${String(error)}`);
                }
            });
}
