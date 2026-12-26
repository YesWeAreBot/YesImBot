import { createHash } from "node:crypto";

import type { Context } from "koishi";

const table = "worldstate.history_floors";
type Scope = { platform: string; channelId: string } | { type: "all" | "private" | "guild" };
declare module "koishi" {
    interface Tables {
        [table]: { id: string; floor: number; pending: boolean };
    }
}
export function registerHistoryFloors(ctx: Context) {
    ctx.model.extend(table, { id: "string(64)", floor: "double", pending: "boolean" }, { primary: "id" });
}
const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const clearKey = (scope: Scope) => ("type" in scope ? key("clear", scope.type) : key("clear", scope.platform, scope.channelId));
const valid = (v: number) => {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error("历史水位无效");
    return v;
};
type DB = Context["database"];
async function advance(db: DB, id: string, floor: number, pending = false) {
    const [old] = await db.get(table, { id });
    await db.upsert(table, [{ id, floor: Math.max(valid(floor), old ? valid(old.floor) : 0), pending }]);
}
// Called inside the exclusive maintenance barrier. A crash must never reopen erased history.
export async function fenceClear(db: DB, scope: Scope, pending: boolean) {
    await advance(db, clearKey(scope), (Math.floor(Date.now() / 1000) + 1) * 1000, pending);
}
export async function fenceRetention(db: DB, cutoff: number) {
    await advance(db, key("retention"), Math.max(0, cutoff));
}
export async function firstObservation(db: DB, self: string, channel: string, at: number) {
    const id = key("start", "onebot", self, channel);
    const [row] = await db.get(table, { id });
    if (row) return valid(row.floor);
    try {
        await db.create(table, { id, floor: valid(at), pending: false });
        return at;
    } catch (error) {
        const [other] = await db.get(table, { id });
        if (!other) throw error;
        return valid(other.floor);
    }
}
export async function readFloors(db: DB, channelId: string, direct: boolean) {
    const retention = key("retention");
    const ids = [retention, clearKey({ type: "all" }), clearKey({ type: direct ? "private" : "guild" }), clearKey({ platform: "onebot", channelId })];
    const rows = await db.get(table, { id: { $in: ids } });
    let clear = 0,
        expired = 0;
    for (const row of rows) {
        if (row.pending) throw new Error("历史清理尚未确认完成，已暂停补录");
        if (row.id === retention) expired = valid(row.floor);
        else clear = Math.max(clear, valid(row.floor));
    }
    return { clear, expired };
}
