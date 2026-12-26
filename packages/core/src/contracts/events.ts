import type { Session } from "koishi";

import type { HistoryResetScope } from "./history-reset";

export interface AgentBotMutedEvent {
    platform: string;
    channelId: string;
    mutedUntil: number;
}

export interface AgentStimulusEvent<T = unknown> {
    type: string;
    channelCid: string;
    session: Session;
    priority: number;
    payload?: T;
    historyGeneration?: number;
}

export interface CoreEventMap {
    "agent/bot-muted": (payload: AgentBotMutedEvent) => void;
    "agent/stimulus": (session: Session, stimulus: AgentStimulusEvent, ownerId?: string) => void;
    "history/reset": (scope: HistoryResetScope) => void;
}
