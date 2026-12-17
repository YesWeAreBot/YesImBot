import { it, expect, vi } from "vitest";

import { parseRecallDate, recallRawPage } from "../src/world/raw-recall";
it("includes the entire local day but preserves explicit offsets", () => {
    expect(parseRecallDate("2024-02-29", true)).toEqual(new Date(2024, 1, 29, 23, 59, 59, 999));
    expect(parseRecallDate("2024-02-29T12:00:00+08:00", true)?.toISOString()).toBe("2024-02-29T04:00:00.000Z");
    expect(() => parseRecallDate("2023-02-29")).toThrow();
});
it("requests deterministic latest L2 pages only on opt-in", async () => {
    const get = vi.fn().mockResolvedValue([]);
    for (const latest of [undefined, true]) {
        await recallRawPage({ get } as any, { platform: "p", channelId: "c" }, { kind: "l2", limit: 20, latest });
        const order = latest ? "desc" : "asc";
        expect(get.mock.calls.at(-1)?.[2]).toMatchObject({ sort: { startTimestamp: order, id: order }, limit: 21 });
    }
});
