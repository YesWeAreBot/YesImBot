import assert from "node:assert/strict";

import pluginMock from "@koishijs/plugin-mock";
import { test } from "vitest";

// The CJS build exposes the mock instance through a "default" export key.
const mock = (pluginMock as any).default ?? pluginMock;

import { EventListenerManager } from "../../core/src/world/event-listener";
import * as plugin from "../src/index";
import { PersonStore, accountRef, mindScope, registerModels, sceneKey } from "../src/store";
import { fixture, fixtureContext } from "./helpers";

const defaults = { enabled: true, mode: "review", modelGroup: "", summaryThreshold: 6, cooldownSeconds: 600, timeoutSeconds: 30, maxQueue: 32 };
test("real Koishi lifecycle, command parser and authority gate operate against a real database", async (t) => {
    const tools = new Map();
    let injection, mockFork;
    const app = await fixture(t, (ctx) => {
        mockFork = ctx.plugin(mock);
        ctx.set("yesimbot", {
            tool: {
                capabilities: { trustedToolSession: 1 },
                registerTool: (tool) => tools.set(tool.name, tool),
                unregisterTool: (name) => tools.delete(name),
            },
            prompt: {
                inject: (_name, _priority, fn) => {
                    injection = fn;
                    return () => {
                        injection = undefined;
                    };
                },
            },
            world: { capabilities: { beforeUserStimulus: 1 }, isChannelAllowed: () => true },
        });
        // Equivalent to core's command handling marker; command dispatch itself is real Koishi.
        ctx.on("command/before-execute", (argv) => {
            argv.session.__commandHandled = true;
        });
        ctx.plugin(plugin, { enabled: true, mode: "review", modelGroup: "", summaryThreshold: 6, cooldownSeconds: 600, timeoutSeconds: 30, maxQueue: 32 });
    });
    await app.mock.initUser("admin", 3);
    await app.mock.initUser("member", 1);
    await app.mock.initChannel("g");
    const admin = app.mock.client("admin", "g"),
        member = app.mock.client("member", "g");
    const showHelp = app.$commander.get("people.show")!;
    assert.match(String(showHelp._usage), /账号 ID.*UUID/);
    assert.match(String(showHelp._usage), /昵称/);
    assert.ok(showHelp._examples.some((example) => example.includes("people.show 123456")));
    const denied = await member.receive("people.create 禁止");
    assert.ok(!denied.join("").includes("已创建"));
    const created = await admin.receive("people.create 许仙");
    const id = created.join("").match(/[0-9a-f-]{36}/)?.[0];
    assert.ok(id, created.join(""));
    assert.match((await admin.receive("people.show 许仙")).join(""), /不支持用昵称查询/);
    assert.match((await admin.receive(`people.bind member ${id} 0.9`)).join(""), /已关联/);
    assert.match((await admin.receive("people.show member")).join(""), /许仙/);
    assert.match((await admin.receive("people.edit member 喜欢 Python")).join(""), /喜欢 Python/);
    assert.match((await admin.receive("people.lock member")).join(""), /锁定/);
    assert.match((await admin.receive("people.status")).join(""), /review/);
    assert.ok(tools.has("person_memory"));
    assert.equal(typeof injection, "function");
    mockFork.dispose();
    await app.stop();
    assert.equal(tools.size, 0);
    assert.equal(injection, undefined);
});

