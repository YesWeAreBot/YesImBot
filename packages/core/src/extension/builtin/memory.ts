import { Context, h, Schema, Session } from "koishi";

import { Extension, Tool, withInnerThoughts } from "../../extension/decorators";
import { Failed, Success } from "../../extension/helpers";
import { Infer } from "../../extension/types";
import type { ConversationStateInput } from "../../world/conversation-state";
import { ONEBOT_BACKFILL_TIMEOUT_MS } from "../../world/onebot-history";

@Extension({
    name: "memory",
    display: "记忆管理",
    version: "2.0.0",
    description: "管理智能体的记忆",
    author: "MiaowFISH",
    builtin: true,
})
export default class MemoryExtension {
    static readonly Config = Schema.object({
        // topics: Schema.array(Schema.string()).default().description("记忆的主要主题分类。"),
    });

    static readonly inject = ["yesimbot"];

    constructor(
        public ctx: Context,
        public config: any,
    ) {}

    // @Tool({
    //     name: "archival_memory_insert",
    //     description:
    //         "Stores new information into your archival memory. This is for long-term storage of reflections, insights, facts, or any detailed information that doesn't belong in the always-visible core memory.",
    //     parameters: withInnerThoughts({
    //         content: Schema.string()
    //             .required()
    //             .description(
    //                 "The information to store in archival memory. Should be detailed and self-contained for better future retrieval."
    //             ),
    //         metadata: Schema.object(Schema.any).description(
    //             'Optional key-value pairs to categorize the memory. For example: {"source": "conversation:12345", "topic": "machine_learning"}'
    //         ),
    //     }),
    // })
    // async archivalMemoryInsert({ content, metadata }: Infer<{ content: string; metadata?: Record<string, any> }>) {
    //     try {
    //         const result = await this.memoryService.storeInArchivalMemory(content, metadata);
    //         if (!result.success) return Failed(result.message);
    //         return Success(result.message, result.data);
    //     } catch (e) {
    //         return Failed(`Failed to insert into archival memory: ${e.message}`);
    //     }
    // }

    // @Tool({
    //     name: "archival_memory_search",
    //     description:
    //         "Performs a semantic search on your archival memory to find the most relevant information based on a query. Returns a list of the most relevant entries.",
    //     parameters: withInnerThoughts({
    //         query: Schema.string()
    //             .required()
    //             .description("The natural language query to search for relevant memories."),
    //         top_k: Schema.number()
    //             .default(10)
    //             .max(50)
    //             .description("Maximum number of results to return (default: 10)."),
    //         similarity_threshold: Schema.number()
    //             .min(0)
    //             .max(1)
    //             .description("Minimum similarity score (0 to 1) for a result to be included."),
    //         filterMetadata: Schema.object(Schema.any).description(
    //             "Optional key-value pairs to filter entries by their metadata."
    //         ),
    //     }),
    // })
    // async archivalMemorySearch(
    //     args: Infer<{
    //         query: string;
    //         top_k?: number;
    //         similarity_threshold?: number;
    //         filterMetadata?: Record<string, any>;
    //     }>
    // ) {
    //     const { query, top_k, similarity_threshold, filterMetadata } = args;
    //     try {
    //         const searchResult = await this.memoryService.searchArchivalMemory(query, {
    //             topK: top_k,
    //             similarityThreshold: similarity_threshold,
    //             filterMetadata: filterMetadata,
    //         });

    //         if (searchResult.results.length === 0) {
    //             return Success("No relevant memories found in archival memory for your query.");
    //         }

    //         // const formattedResults = searchResult.results
    //         //     .map((entry) => this.memoryService.archivalStore.renderEntryText(entry))
    //         //     .join("\n---\n");

    //         return Success({
    //             summary: `Found ${searchResult.results.length} relevant memories (out of ${searchResult.total} total).`,
    //             results: searchResult.results,
    //         });
    //     } catch (e) {
    //         return Failed(`Failed to search archival memory: ${e.message}`);
    //     }
    // }

