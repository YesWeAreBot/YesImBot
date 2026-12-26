import type { Context } from "koishi";

export const commandDescriptions: Record<string, [string, string]> = {
    chat: ["回复管理", "Manage replies"],
    "chat.pause": ["暂停回复", "Pause replies"],
    "chat.resume": ["恢复回复", "Resume replies"],
    "chat.status": ["查看暂停状态", "Reply pause status"],
    "chat.decision": ["查看最近回复决策", "Latest reply decision"],
    "chat.decisions": ["查看历史回复决策", "Saved reply decisions"],
    conf: ["配置管理", "Manage settings"],
    "conf.check": ["检查模型配置", "Check model config"],
    "conf.list": ["列出配置项", "List settings"],
    "conf.get": ["查看配置值", "Get a setting"],
    "conf.set": ["修改配置值", "Update a setting"],
    tool: ["工具管理", "Manage tools"],
    "tool.tasks": ["查看后台任务", "List background tasks"],
    "tool.tasks.cancel": ["取消后台任务", "Cancel a background task"],
    "tool.list": ["列出工具", "List tools"],
    "tool.info": ["查看工具详情", "Show tool details"],
    "tool.invoke": ["调用工具", "Run a tool"],
    "tool.delete": ["卸载工具", "Unload a tool"],
    extension: ["扩展管理", "Manage extensions"],
    "extension.list": ["列出扩展", "List extensions"],
    "extension.set": ["开关扩展", "Toggle an extension"],
    "extension.enable": ["启用扩展", "Enable an extension"],
    "extension.disable": ["停用扩展", "Disable an extension"],
    history: ["历史与记忆管理", "History and memory"],
    "history.recall": ["召回历史原文", "Recall past messages"],
    "history.diary": ["生成每日日记", "Generate daily summary"],
    "history.count": ["统计消息数", "Count messages"],
    "history.clear": ["清空历史记录", "Clear history"],
    "history.backup": ["备份频道历史", "Back up channel history"],
    "history.backup.check": ["预检备份差异", "Check a backup"],
    "history.backup.restore": ["恢复缺失历史（保留新消息）", "Restore missing history"],
    "history.tokens": ["查看用量统计", "Usage stats"],
    "history.context": ["查看当前上下文", "Inspect context"],
};

export function registerCommandDescriptions(ctx: Context) {
    if (!ctx.i18n?.define) return;
    for (const [index, locale] of ["zh-CN", "en-US"].entries()) {
        const entries = Object.fromEntries(Object.entries(commandDescriptions).map(([name, texts]) => ["commands." + name + ".description", texts[index]]));
        ctx.i18n.define(locale, entries);
    }
}
