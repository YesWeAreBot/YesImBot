import type { Context } from "koishi";

export const commandDescriptions: Record<string, [string, string]> = {
    chat: ["管理聊天回复", "Manage replies"],
    "chat.pause": ["暂停回复，可指定时长", "Pause replies for a specified duration"],
    "chat.resume": ["恢复回复", "Resume replies"],
    "chat.status": ["查看是否已暂停回复", "Check whether replies are paused"],
    "chat.decision": ["查看当前会话的回复决策", "See why the bot responded or stayed silent"],
    "chat.decisions": ["查看本地保存的回复决策", "Browse saved reply decisions"],
    conf: ["查看和修改配置", "View or edit settings"],
    "conf.check": ["检查模型与任务配置，不发送请求", "Check models and task assignments without sending requests"],
    "conf.list": ["查看可修改的配置项、类型和当前状态", "List editable settings, types and status"],
    "conf.get": ["查看配置值，隐藏凭据和地址", "Show a setting with credentials and addresses hidden"],
    "conf.set": ["检查并修改配置值", "Validate and update a setting"],
    tool: ["管理工具", "Manage tools"],
    "tool.tasks": ["查看本会话的后台任务", "List background tasks in this conversation"],
    "tool.tasks.cancel": ["取消本会话的后台任务", "Cancel a background task in this conversation"],
    "tool.list": ["列出可用工具", "List available tools"],
    "tool.info": ["查看工具详情", "Show tool details"],
    "tool.invoke": ["调用指定工具", "Run a tool"],
    "tool.delete": ["移除已注册的工具", "Unregister a tool"],
    extension: ["管理扩展", "Manage extensions"],
    "extension.list": ["列出已加载的扩展", "List loaded extensions"],
    "extension.set": ["启用或停用扩展", "Enable or disable an extension"],
    "extension.enable": ["启用扩展", "Enable an extension"],
    "extension.disable": ["停用扩展", "Disable an extension"],
    history: ["管理聊天记录、日记和备份", "Manage chat history, diaries and backups"],
    "history.recall": ["查找原消息并加入当前上下文", "Find original messages and add them to the current context"],
    "history.diary": ["生成指定日期的日记并加入当前上下文", "Generate a diary for a date and add it to the current context"],
    "history.count": ["统计所选频道的消息数", "Count saved messages in the selected channel"],
    "history.clear": ["删除所选频道的历史记录", "Delete history in the selected channel"],
    "history.backup": ["备份当前频道的聊天记录和记忆", "Back up messages and memories for this channel"],
    "history.backup.check": ["比较备份和现有记录，不写入数据", "Compare a backup with current records without writing data"],
    "history.backup.restore": ["补回缺失的记录，保留新消息", "Restore missing records without replacing newer messages"],
    "history.tokens": ["查看当前实例的用量统计", "View usage for this plugin instance"],
    "history.context": ["查看当前实例的上下文", "Inspect the current context for this plugin instance"],
};

export function registerCommandDescriptions(ctx: Context) {
    if (!ctx.i18n?.define) return;
    for (const [index, locale] of ["zh-CN", "en-US"].entries()) {
        const entries = Object.fromEntries(Object.entries(commandDescriptions).map(([name, texts]) => ["commands." + name + ".description", texts[index]]));
        ctx.i18n.define(locale, entries);
    }
}
