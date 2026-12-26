import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "koishi";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { withReplyTurn } from "../src/contracts/reply-turn";
import { ToolService } from "../src/extension/service";
import type { ToolOutputStore } from "../src/extension/tool-output-store";
import { getInstanceDirectory } from "../src/shared/instance-scope";
import { prepareHistoryReset } from "../src/world/history-reset";

const dirs: string[] = [];
afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
    const baseDir = await mkdtemp(path.join(tmpdir(), "yesimbot-invocation-"));
    dirs.push(baseDir);
    let generation = 0,
        allowed = true;
    const ctx = { baseDir, scope: { key: "output-test" }, filter: () => allowed } as any;
    const world = { l2_manager: { getHistoryGeneration: () => generation }, isChannelAllowed: () => allowed };
    const logger = { info() {}, warn() {}, error() {}, debug() {}, success() {} };
    const create = () => {
        const tools = new ToolService(ctx, { advanced: { maxRetry: 2 } } as any, { world, logging: { getLogger: () => logger } } as any);
        onTestFinished(() => tools.stop());
        return tools;
    };
    const tools = create();
    const session = { platform: "test", selfId: "bot", channelId: "group", userId: "u", isDirect: false } as any;
    return { tools, session, ctx, world, create, clear: () => generation++, revoke: () => (allowed = false) };
}
function register(tools: ToolService, execute: any) {
    tools.registerTool({ name: "probe", description: "test", parameters: Schema.object({}), execute });
}
describe("long tool invocation receipts", () => {
    it("keeps small output and failed receipts unchanged; admin invocation without Session stays unchanged", async () => {
        const { tools, session } = await fixture();
        for (const result of [
            { status: "success", result: { text: "small" } },
            { status: "error", error: { name: "Error", message: "x" }, result: "x".repeat(30000) },
        ]) {
            register(tools, async () => result);
            expect(await tools.invoke("probe", {}, session)).toBe(result);
        }
        const large = { status: "success", result: "x".repeat(30000) };
        register(tools, async () => large);
        expect(await tools.invoke("probe", {})).toBe(large);
    });
    it("archives successful payload only, preserving metadata and ignoring forged model session", async () => {
        const { tools, session } = await fixture();
        const source = { text: "单行🙂".repeat(12000) };
        register(tools, async () => ({ status: "success", result: source, metadata: { receipt: "completed" } }));
        const result = await tools.invoke("probe", { session: { channelId: "forged" } }, session);
        expect(result.status).toBe("success");
        expect(result.metadata.receipt).toBe("completed");
        expect(result.result.kind).toBe("tool-output-resource");
        let text = "",
            offset: number | null = 0;
        while (offset !== null) {
            const page = await tools.readToolOutput(session, { uri: result.result.uri, offset });
            text += page.text;
            offset = page.nextOffset;
        }
        expect(JSON.parse(text)).toEqual(source);
        await expect(tools.readToolOutput({ ...session, selfId: "other" }, { uri: result.result.uri })).rejects.toThrow(/scope/);
        expect((await tools.readToolOutput({ ...session, userId: "group-neighbor" }, { uri: result.result.uri })).text.length).toBeGreaterThan(0);
    });
    it("denies another private user even when the adapter reuses its private channel ID", async () => {
        const { tools, session } = await fixture();
        session.isDirect = true;
        register(tools, async () => ({ status: "success", result: "x".repeat(30000) }));
        const receipt = await tools.invoke("probe", {}, session);
        await expect(tools.readToolOutput({ ...session, userId: "someone-else" }, { uri: receipt.result.uri })).rejects.toThrow(/scope/);
    });
    it.each([
        { change: "clear", expected: { status: "success", result: { kind: "tool-output-unavailable" }, metadata: { payloadError: { retryable: false } } } },
        { change: "revoke", expected: { status: "error", error: { name: "ToolInvalidatedError", retryable: false } } },
        { change: "identity", expected: { status: "success", result: { kind: "tool-output-unavailable" }, metadata: { payloadError: { retryable: false } } } },
    ])("rejects $change in flight without retrying completed execution", async ({ change, expected }) => {
        const f = await fixture();
        const execute = vi.fn(async () => {
            await Promise.resolve();
            if (change === "identity") f.session.channelId = "elsewhere";
            else f[change]();
            return { status: "success", result: "x".repeat(30000), metadata: { receipt: "done" } };
        });
        register(f.tools, execute);
        const result = await f.tools.invoke("probe", {}, f.session);
        expect(result).toMatchObject(expected);
        expect(execute).toHaveBeenCalledTimes(1);
    });
    it("reports cyclic and non-JSON result serialization separately from execution status", async () => {
        const { tools, session } = await fixture();
        const cycle: any = {};
        cycle.self = cycle;
        for (const payload of [cycle, 1n, () => {}, { nested: () => {} }, NaN, Symbol("unsupported")]) {
            const execute = vi.fn(async () => ({ status: "success", result: payload }));
            register(tools, execute);
            const result = await tools.invoke("probe", {}, session);
            expect(result.status).toBe("success");
            expect(result.metadata.payloadError.name).toBe("ToolOutputError");
            expect(execute).toHaveBeenCalledTimes(1);
        }
    });
});

