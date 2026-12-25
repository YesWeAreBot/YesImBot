import type { AgentStimulus } from "../world";
import type { AgentBehaviorConfig, BusyFollowUpConfig } from "./config";
import { extractSessionMentions } from "./mention";

export function refreshEnabled(options?: BusyFollowUpConfig): boolean {
    return !!(options?.afterSendRefresh || options?.beforeSendRefresh || options?.betweenSegmentsRefresh);
}

export interface BusySignal {
    weight: number;
    directed: boolean;
    refreshAllowed?: boolean;
}

export type RefreshProbe = (seen: ReadonlySet<string>, visible?: ReadonlySet<string>, after?: number) => string[];
export type ConfirmRead = (messageIds: ReadonlySet<string>, reviewed?: ReadonlySet<string>) => void;

export interface BusyCandidate {
    stimulus: AgentStimulus<any>;
    stack?: string;
    receivedAt: number;
}

type Entry = BusySignal & { addressedElsewhere: boolean; sameAuthor: boolean; receivedAt: number; trigger: boolean; read: boolean; candidate?: BusyCandidate };

/** Owned by one running user turn. Never infer coverage from time, order, or another turn. */
export class BusyBacklog {
    private readonly entries = new Map<string, Entry>();

    static begin(config: AgentBehaviorConfig, owner: AgentStimulus<any>): BusyBacklog | undefined {
        const options = config.busyFollowUp;
        if (owner.type !== "user_message" || config.newMessageStrategy === "skip" || !options) return;
        if (!refreshEnabled(options) && !options.dedupeRead && options.minMessages == null && options.minWeight == null) return;
        return new BusyBacklog(owner, options, config.newMessageStrategy === "deferred" ? (config.deferredMaxWaitSeconds ?? 180) : Infinity);
    }

    private constructor(
        readonly owner: AgentStimulus<any>,
        private readonly options: BusyFollowUpConfig,
        private readonly defaultWait: number,
    ) {}

    get collecting(): boolean {
        return !!(refreshEnabled(this.options) || this.options.dedupeRead);
    }

    /** Retain a session only for a schedulable candidate, never for passive traffic. */
    note(
        item: AgentStimulus<any>,
        weight: number,
        candidate?: BusyCandidate,
        directed = false,
        refreshAllowed = true,
    ): "duplicate" | "tracked" | "incomplete" | undefined {
        if (item.type !== "user_message" || item.channelCid !== this.owner.channelCid) return;
        if (!candidate && !refreshEnabled(this.options) && this.options.minMessages == null && this.options.minWeight == null) return;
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
            const mentions = this.options.afterSendRefresh && item.session ? extractSessionMentions(item.session) : undefined;
            entry = {
                addressedElsewhere: !!(
                    mentions?.mentionsOther ||
                    mentions?.mentionsAll ||
                    (item.session?.quote?.user?.id && item.session.quote.user.id !== item.session.selfId)
                ),
                sameAuthor:
                    refreshAllowed &&
                    !!this.owner.session?.userId &&
                    item.session?.userId === this.owner.session.userId &&
                    item.historyGeneration === this.owner.historyGeneration,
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

    /** Probe only; read acknowledgement waits for a completed decision. */
    readonly refreshIds: RefreshProbe = (seen, visible, after) => {
        if (!refreshEnabled(this.options)) return [];
        const { minMessages, minWeight, maxWaitSeconds } = this.options;
        const seconds = maxWaitSeconds ?? this.defaultWait;
        const cutoff = Date.now() - seconds * 1000;
        const ids: string[] = [];
        let weight = 0,
            directed = false;
        for (const [id, item] of this.entries) {
            if ((visible && !visible.has(id)) || !item.sameAuthor || item.receivedAt <= cutoff || seen.has(id) || id === this.owner.session.messageId) continue;
            if (after !== undefined && (item.addressedElsewhere || (!item.trigger && !(after > 0)))) continue;
            ids.push(id);
            weight += item.weight;
            directed ||= item.directed;
        }
        if (after !== undefined && after > 0) {
            // A passive supplement needs progressively more evidence as attention fades.
            if (!ids.some((id) => this.entries.get(id)?.trigger) && ids.length * after < 0.5) return [];
            weight += after;
        }
        if (!directed && (minMessages != null || minWeight != null) && ids.length < (minMessages ?? Infinity) && weight < (minWeight ?? Infinity)) return [];
        return ids;
    };

    readonly confirmRead: ConfirmRead = (ids, reviewed) => {
        if (!this.collecting) return;
        for (const [id, item] of this.entries) {
            const covered = this.options.dedupeRead || (item.sameAuthor && reviewed?.has(id));
            if (covered && ids.has(id)) item.read = true;
        }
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
