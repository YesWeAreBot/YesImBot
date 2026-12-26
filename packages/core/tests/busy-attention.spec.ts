import { expect, it } from "vitest";

import { BusyBacklog } from "../src/agent/busy-backlog";
import { attentionStrength } from "../src/agent/heartbeat-processor";
const state = {
    unknown: false,
    sourceProvenance: "explicit_scoped_tool_state_not_verified_fact" as const,
    sourceMessageIds: ["start"],
    updatedAt: new Date(1000).toISOString(),
    followUp: { userIds: ["alice"], attentionOnly: true, expiresAt: 11000 },
};
function input(messageId: string, userId = "alice", generation = 1) {
    return {
        type: "user_message",
        channelCid: "room",
        historyGeneration: generation,
        session: { messageId, userId, selfId: "bot", elements: [], stripped: {} },
    } as any;
}
function backlog() {
    return BusyBacklog.begin({ newMessageStrategy: "immediate", busyFollowUp: { afterSendRefresh: true } } as any, input("start"))!;
}
it("decays only for the owner with a verified source and expires without a timer", () => {
    expect(attentionStrength(state, "alice", true, 1000)).toBe(1);
    expect(attentionStrength(state, "alice", true, 6000)).toBe(0.5);
    expect(attentionStrength(state, "alice", true, 11000)).toBe(0);
    expect(attentionStrength(state, "alice", false, 1000)).toBe(0);
    expect(attentionStrength(state, "bob", true, 1000)).toBe(0);
    expect(attentionStrength({ ...state, sourceMessageIds: [] }, "alice", true, 1000)).toBe(0);
});
it("does not borrow another participant's attention or revive a cleared generation", () => {
    const b = backlog();
    const other = input("addressed");
    other.session.quote = { user: { id: "bob" } };
    for (const item of [input("owner"), input("foreign", "bob"), input("old", "alice", 0), other]) b.note(item, 1);
    expect(b.refreshIds(new Set(), undefined, 0)).toEqual([]);
    expect(b.refreshIds(new Set(), undefined, 0.2)).toEqual([]);
    expect(b.refreshIds(new Set(), undefined, 1)).toEqual(["owner"]);
    expect(b.refreshIds(new Set(["owner"]), undefined, 1)).toEqual([]);
    expect([...b.candidates()]).toEqual([]);
});
it("only settles an actual trigger after acknowledgement, not on probe", () => {
    const b = backlog(),
        stimulus = input("late");
    b.note(stimulus, 1, { stimulus, receivedAt: Date.now() });
    expect(b.refreshIds(new Set(), undefined, 0)).toEqual(["late"]);
    expect(b.refreshIds(new Set(), new Set(), 0)).toEqual([]);
    expect([...b.candidates()][0].read).toBe(false);
    b.confirmRead(new Set(["late"]), new Set(["late"]));
    expect([...b.candidates()][0].read).toBe(true);
});