it("denies a tool-output URI from the same native Telegram topic ID in another guild", async () => {
    const { tools, session } = await fixture();
    Object.assign(session, { platform: "telegram", channelId: "7", guildId: "-10001" });
    register(tools, async () => ({ status: "success", result: "x".repeat(30000) }));
    const receipt = await tools.invoke("probe", {}, session);
    expect(receipt.result.kind).toBe("tool-output-resource");
    await expect(tools.readToolOutput({ ...session, guildId: "-10002" }, { uri: receipt.result.uri })).rejects.toThrow(/scope/);
    expect((await tools.readToolOutput(session, { uri: receipt.result.uri })).text.length).toBeGreaterThan(0);
});

it("purges scoped tool output from disk and preserves resources for other conversations", async () => {
    const { tools, session, ctx } = await fixture();
    register(tools, async () => ({ status: "success", result: "x".repeat(30000) }));
    const other = { ...session, channelId: "other" };
    const removed = await tools.invoke("probe", {}, session);
    const retained = await tools.invoke("probe", {}, other);
    const reset = prepareHistoryReset(ctx, { platform: session.platform, channelId: session.channelId });
    await reset.finish();

    const directory = getInstanceDirectory(ctx, "data/yesimbot/tool-outputs");
    expect(await readdir(directory)).toEqual([expect.stringContaining(retained.result.uri.slice("tool-output://".length))]);
    await expect(tools.readToolOutput(session, { uri: removed.result.uri })).rejects.toThrow("expired");
    await expect(tools.readToolOutput(other, { uri: retained.result.uri })).resolves.toMatchObject({ totalLength: 30002 });
});

function pause() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => (open = resolve));
    return { open, wait };
}

function storeOf(tools: ToolService): ToolOutputStore {
    return (tools as any).getOutputStore();
}

it("removes only the stopped service from history reset callbacks before context disposal", async () => {
    const { tools, create, ctx } = await fixture();
    const old = vi.spyOn(storeOf(tools), "clear");
    await Promise.all([tools.stop(), tools.stop()]);
    const next = create();
    const active = vi.spyOn(storeOf(next), "clear");
    await prepareHistoryReset(ctx, { type: "all" }).finish();
    expect(active).toHaveBeenCalledOnce();
    expect(old).not.toHaveBeenCalled();
});

it.each(["before-save", "after-save"])("does not republish an old output after reload: %s", async (phase) => {
    const { tools, session, create, world } = await fixture();
    const entered = pause(),
        resume = pause();
    const store = storeOf(tools);
    const save = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementationOnce(async (...args) => {
        const resource = phase === "after-save" ? await save(...args) : undefined;
        entered.open();
        await resume.wait;
        return resource ?? save(...args);
    });
    const receipts = vi.fn<() => Promise<boolean>>(async () => true);
    Object.assign(world, { recordSystemEvent: receipts });
    const oldRun = vi.fn<() => Promise<unknown>>(async () => ({
        status: "success",
        result: "old-payload".repeat(3000),
        metadata: { receipt: "confirmed" },
    }));
    register(tools, oldRun);
    const pending = tools.invoke("probe", {}, session);
    await entered.wait;
    await tools.stop();
    const next = create();
    register(next, async () => ({ status: "success", result: "new-payload".repeat(3000) }));
    const fresh = await next.invoke("probe", {}, session);
    expect(fresh.result.kind).toBe("tool-output-resource");
    expect(receipts).toHaveBeenCalledOnce();
    resume.open();
    const result = await pending;
    expect.soft(result.result?.kind).not.toBe("tool-output-resource");
    expect.soft(JSON.stringify(result)).not.toContain("old-payload");
    expect.soft((tools as any).outputProducers.size).toBe(0);
    expect.soft(receipts).toHaveBeenCalledOnce();
    expect(result.metadata.receipt).toBe("confirmed");
    expect(oldRun).toHaveBeenCalledOnce();
    await expect(next.readToolOutput(session, { uri: fresh.result.uri })).resolves.toMatchObject({ text: expect.stringContaining("new-payload") });
});

