import { afterEach, expect, it, vi } from "vitest";

import { backfillFailureReason, OneBotHistoryBackfill } from "../src/world/onebot-history";

afterEach(() => vi.restoreAllMocks());

function message(id: number, content: string, extra: Record<string, unknown> = {}) {
    return {
        message_id: id,
        message_type: "group",
        group_id: 123,
        sender: { user_id: 73, nickname: "sender" },
        time: Math.floor(Date.now() / 1000),
        message: [{ type: "text", data: { text: content } }],
        ...extra,
    };
}

function setup(floors = new Map<string, any>()) {
    let tick!: () => Promise<void>;
    let generation = 0;
    const snapshot = new Map<string, any>();
    const ctx = {
        on: vi.fn(() => () => {}),
        filter: () => true,
        setInterval: vi.fn((callback) => {
            tick = callback;
            return () => {};
        }),
        database: {
            create: async (_table: string, row: any) => {
                if (floors.has(row.id)) throw new Error("duplicate");
                floors.set(row.id, row);
                return row;
            },
            get: async (table: string, query: any) => {
                const data = table === "worldstate.history_floors" ? floors : snapshot;
                return (query.id.$in ?? [query.id]).flatMap((id: string) => (data.has(id) ? [data.get(id)] : []));
            },
        },
        $commander: { inferCommand: vi.fn() },
    };
    const world = {
        isChannelAllowed: () => true,
        config: { ignoreSelfMessage: false },
        l2_manager: { waitForHistoryClear: async () => {}, getHistoryGeneration: () => generation },
        recordMessage: vi.fn(async (row, gen) => {
            if (gen !== generation) return "invalidated";
            snapshot.set(row.id, row);
            return "stored";
        }),
    };
    const get = vi.fn(async (_action: string, _params: object): Promise<unknown> => ({ messages: [] }));
    const manager = new OneBotHistoryBackfill(
        ctx as any,
        { enabled: true, intervalSeconds: 60 },
        world as any,
        { transform: async (value: string) => value } as any,
        { debug: vi.fn() } as any,
    );
    const session: any = {
        platform: "onebot",
        selfId: "100",
        isDirect: false,
        guildId: "123",
        channelId: "123",
        event: { channel: { id: "123" }, guild: { id: "123" } },
        bot: {
            status: 1,
            config: { advanced: {} },
            internal: { _get: get },
            session: ({ message }) => ({ platform: "onebot", content: message.content, stripped: { content: message.content, appel: false } }),
        },
    };
    manager.start();
    manager.observe(session);
    return {
        manager,
        session,
        get,
        snapshot,
        tick: () => tick(),
        clear: () => {
            generation++;
            snapshot.clear();
        },
    };
}

it("merges the recent OneBot page in the current target, keeps discovery distinct from authorship, and skips duplicates", async () => {
    const f = setup();
    f.get.mockResolvedValue({
        messages: [message(5, "other group", { group_id: 321 }), message(6, "hello"), message(7, "conf.set providers[0].apiKey secret")],
    });
    await f.tick();
    const result = await f.manager.refresh(f.session);
    expect(f.get).toHaveBeenCalledWith("get_group_msg_history", { group_id: 123, count: 30 });
    expect(result).toMatchObject({ fetched: 3, stored: 0, skipped: 3, failed: 0 });
    expect([...f.snapshot.values()]).toEqual([
        expect.objectContaining({ id: "6", content: "hello", sender: { id: "73", name: "sender", discovery: "onebot-periodic" } }),
    ]);
    f.manager.stop();
});

it("does not import own-account output that could have been excluded by live command privacy rules", async () => {
    const f = setup();
    f.get.mockResolvedValueOnce(message(9, "sensitive command output", { sender: { user_id: Number(f.session.selfId), nickname: "bot" } }));
    expect(await f.manager.refresh(f.session, "9")).toMatchObject({ stored: 0, skipped: 1 });
    expect(f.snapshot.size).toBe(0);
    f.manager.stop();
});