    @Tool({
        name: "conversation_search",
        modelReplacement: "memory_recall",
        readOnly: true,
        description:
            "Searches your raw conversation history (recall memory). Useful for finding specific keywords, names, or direct quotes from past conversations.",
        parameters: withInnerThoughts({
            query: Schema.string().required().description("The search term to find in past messages. This is a keyword-based search."),
            limit: Schema.number().min(1).default(10).max(20).description("Maximum number of messages to return (default: 10, max: 20)."),
            offset: Schema.number().min(0).step(1).default(0).description("分页位置；用返回的 nextOffset 继续"),
            channel_id: Schema.string().description("Optional: Filter by a specific channel ID."),
            user_id: Schema.string().description("Optional: Filter by messages sent by a specific user ID (not the bot's own ID)."),
        }),
    })
    async conversationSearch(args: Infer<{ query: string; limit?: number; offset?: number; channel_id?: string; user_id?: string }>) {
        const { session } = args;
        if (!session) return Failed("session 不可用");
        try {
            if (args.channel_id && args.channel_id !== session.channelId) return Failed("聊天召回仅限当前频道；跨频道请使用已配置共同域的 person_recall");
            const result = await this.ctx.yesimbot.world.recallContext(session, {
                kind: "messages",
                query: args.query,
                limit: args.limit ?? 10,
                offset: args.offset,
                userId: args.user_id,
            });
            return Success(result);
        } catch (error) {
            return Failed(`召回失败：${String(error)}`);
        }
    }
    @Tool({
        name: "conversation_read",
        readOnly: true,
        description:
            "按当前会话消息 ID 读取完整原始消息及前后文；按时间和 ID 稳定排序，保留 XML/媒体和引用关系。前后最多各 50 条，每页最多 20 条，用 nextOffset 继续；窗口外用 before/after.nextAnchorId 继续。重复读取同一 sourceIdentity 不构成新证据。",
        parameters: withInnerThoughts({
            message_id: Schema.string().required().description("当前会话中的原始消息 ID"),
            before: Schema.number().min(0).max(50).step(1).default(5),
            after: Schema.number().min(0).max(50).step(1).default(5),
            offset: Schema.number().min(0).step(1).default(0),
            limit: Schema.number().min(1).max(20).step(1).default(20),
        }),
    })
    async conversationRead(args: Infer<{ message_id: string; before?: number; after?: number; offset?: number; limit?: number }>) {
        if (!args.session) return Failed("session 不可用");
        try {
            return Success(
                await this.ctx.yesimbot.world.readMessageWindow(args.session, {
                    messageId: args.message_id,
                    before: args.before,
                    after: args.after,
                    offset: args.offset,
                    limit: args.limit,
                }),
            );
        } catch (error) {
            return Failed(`消息读取失败：${String(error)}`);
        }
    }

    @Tool({
        name: "conversation_backfill",
        isSupported: (session) => session.platform === "onebot" && typeof session.bot?.internal?._get === "function",
        timeout: () => ONEBOT_BACKFILL_TIMEOUT_MS + 1000,
        readOnly: true,
        isAvailable(this: MemoryExtension) {
            return !!this.ctx.yesimbot?.world?.config?.onebotHistory?.enabled;
        },
        description: "从当前 OneBot 会话补录近期平台历史，或按消息 ID 补录一条遗漏消息。补录后用 conversation_read 查询原文；不会触发旧消息的回复。",
        parameters: withInnerThoughts({
            message_id: Schema.string().description("可选。当前会话中的原始消息 ID；留空检查近期历史"),
        }),
    })
    async conversationBackfill({ session, message_id, toolContext }: Infer<{ message_id?: string }>) {
        if (!session) return Failed("session 不可用");
        try {
            const result = await this.ctx.yesimbot.world.refreshOneBotHistory(session, message_id, toolContext?.signal);
            if (result.failed && !result.stored) return Failed(`历史补录未写入：${JSON.stringify(result)}`);
            return Success({ ...result, outcome: result.failed ? "partial" : result.stored ? "stored" : "no_change" });
        } catch (error) {
            return Failed(`OneBot 历史补录失败：${String(error)}`);
        }
    }

    @Tool({
        name: "conversation_state_read",
        readOnly: true,
        description: "读取当前会话显式保存的工作话题和未决问题（不是事实断言）；无已验证来源时返回 unknown。使用返回 revision 进行替换更新。",
        parameters: withInnerThoughts({}),
    })
    async conversationStateRead(args: Infer<{}>) {
        if (!args.session) return Failed("session 不可用");
        try {
            return Success(await this.ctx.yesimbot.world.getConversationState(args.session));
        } catch (error) {
            return Failed(`工作状态读取失败：${String(error)}`);
        }
    }

