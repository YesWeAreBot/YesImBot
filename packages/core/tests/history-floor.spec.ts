import memory from "@koishijs/plugin-database-memory";
import { Context } from "koishi";
import { expect, it, onTestFinished } from "vitest";

import { firstObservation, fenceClear, fenceRetention, readFloors, registerHistoryFloors } from "../src/world/history-floor";

async function fixture() {
    const app = new Context();
    app.plugin(memory);
    registerHistoryFloors(app);
    await app.start();
    onTestFinished(() => app.stop());
    await app.database.prepared();
    return app.database;
}
it("shares clear scopes but keeps observation per account and channel", async () => {
    const db = await fixture();
    expect(await firstObservation(db, "a", "room", 1000)).toBe(1000);
    expect(await firstObservation(db, "a", "room", 3000)).toBe(1000);
    expect(await firstObservation(db, "b", "room", 3000)).toBe(3000);
    expect(await firstObservation(db, "a", "other", 4000)).toBe(4000);
    const scope = { platform: "onebot", channelId: "room" };
    await fenceClear(db, scope, true);
    await expect(readFloors(db, "room", false)).rejects.toThrow("暂停补录");
    expect((await readFloors(db, "other", false)).clear).toBe(0);
    const now = Date.now();
    await fenceClear(db, scope, false);
    expect((await readFloors(db, "room", false)).clear).toBeGreaterThan(now);
    await fenceClear(db, { type: "guild" }, false);
    expect((await readFloors(db, "other", false)).clear).toBeGreaterThan(now);
    expect((await readFloors(db, "direct", true)).clear).toBe(0);
    await fenceClear(db, { type: "all" }, false);
    expect((await readFloors(db, "direct", true)).clear).toBeGreaterThan(now);
});
it("never moves the retention boundary backwards", async () => {
    const db = await fixture();
    await fenceRetention(db, 3000);
    await fenceRetention(db, 2000);
    expect(await readFloors(db, "room", false)).toEqual({ clear: 0, expired: 3000 });
});
