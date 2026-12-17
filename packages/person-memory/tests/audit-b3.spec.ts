import { it, expect } from "vitest";

import { prepareHistoryReset } from "../../core/src/contracts/history-reset";
import { PersonHistoryReset } from "../src/history-reset";
import { apply } from "../src/index";
import { recentPeople, resolveSharedRef } from "../src/shared-runtime";
import { accountRef } from "../src/store";
import { SummaryQueue } from "../src/summary-queue";
import { fixture } from "./helpers";
const msg = (id: string) => ({ type: "message", sender: { id } });
it("keeps current speaker, then five recent non-bot participants", () => {
    expect(recentPeople("me", "bot", { processed_events: ["a", "b", "c", "d", "e", "f"].map(msg), new_events: ["c", "g", "me", "bot"].map(msg) })).toEqual([
        "me",
        "g",
        "c",
        "f",
        "e",
        "d",
    ]);
});
it("resolves UUID accounts before person IDs without rewriting explicit platforms", async () => {
    const id = "01234567-1234-4567-8910-012345678901",
        session = { platform: "p" } as any;
    const store = { find: async (_scope: string, ref: string) => (ref === accountRef("p", id) ? {} : undefined) } as any;
    expect(await resolveSharedRef(store, "s", session, id)).toBe(accountRef("p", id));
    expect(await resolveSharedRef(store, "s", session, id.slice(0, -1) + "2")).toBe(id.slice(0, -1) + "2");
    expect(await resolveSharedRef(store, "s", session, JSON.stringify(["q", id]))).toBe(accountRef("q", id));
});
it("cleans the previous queue while disabled without adopting foreign jobs", async (t) => {
    const app = await fixture(t, () => {});
    apply(app, { enabled: false } as any);
    await app.database.prepared();
    const own = new SummaryQueue(app.database, new PersonHistoryReset(app).domain()),
        other = new SummaryQueue(app.database, "other");
    await own.enqueue("before", "u");
    await other.enqueue("elsewhere", "u");
    const prep = prepareHistoryReset(app, { type: "all" });
    try {
        await prep.ready;
    } finally {
        await prep.finish();
    }
    expect(await own.list()).toHaveLength(0);
    expect(await other.list()).toHaveLength(1);
});