for (const registration of ["before", "after"])
    test(`real core stimulus sees first-message person and evidence with plugin registration ${registration} core`, async (t) => {
        const tools = new Map(),
            observed = [];
        let injection, manager, world, personFork, mockFork;
        const app = await fixtureContext(t, (ctx) => {
            mockFork = ctx.plugin(mock);
            t.onTestFinished(() => {
                manager?.stop();
                personFork?.dispose();
                mockFork.dispose();
            });
            registerModels(ctx);
            ctx.model.extend("worldstate.system_events", { id: "string", payload: "json" }, { primary: "id" });
            world = {
                capabilities: { beforeUserStimulus: 1 },
                isChannelAllowed: (s) => s.channelId !== "blocked",
                recordMessage: async () => {},
                recordSystemEvent: async () => {},
                // Added to core's WorldStateService after this stub was written;
                // the stimulus flow now records the channel before emitting.
                observeChannel: async () => {},
            };
            ctx.set("yesimbot", {
                tool: {
                    capabilities: { trustedToolSession: 1 },
                    registerTool: (tool) => tools.set(tool.name, tool),
                    unregisterTool: (name) => tools.delete(name),
                },
                prompt: {
                    inject: (_name, _priority, fn) => {
                        injection = fn;
                        return () => {
                            injection = undefined;
                        };
                    },
                },
                world,
                logging: { getLogger: () => ({ debug() {}, info() {}, error() {} }) },
                asset: { transform: async (content) => content },
            });
            ctx.on("agent/stimulus", (stimulus) => {
                observed.push(
                    (async () => {
                        const s = stimulus.session,
                            tool = tools.get("person_memory");
                        const read = await tool.execute({ session: s, action: "read", account_id: s.userId });
                        const prompt = await injection({ session: s });
                        const result = read.result;
                        const proposal = await tool.execute({
                            session: s,
                            action: "propose",
                            account_id: s.userId,
                            profile: "本条消息立即可用",
                            message_ids: [s.messageId],
                            person_id: result?.id,
                            person_revision: result?.revision,
                            account_revision: result?.accounts[0].revision,
                        });
                        return { read, prompt, proposal, userId: s.userId };
                    })(),
                );
            });
        });
        manager = new EventListenerManager(app, world, {}, app.yesimbot.logging, app.yesimbot.asset);
        if (registration === "before") personFork = app.plugin(plugin, defaults);
        manager.start();
        if (registration === "after") personFork = app.plugin(plugin, defaults);
        await app.start();
        await app.database.prepared();
        await app.mock.initUser("member", 1);
        await app.mock.initUser("admin", 3);
        await app.mock.initChannel("g");
        await app.mock.initChannel("blocked");
        await app.mock.client("member", "g").receive("我喜欢 Python");
        assert.equal(observed.length, 1);
        const first = await observed[0];
        assert.equal(first.read.status, "success");
        assert.ok(first.prompt.includes(first.read.result.id));
        assert.equal(first.proposal.status, "success");
        assert.equal(first.userId, "member");
        await app.mock.client("admin", "g").receive("people.status");
        assert.equal(observed.length, 1);
        await app.mock.client("member", "blocked").receive("被过滤的消息");
        assert.equal(observed.length, 1);
    });
