import type { Logger, Session } from "koishi";

import { assertReplyTurn } from "../contracts/reply-turn";
import type { ToolService } from "../extension";
import { isReadOnlyTool } from "../extension/helpers";
import { recordConversationReport } from "../logger/conversation-report";
import { conversationChannelId } from "../shared/utils/conversation-scope";
import type { AgentResponse, WorldStateService } from "../world";
import type { InteractionManager } from "../world/interaction-manager";

export type ReplySilence = "explicit_silence" | "empty_send";
export type ReplyTurnOutcome = "cancelled" | "partial_delivery" | "failed" | "sent" | "no_reply" | ReplySilence;

export const replyTurnOutcomeLabel: Record<ReplyTurnOutcome, string> = {
    cancelled: "已取消",
    partial_delivery: "部分送达后失败",
    failed: "失败",
    sent: "已确认发送",
    no_reply: "无消息发送",
    explicit_silence: "模型主动沉默",
    empty_send: "合法空发送",
};

export interface SendCheckpoint {
    beforeSend: (message: string, renderedIds?: readonly string[]) => Promise<boolean>;
    refreshed?: boolean;
    committed: boolean;
}

export interface ActionExecutionOutcome {
    refresh?: boolean;
    replySent: boolean;
    retryRead: boolean;
    stop: boolean;
    failed?: boolean;
    silence?: ReplySilence;
}

/** Validate the complete model plan before any real action is admitted. */
export function jsonPlanError(value: unknown): string | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "Response must be an object.";
    const data = value as Record<string, unknown>;
    if (!data.thoughts || typeof data.thoughts !== "object" || Array.isArray(data.thoughts)) return "thoughts must be an object.";
    if (!Array.isArray(data.actions)) return "actions must be an array.";
    for (const [index, item] of data.actions.entries()) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return `actions[${index}] must be an object.`;
        const action = item as Record<string, unknown>;
        if (typeof action.function !== "string" || !action.function.trim()) return `actions[${index}].function must be a nonempty string.`;
        if (action.params !== undefined && (!action.params || typeof action.params !== "object" || Array.isArray(action.params)))
            return `actions[${index}].params must be an object when provided.`;
    }
}

/**
 * 负责单轮心跳中的动作执行、只读判定、发送确认追踪与观测落库。
 */
export class ActionExecutor {
    constructor(
        private readonly logger: Logger,
        private readonly toolService: ToolService,
        private readonly interactionManager: InteractionManager,
        private readonly world: WorldStateService,
    ) {}

    private async invokeAction(
        turnId: string,
        action: { function: string; params: Record<string, unknown> },
        session: Session,
        attachedImageIds: readonly string[] = [],
        actionId?: string,
    ) {
        recordConversationReport("tool_call", { turnId, actionId, ...action });
        const result = await this.toolService.invoke(action.function, action.params, session, { requestId: turnId, actionId, attachedImageIds });
        recordConversationReport("tool_result", { turnId, actionId, function: action.function, result });
        return result;
    }

    private isReadOnlyAction(name: string, session: Session, params: Record<string, unknown>): boolean {
        const tool = this.toolService.getTool?.(name, session);
        return isReadOnlyTool(tool, params);
    }

    private async recordToolObservation(actionId: string, session: Session, observation: any): Promise<void> {
        const write = () => this.interactionManager.recordObservation(actionId, session.platform, conversationChannelId(session)!, observation);
        const generation = observation.result?.historyGeneration;
        if (!Number.isSafeInteger(generation)) return write();
        const world = this.world;
        if (
            !world?.l2_manager ||
            !(await world.l2_manager.writeMemory({ platform: session.platform, channelId: conversationChannelId(session)! }, generation, write))
        ) {
            throw new Error("召回后历史已清除，请重新召回");
        }
    }

    public async executeActions(
        turnId: string,
        session: Session,
        actions: AgentResponse["actions"],
        onReplySent: () => void,
        attachedImageIds: readonly string[] = [],
        // JSON records consumption on the thought; native calls have no separate thought.
        native?: {
            manualRecallIds: string[];
            consumedSourceIds: string[];
            recordResult: (name: string, status: string) => void;
        },
        checkpoint?: SendCheckpoint,
        renderedIds?: readonly string[],
    ): Promise<ActionExecutionOutcome> {
        if (actions.length === 0) {
            this.logger.debug("无动作需要执行");
            return { replySent: false, retryRead: false, stop: false };
        }

        const { platform } = session;
        const channelId = conversationChannelId(session)!;
        let replySent = false;
        let sideEffectAttempted = false;

        for (const action of actions) {
            if (!action.function) continue;
            assertReplyTurn();
            // Only the final local text send may be withheld. Never split a write plan or invent an action receipt.
            if (checkpoint && !checkpoint.committed && !checkpoint.refreshed && action === actions.at(-1) && action.function === "send_message") {
                const { message, target, self_id, target_type, guild_id } = action.params;
                if (
                    typeof message === "string" &&
                    message.split("<sep/>").some((part) => part.trim()) &&
                    target == null &&
                    self_id == null &&
                    target_type == null &&
                    guild_id == null
                ) {
                    const refresh = await checkpoint.beforeSend(message, renderedIds);
                    assertReplyTurn();
                    if (refresh) {
                        checkpoint.refreshed = true;
                        return { replySent: false, retryRead: false, stop: true, refresh: true };
                    }
                }
            }
            const actionId = await this.interactionManager.recordAction(
                turnId,
                platform,
                channelId,
                action,
                native?.manualRecallIds,
                native?.consumedSourceIds,
            );
            assertReplyTurn();
            const readOnly = this.isReadOnlyAction(action.function, session, action.params);
            if (!readOnly) sideEffectAttempted = true;
            if (checkpoint && (!readOnly || action.function === "send_message")) checkpoint.committed = true;
            const result = await this.invokeAction(turnId, action, session, attachedImageIds, actionId);
            assertReplyTurn();
            native?.recordResult(action.function, result.status);
            if (
                action.function === "send_message" &&
                result.metadata?.intentionalSilence !== true &&
                (result.status === "success" || result.metadata?.delivery?.messageIds?.some((id: unknown) => typeof id === "string" && id.trim()))
            ) {
                replySent = true;
                onReplySent();
            }
            await this.recordToolObservation(actionId, session, {
                turnId,
                function: action.function,
                ...(native ? { params: action.params } : {}),
                status: result.status,
                result: result.result,
                error: result.error,
                metadata: result.metadata,
            });
            if (action.function === "send_message" && result.status === "success" && result.metadata?.intentionalSilence === true)
                return { replySent, retryRead: false, stop: true, silence: "empty_send" };
            if (result.status !== "success") {
                this.logger.warn(
                    `工具失败 | 工具: ${action.function} | 类型: ${result.error?.code ?? result.error?.name ?? "ToolError"} | ${result.error?.message ?? "未知错误"}`,
                );
                return { replySent, retryRead: readOnly && !sideEffectAttempted, stop: !readOnly || sideEffectAttempted, failed: true };
            }
        }
        return { replySent, retryRead: false, stop: false };
    }
}