it("requires the keyed result to belong to the current chat and cannot restore a cleared history", async () => {
    const f = setup();
    f.get.mockResolvedValueOnce(message(9, "neighbor", { group_id: 321 }));
    expect(await f.manager.refresh(f.session, "9")).toMatchObject({ stored: 0, skipped: 1 });
    f.get.mockResolvedValueOnce(message(9, "here"));
    expect(await f.manager.refresh(f.session, "9")).toMatchObject({ stored: 1, messageIds: ["9"] });
    f.clear();
    f.get.mockResolvedValueOnce(message(9, "here"));
    expect(await f.manager.refresh(f.session, "9")).toMatchObject({ stored: 0, skipped: 1 });
    expect(f.snapshot.size).toBe(0);
    f.manager.stop();
});

it("uses bounded NapCat pagination and de-duplicates the overlapping boundary", async () => {
    const f = setup();
    f.get.mockResolvedValueOnce({
        messages: Array.from({ length: 30 }, (_, index) => message(30 - index, "newer", { message_seq: 30 - index })),
    });
    f.get.mockResolvedValueOnce({ messages: [message(1, "overlap"), message(100, "missing")] });
    expect(await f.manager.refresh(f.session)).toMatchObject({ fetched: 32, stored: 31, skipped: 1, failed: 0 });
    expect(f.get).toHaveBeenNthCalledWith(2, "get_group_msg_history", { group_id: 123, count: 30, message_seq: "1", reverseOrder: true });
    expect(f.snapshot.get("100")?.sender.discovery).toBe("onebot-tool");
    f.manager.stop();
});

it("drops a pending page when history is cleared during the adapter read", async () => {
    const f = setup();
    let finish!: (value: unknown) => void;
    f.get.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
    );
    const pending = f.manager.refresh(f.session);
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledOnce());
    f.clear();
    finish({ messages: [message(9, "old")] });
    await expect(pending).rejects.toThrow("补录期间会话授权或历史状态已改变");
    expect(f.snapshot.size).toBe(0);
    f.manager.stop();
});

it("cancels an explicit refresh and rejects the late page", async () => {
    const f = setup();
    const controller = new AbortController();
    let finish!: (value: unknown) => void;
    f.get.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
    );
    const pending = f.manager.refresh(f.session, undefined, "onebot-tool", controller.signal);
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledOnce());
    controller.abort(new Error("cancel backfill"));
    await expect(pending).rejects.toThrow("cancel backfill");
    finish({ messages: [message(9, "late")] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.snapshot.size).toBe(0);
    f.manager.stop();
});

it("excludes the ambiguous second for a group first observed after a reset", async () => {
    vi.spyOn(Date, "now").mockReturnValue(10500);
    const f = setup();
    f.clear();
    const session = { ...f.session, channelId: "321", guildId: "321" };
    f.manager.observe(session);
    vi.mocked(Date.now).mockReturnValue(11000);
    f.get.mockResolvedValue({ messages: [message(1, "old", { group_id: 321, time: 10 }), message(2, "new", { group_id: 321, time: 11 })] });
    expect(await f.manager.refresh(session)).toMatchObject({ stored: 1, skipped: 1, messageIds: ["2"] });
    f.manager.stop();
});

it("handles detached sessions without stripped and excludes protected input", async () => {
    const f = setup();
    f.session.bot.session = ({ message }: any) => ({ platform: "onebot", content: message.content });
    f.get.mockResolvedValueOnce({ messages: [message(111, "hello"), message(112, "/conf hidden")] });
    expect(await f.manager.refresh(f.session)).toMatchObject({ stored: 1, skipped: 1, failed: 0 });
    expect(f.snapshot.has("111")).toBe(true);
});
it("counts a repeated broken page once per id and stops on no progress", async () => {
    const f = setup();
    f.session.bot.session = () => {
        throw new TypeError("synthetic");
    };
    f.get.mockResolvedValue({ messages: Array.from({ length: 30 }, (_, i) => message(i + 1, "hello", { message_seq: i + 1 })) });
    expect(await f.manager.refresh(f.session)).toMatchObject({ fetched: 60, duplicates: 30, failed: 30, failureStages: { decode: 30 } });
    expect(f.get).toHaveBeenCalledTimes(2);
});