test("real Koishi parses history page filters and archive revision without consuming confirmation as text", async (t) => {
    const tools = new Map();
    let adminSession, mockFork;
    const app = await fixture(t, (ctx) => {
        mockFork = ctx.plugin(mock);
        t.onTestFinished(() => mockFork.dispose());
        ctx.set("yesimbot", {
            tool: {
                capabilities: { trustedToolSession: 1 },
                registerTool: (tool) => tools.set(tool.name, tool),
                unregisterTool: (name) => tools.delete(name),
            },
            prompt: { inject: () => () => {} },
            world: { capabilities: { beforeUserStimulus: 1 }, isChannelAllowed: () => true },
        });
        ctx.on("command/before-execute", (argv) => {
            adminSession = argv.session;
            argv.session.__commandHandled = true;
        });
        ctx.plugin(plugin, defaults);
    });
    await app.mock.initUser("admin", 3);
    await app.mock.initChannel("g");
    const admin = app.mock.client("admin", "g");
    const created = (await admin.receive("people.create 许仙")).join(""),
        id = created.match(/[0-9a-f-]{36}/)[0];
    for (let i = 0; i < 12; i++) await admin.receive(`people.edit ${id} 第${i}次画像`);
    const filtered = (await admin.receive(`people.history --page 2 --person ${id} --action profile`)).join("");
    assert.match(filtered, /第 2 页/);
    assert.equal((filtered.match(/#\d+ profile/g) || []).length, 2);
    assert.match((await admin.receive(`people.archive ${id}`)).join(""), /归档预览/);
    const read = (await tools.get("person_memory").execute({ session: adminSession, action: "read", account_id: id })).result;
    assert.match((await admin.receive(`people.archive ${id} ${read.revision}`)).join(""), /已归档/);
    assert.equal((await tools.get("person_memory").execute({ session: adminSession, action: "read", account_id: id })).status, "error");
});

for (const sharedMemory of [false, true])
    test(`real Koishi unbind creates one provisional identity and retains original evidence (${sharedMemory ? "shared" : "scene"})`, async (t) => {
        let currentSession;
        const app = await fixture(t, (ctx) => {
            const adapter = ctx.plugin(mock);
            t.onTestFinished(() => {
                adapter.dispose();
            });
            ctx.set("yesimbot", {
                tool: {
                    capabilities: { trustedToolSession: 1 },
                    registerTool: () => () => {},
                    unregisterTool() {},
                },
                prompt: { inject: () => () => {} },
                world: {
                    capabilities: { beforeUserStimulus: 1, memoryCorrectionFilter: 1 },
                    isChannelAllowed: () => true,
                },
            });
            ctx.on("command/before-execute", (argv) => {
                currentSession = argv.session;
                argv.session.__commandHandled = true;
            });
            ctx.plugin(plugin, { ...defaults, sharedMemory });
        });
        await app.mock.initUser("admin", 3);
        await app.mock.initChannel("g");
        const admin = app.mock.client("admin", "g");
        assert.match(String(app.$commander.get("people.show")!._usage), sharedMemory ? /共同记忆域/ : /当前平台/);
        const created = (await admin.receive("people.create Original")).join("");
        const id = created.match(/[0-9a-f-]{36}/)?.[0];
        assert.ok(id, created);
        await admin.receive(`people.bind member ${id}`);
        const scope = sharedMemory ? mindScope(currentSession) : sceneKey(currentSession);
        const ref = sharedMemory ? accountRef(currentSession.platform, "member") : "member";
        const store = new PersonStore(app.database, "review");
        const before = await store.find(scope, ref);
        await store.capture(scope, { id: "old-message", userId: ref, name: "Member", text: "original evidence", timestamp: 1 });
        const evidence = await store.sources(scope, ref);
        const auditBefore = await store.history(scope, 100);
        const output = (await admin.receive("people.unbind member")).join("");
        const after = await store.find(scope, ref);
        assert.ok(after, output);
        assert.equal(after.person.provisional, true, "unbinding creates an independent provisional identity");
        assert.notEqual(after.person.id, before.person.id);
        assert.ok(after.accounts[0].bindingRevision > (before.accounts[0].bindingRevision ?? 0));
        const auditAfter = await store.history(scope, 100);
        assert.equal(auditAfter.length, auditBefore.length + 1);
        assert.equal(auditAfter[0].action, "unbind");
        assert.deepEqual(await store.sources(scope, ref), evidence, "identity correction never rewrites original evidence");
    });

for (const sharedMemory of [false, true])
    test(`people.mode queries and rejects invalid modes without writes or cancelling a running summary (${sharedMemory ? "shared" : "scene"})`, async (t) => {
        let currentSession, summarySignal, finishSummary, mockFork;
        let modelStarted;
        const started = new Promise<void>((resolve) => {
            modelStarted = resolve;
        });
        const app = await fixture(t, (ctx) => {
            mockFork = ctx.plugin(mock);
            ctx.set("yesimbot", {
                tool: {
                    capabilities: { trustedToolSession: 1 },
                    registerTool: () => () => {},
                    unregisterTool() {},
                },
                prompt: { inject: () => () => {} },
                world: {
                    capabilities: { beforeUserStimulus: 1, memoryCorrectionFilter: 1 },
                    isChannelAllowed: () => true,
                },
                model: {
                    useChatGroup: () => ({
                        chat: ({ abortSignal }) => {
                            summarySignal = abortSignal;
                            modelStarted();
                            return new Promise((resolve) => {
                                finishSummary = resolve;
                            });
                        },
                    }),
                },
            });
            ctx.on("command/before-execute", (argv) => {
                currentSession = argv.session;
                argv.session.__commandHandled = true;
            });
            ctx.scope.key = "stable-mode-test-core";
            ctx.plugin(plugin, { ...defaults, sharedMemory, modelGroup: "summary" }).key = "stable-mode-test-person-memory";
        });
        try {
            await app.mock.initUser("admin", 3);
            await app.mock.initChannel("g");
            const admin = app.mock.client("admin", "g");
            await admin.receive("people.status");
            const scope = sharedMemory ? mindScope(currentSession) : sceneKey(currentSession);
            const ref = sharedMemory ? accountRef(currentSession.platform, "member") : "member";
            const store = new PersonStore(app.database, "review");
            await store.recognize(scope, ref, "Member");
            const identity = await store.find(scope, ref);
            await store.capture(scope, {
                id: "mode-source",
                userId: ref,
                name: "Member",
                text: "喜欢 Python",
                timestamp: Date.now(),
                provenance: {
                    platform: currentSession.platform,
                    selfId: currentSession.selfId,
                    channelId: currentSession.channelId,
                    scene: sceneKey(currentSession),
                    messageId: "mode-source",
                    personId: identity.person.id,
                    accountRevision: identity.accounts.find((a) => a.userId === ref).bindingRevision ?? 0,
                },
            });
            await store.settings(scope, { mode: "auto" }, "setup");
            const state = await store.read(scope);
            const history = await store.history(scope, 100);
            const summary = app.mock.client("admin", "g").receive("people.summarize member");
            t.onTestFinished(() => finishSummary?.({ text: '{"profile":"","messageIds":[]}' }));
            await Promise.race([
                started,
                summary.then((output) => {
                    throw new Error(`Summary never reached model: ${output.join("")}`);
                }),
            ]);
            for (const input of ["people.mode", "people.mode invalid", 'people.mode ""']) {
                const output = (await admin.receive(input)).join("");
                assert.match(output, /当前.*模式[：:]auto/, output);
                assert.match(output, /off.*review.*auto/, output);
                assert.match(output, /people\.mode review/, output);
                assert.doesNotMatch(output, /undefined/);
                if (input.includes("invalid")) assert.match(output, /无效|必须|仅支持/);
                assert.deepEqual(await store.read(scope), state, "query/invalid mode must not mutate persisted state");
                assert.deepEqual(await store.history(scope, 100), history, "query/invalid mode must not add settings audit");
                assert.equal(summarySignal.aborted, false, "query/invalid mode must not cancel an in-flight summary");
            }
            finishSummary({ text: '{"profile":"喜欢 Python","messageIds":["mode-source"]}' });
            const result = (await summary).join("");
            assert.doesNotMatch(result, /取消|失败|版本.*变化/);
            assert.equal((await store.find(scope, ref)).person.profile, "喜欢 Python");
            for (const mode of ["off", "review", "auto"]) {
                assert.match((await admin.receive(`people.mode ${mode}`)).join(""), new RegExp(`模式[：:]${mode}`));
                assert.equal((await store.read(scope)).settings.mode, mode);
            }
            const help = app.$commander.get("people.mode")!;
            assert.match(String(help._usage), /不填.*当前模式/);
            assert.ok(help._examples.includes("people.mode review"));
        } finally {
            finishSummary?.({ text: '{"profile":"","messageIds":[]}' });
            mockFork.dispose();
        }
    });
