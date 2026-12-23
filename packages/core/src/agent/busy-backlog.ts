import type { AgentStimulus } from "../world";
import type { AgentBehaviorConfig, BusyFollowUpConfig } from "./config";

export interface BusySignal {
    weight: number;
    directed: boolean;
}

export type ConfirmRead = (messageIds: ReadonlySet<string>) => void;

export interface BusyCandidate {
    stimulus: AgentStimulus<any>;
    stack?: string;
    receivedAt: number;
}

type Entry = BusySignal & { receivedAt: number; trigger: boolean; read: boolean; candidate?: BusyCandidate };

/** Owned by one running user turn. Never infer coverage from time, order, or another turn. */
export class BusyBacklog {
    private readonly entries = new Map<string, Entry>();

    static begin(config: AgentBehaviorConfig, owner: AgentStimulus<any>): BusyBacklog | undefined {
        const options = config.busyFollowUp;
        if (owner.type !== "user_message" || config.newMessageStrategy === "skip" || !options) return;
        if (!options.dedupeRead && options.minMessages == null && options.minWeight == null) return;
        return new BusyBacklog(owner, options);
    }

    private constructor(
        readonly owner: AgentStimulus<any>,
        private readonly options: BusyFollowUpConfig,
    ) {}

    get collecting(): boolean {
        return !!this.options.dedupeRead;
    }

    /** Retain a session only for a schedulable candidate, never for passive traffic. */
    note(item: AgentStimulus<any>, weight: number, candidate?: BusyCandidate, directed = false): "duplicate" | "tracked" | "incomplete" | undefined {
        if (item.type !== "user_message" || item.channelCid !== this.owner.channelCid) return;
        if (!candidate && this.options.minMessages == null && this.options.minWeight == null) return;
        const ids: unknown = item.payload?.messageIds;
        const id = ids == null ? item.session?.messageId : Array.isArray(ids) && ids.length === 1 ? ids[0] : undefined;
        if (typeof id !== "string" || !id.trim() || id.length > 512 || (item.session?.messageId && item.session.messageId !== id)) {
            return "incomplete";
        }
        let entry = this.entries.get(id);
        if (!entry) {
            if (this.entries.size >= 256) {
                return "incomplete";
            }
            entry = {
                receivedAt: candidate?.receivedAt ?? Date.now(),
                weight: Number.isFinite(weight) ? Math.max(0, weight) : 0,
                trigger: false,
                directed: false,
                read: false,
            };
            this.entries.set(id, entry);
        }
        if (candidate) {
            if (entry.trigger) return "duplicate";
            entry.trigger = true;
            entry.receivedAt = candidate.receivedAt;
            entry.directed = directed;
            if (this.collecting) {
                entry.candidate = candidate;
                // A passive observation may have preceded the actual trigger.
                this.entries.delete(id);
                this.entries.set(id, entry);
            }
        }
        return "tracked";
    }

    *candidates() {
        for (const entry of this.entries.values()) {
            if (entry.candidate) yield { ...entry.candidate, read: entry.read };
        }
    }

    readonly confirmRead: ConfirmRead = (ids) => {
        if (!this.options.dedupeRead) return;
        for (const [id, item] of this.entries) if (ids.has(id)) item.read = true;
    };

    reset(): void {
        this.entries.clear();
    }

    cancellationReason(now: number, lifetime: number): "busy_already_read" | "busy_below_threshold" | undefined {
        let count = 0,
            weight = 0,
            triggered = false,
            unreadTrigger = false;
        for (const item of this.entries.values()) {
            if (item.receivedAt + lifetime <= now) continue;
            triggered ||= item.trigger;
            if (item.read) continue;
            if (item.trigger && item.directed) return;
            unreadTrigger ||= item.trigger;
            count++;
            weight += item.weight;
        }
        if (!triggered) return;
        if (!unreadTrigger) return "busy_already_read";
        const { minMessages, minWeight } = this.options;
        if (minMessages == null && minWeight == null) return;
        if (minMessages != null && count >= minMessages) return;
        if (minWeight != null && weight >= minWeight) return;
        return "busy_below_threshold";
    }
}