    @Tool({
        name: "conversation_state_update",
        description:
            "显式完整替换当前会话工作话题/未决问题；不自动推断事实。非空状态须引用当前会话中 1–10 个现存原始消息 ID，并提交读取到的 expectedRevision（初始 0）。空 topic/issues 和空来源数组可清空；省略字段按空替换。启用会话续接后，可用 followUp 登记等待指定用户的后续消息；这只申请处理机会，仍可选择沉默，发送给他人的消息不会命中。省略 followUp 会清除此前等待。",
        parameters: withInnerThoughts({
            topic: Schema.string().max(1000),
            openIssues: Schema.array(Schema.string().max(500)).max(10),
            sourceMessageIds: Schema.array(Schema.string()).max(10).required(),
            expectedRevision: Schema.number().min(0).step(1).required(),
            followUp: Schema.object({
                attentionOnly: Schema.boolean().description(
                    "只关注，不唤醒、不增加回复意愿。启用发送后复查时，仅帮助判断本轮原提问者的新补充是否值得再看；随时间衰减。",
                ),
                userIds: Schema.array(Schema.string().max(255)).min(1).max(10).required().description("等待的用户 ID"),
                durationSeconds: Schema.number().min(1).max(86400).required().description("等待有效时间（秒），不超过管理者配置上限"),
            }),
        }),
    })
    async conversationStateUpdate(args: Infer<ConversationStateInput>) {
        if (!args.session) return Failed("session 不可用");
        try {
            return Success(
                await this.ctx.yesimbot.world.updateConversationState(args.session, {
                    topic: args.topic,
                    openIssues: args.openIssues,
                    sourceMessageIds: args.sourceMessageIds,
                    expectedRevision: args.expectedRevision,
                    followUp: args.followUp,
                }),
            );
        } catch (error) {
            return Failed(`工作状态更新失败：${String(error)}`);
        }
    }

    @Tool({
        name: "memory_recall",
        supersedes: ["conversation_search"],
        readOnly: (params) => params.display === undefined || params.display === false,
        description:
            "用 kind=messages 和 query 在当前会话搜索原始消息，或选择 l2 摘要、l3 日记。返回完整原文，hasMore 时用 nextOffset 继续。只有 display=true 会同时向聊天窗口发送原文。",
        parameters: withInnerThoughts({
            kind: Schema.union(["messages", "l2", "l3"]).default("l3"),
            id: Schema.string().description("可选：按召回记录 ID 读取完整条目"),
            query: Schema.string().description("可选关键词，按字面匹配"),
            start: Schema.string().description("可选开始日期或时间"),
            end: Schema.string().description("可选结束日期或时间"),
            user_id: Schema.string().description("messages 可按发送者 ID 筛选"),
            offset: Schema.number().min(0).step(1).default(0),
            limit: Schema.number().min(1).max(20).step(1).default(6),
            display: Schema.boolean().default(false).description("是否同时向当前聊天窗口显示原文"),
        }),
    })
    async memoryRecall(
        args: Infer<{
            kind?: "messages" | "l2" | "l3";
            id?: string;
            query?: string;
            start?: string;
            end?: string;
            user_id?: string;
            offset?: number;
            limit?: number;
            display?: boolean;
        }>,
    ) {
        const { session } = args;
        if (!session) return Failed("session 不可用");
        try {
            const result = await this.ctx.yesimbot.world.recallContext(session, { ...args, userId: args.user_id });
            return this.withDisplay(session, result, args.display);
        } catch (error) {
            return Failed(`召回失败：${String(error)}`);
        }
    }

    @Tool({
        name: "l3_diary_generate",
        description:
            "手动触发当前频道 L3 日记，日期默认今天；读取完整生成结果到下一轮上下文。需要已启用 L3，不覆盖旧日记。没有新消息或材料不足时不生成。display 只控制聊天窗口显示。",
        parameters: withInnerThoughts({
            date: Schema.string().description("可选 YYYY-MM-DD，服务器本地日期"),
            display: Schema.boolean().default(false),
        }),
    })
    async generateDiary(args: Infer<{ date?: string; display?: boolean }>) {
        const { session } = args;
        if (!session) return Failed("session 不可用");
        try {
            const result = await this.ctx.yesimbot.world.triggerDiary(session, args.date);
            return this.withDisplay(session, result, args.display);
        } catch (error) {
            return Failed(`L3 触发失败：${String(error)}`);
        }
    }

    private async withDisplay(session: Session, result: unknown, display?: boolean) {
        if (!display) return Success(result, { display: "silent" });
        try {
            await this.displayRecall(session, result);
            return Success(result, { display: "sent" });
        } catch (error) {
            return Success(result, { display: "failed", displayError: String(error) });
        }
    }

    private async displayRecall(session: Session, result: unknown) {
        const text = Array.from(JSON.stringify(result, null, 2));
        for (let i = 0; i < text.length; i += 3000) await session.send(h.text(text.slice(i, i + 3000).join("")));
    }
}