it("keeps the original observation across restart but excludes pre-migration history", async () => {
    const db = new Map();
    const clock = vi.spyOn(Date, "now").mockReturnValue(10500);
    const a = setup(db);
    await a.manager.refresh(a.session);
    expect(db.size).toBe(1);
    a.manager.stop();
    clock.mockReturnValue(30000);
    const b = setup(db);
    b.get.mockResolvedValue({ messages: [message(1, "gap", { time: 20 }), message(2, "pre", { time: 9 })] });
    expect(await b.manager.refresh(b.session)).toMatchObject({ stored: 1, skipReasons: { before_first_observation: 1 } });
    expect(await b.manager.refresh(b.session)).toMatchObject({ stored: 0, skipReasons: { already_exists: 1, before_first_observation: 1 } });
});

it("classifies OneBot backfill failure reasons without leaking raw error text", () => {
    expect(backfillFailureReason("oops")).toBe("未知异常");
    expect(backfillFailureReason(new Error("OneBot 历史查询超时"))).toBe("OneBot 历史查询超时");
    expect(backfillFailureReason(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe("请求已取消");
    expect(backfillFailureReason(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe("请求超时");
    expect(backfillFailureReason(Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }))).toBe("SQLITE_BUSY");
    expect(backfillFailureReason(new Error("raw secret token"))).toBe("未分类异常");
});

it("pairs the backfill floor with a completed clear generation when a second clear starts across the barrier", async () => {
    const db = new Map<string, any>();
    let generation = 1;
    let lastClearAt = 110_500;
    let activeClear: Promise<void> | undefined;
    let firstWait = true;
    const snapshot = new Map<string, any>();
    const ctx = {
        on: vi.fn<() => () => void>(() => () => {}),
        filter: () => true,
        setInterval: vi.fn<() => () => void>(() => () => {}),
        database: {
            create: async (_table: string, row: any) => {
                db.set(row.id, row);
                return row;
            },
            get: async (table: string, query: any) => {
                const data = table === "worldstate.history_floors" ? db : snapshot;
                return (query.id.$in ?? [query.id]).flatMap((id: string) => (data.has(id) ? [data.get(id)] : []));
            },
        },
        $commander: { inferCommand: vi.fn<() => undefined>() },
    };
    const world = {
        isChannelAllowed: () => true,
        config: { ignoreSelfMessage: false },
        l2_manager: {
            getHistoryGeneration: () => generation,
            getLastHistoryClearAt: () => lastClearAt,
            waitForHistoryClear: async () => {
                if (firstWait) {
                    firstWait = false;
                    let finishSecondClear!: () => void;
                    activeClear = new Promise<void>((resolve) => {
                        finishSecondClear = resolve;
                    });
                    // Clear #2 starts right after the first barrier returns: generation advances
                    // immediately, while lastClearAt updates only when deletion finishes.
                    generation = 2;
                    setTimeout(() => {
                        lastClearAt = 170_000;
                        activeClear = undefined;
                        finishSecondClear();
                    }, 15);
                    return;
                }
                while (activeClear) await activeClear;
            },
        },
        recordMessage: vi.fn<(row: any, gen?: number) => Promise<string>>(async (row, gen) => {
            while (activeClear) await activeClear;
            if (gen !== generation) return "invalidated";
            snapshot.set(row.id, row);
            return "stored";
        }),
    };
    const get = vi.fn<() => Promise<unknown>>(async () => ({
        messages: [message(120, "pre-clear-2", { time: 120 }), message(175, "post-clear-2", { time: 175 })],
    }));
    const manager = new OneBotHistoryBackfill(
        ctx as any,
        { enabled: true, intervalSeconds: 60 },
        world as any,
        { transform: async (value: string) => value } as any,
        { debug: vi.fn<() => void>() } as any,
    );
    const session: any = {
        platform: "onebot",
        selfId: "100",
        isDirect: false,
        guildId: "123",
        channelId: "123",
        event: { channel: { id: "123" }, guild: { id: "123" } },
        bot: {
            status: 1,
            config: { advanced: {} },
            internal: { _get: get },
            session: ({ message: m }: any) => ({ platform: "onebot", content: m.content, stripped: { content: m.content, appel: false } }),
        },
    };
    vi.spyOn(Date, "now").mockReturnValue(100_000);
    manager.start();
    manager.observe(session);
    const result = await manager.refresh(session);
    expect(result).toMatchObject({ stored: 1, skipped: 1, messageIds: ["175"] });
    expect(snapshot.has("120")).toBe(false);
    expect(snapshot.has("175")).toBe(true);
    manager.stop();
});