it("does not return an old page when stopped during the final revision check", async () => {
    const { tools, session } = await fixture();
    const entered = pause(),
        resume = pause();
    let checks = 0;
    tools.registerTool({
        name: "probe",
        description: "test",
        parameters: Schema.object({}),
        execute: async () => ({ status: "success", result: "old-page".repeat(4000) }),
        isResultCurrent: async () => {
            if (++checks === 2) {
                entered.open();
                await resume.wait;
            }
            return true;
        },
    });
    const receipt = await tools.invoke("probe", {}, session);
    const pending = tools.readToolOutput(session, { uri: receipt.result.uri, limit: 20 });
    await entered.wait;
    await tools.stop();
    resume.open();
    await expect(pending).rejects.toThrow(/expired|stopped|invalidated/i);
});

it("drains an admitted disk clear before either overlapping stop resolves", async () => {
    const { tools, ctx, session } = await fixture();
    register(tools, async () => ({ status: "success", result: "x".repeat(30000) }));
    const saved = await tools.invoke("probe", {}, session);
    expect(saved.result.kind).toBe("tool-output-resource");
    const clear = vi.spyOn(storeOf(tools), "clear");
    const order: string[] = [];
    const reset = prepareHistoryReset(ctx, { type: "all" });
    expect(clear).toHaveBeenCalledOnce();
    const cleared = clear.mock.results[0].value.then(() => order.push("cleared"));
    await Promise.all([cleared, reset.finish(), tools.stop().then(() => order.push("stop1")), tools.stop().then(() => order.push("stop2"))]);
    expect(order[0]).toBe("cleared");
    expect(await readdir(getInstanceDirectory(ctx, "data/yesimbot/tool-outputs"))).toEqual([]);
});

it("keeps confirmed metadata but not stale text if stopped during receipt publication", async () => {
    const { tools, session, world } = await fixture();
    const entered = pause(),
        resume = pause();
    const record = vi.fn<() => Promise<boolean>>(async () => {
        entered.open();
        await resume.wait;
        return true;
    });
    Object.assign(world, { recordSystemEvent: record });
    register(tools, async () => ({ status: "success", result: "before-stop", metadata: { delivery: { messageIds: ["confirmed-id"] } } }));
    const pending = tools.invoke("probe", {}, session);
    await entered.wait;
    await tools.stop();
    resume.open();
    const result = await pending;
    expect(record).toHaveBeenCalledOnce();
    expect(result.metadata.delivery.messageIds).toEqual(["confirmed-id"]);
    expect(JSON.stringify(result)).not.toContain("before-stop");
    expect(result.error?.retryable).toBe(false);
});

it("does not persist background output when the turn aborts during archival", async () => {
    const { tools, ctx, session, world } = await fixture();
    const entered = pause(),
        resume = pause();
    const controller = new AbortController();
    const store = storeOf(tools);
    const save = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementationOnce(async (...args) => {
        entered.open();
        await resume.wait;
        return save(...args);
    });
    const receipts = vi.fn<() => Promise<boolean>>(async () => true);
    Object.assign(world, { recordSystemEvent: receipts });
    register(tools, async () => ({ status: "success", result: "late".repeat(8000) }));
    const pending = withReplyTurn(
        () => true,
        () =>
            tools.invoke("probe", {}, session, {
                backgroundExecution: true,
                signal: controller.signal,
            }),
        controller.signal,
    );
    await entered.wait;
    controller.abort();
    resume.open();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(receipts).not.toHaveBeenCalled();
    const entries = await readdir(getInstanceDirectory(ctx, "data/yesimbot/tool-outputs")).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    expect.soft(entries).toEqual([]);
    expect((tools as any).outputProducers.size).toBe(0);
});
