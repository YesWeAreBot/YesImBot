import type { HistoryResetScope } from "../contracts/history-reset";
import type { AgentStimulus } from "../world";

export interface PendingAssessmentEntry {
    controller: AbortController;
    stimulus: AgentStimulus<any>;
    token: number;
}

export interface QueuedStimulusEntry {
    stimulus: AgentStimulus<any>;
    ownerId?: string;
    generation?: number;
}

export interface HistoryTargetEntry {
    platform: string;
    channelId: string;
    channelType?: "private" | "guild";
}

/**
 * 统一托管 AgentCore 的运行期多通道状态容器，避免超时、取消或历史重置时出现单点漏删导致的僵尸状态。
 */
export class ChannelRuntimeStore {
    public readonly topicScores = new Map<string, Set<string>>();
    public readonly activeTurns = new Map<string, AbortController>();
    public readonly activeTurnSettlements = new Map<string, Promise<void>>();
    public readonly pendingAssessments = new Map<string, PendingAssessmentEntry>();
    public readonly startupStimuli: QueuedStimulusEntry[] = [];
    public readonly historyTargets = new Map<string, HistoryTargetEntry>();
    public readonly resetStimuli = new Map<string, QueuedStimulusEntry>();
    public readonly resettingHistory = new Set<HistoryResetScope>();
    public readonly continuationReads = new Map<string, Promise<void>>();
    public readonly continuationEpochs = new Map<string, object>();
    public readonly activeDecisionIds = new Map<string, string>();

    public clearStoppedState(cancelAssessment: (channelCid: string) => void, cancelDecision: (decisionId: string) => void): void {
        this.startupStimuli.length = 0;
        this.resetStimuli.clear();
        this.historyTargets.clear();
        for (const channelCid of this.pendingAssessments.keys()) cancelAssessment(channelCid);
        this.activeTurns.forEach((controller) => controller.abort(new Error("插件已停止")));
        this.activeTurns.clear();
        for (const id of this.activeDecisionIds.values()) cancelDecision(id);
        this.activeDecisionIds.clear();
        this.continuationReads.clear();
        this.continuationEpochs.clear();
    }
}
