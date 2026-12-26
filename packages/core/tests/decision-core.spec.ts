import { expect, it } from "vitest";

import { AgentCore } from "../src/agent/agent-core";
import { DecisionRecords } from "../src/agent/decision-record";
import { ReplyControl } from "../src/agent/reply-control";
import { StimulusScheduler } from "../src/agent/scheduler";
import { WillingnessManager } from "../src/agent/willing";
import { LogLevel, LoggerService } from "../src/logger";
import { loggingStub, stubCtx } from "./helpers/yesimbot";

function setup() {
    const logs: string[] = [];
    const target = { platform: "qq", selfId: "bot", channelId: "g", isDirect: false };
    const session: any = {
        ...target,
        cid: "qq:g",
        content: "private-text-marker",
        userId: "u",
        elements: [],
        stripped: {},
        bot: { selfId: "bot" },
        resolve: (v: any) => v,
    };
    const config: any = {
        base: { text: 12 },
        attribute: { atMention: 100, isQuote: 15, isDirectMessage: 40 },
        interest: { keywords: [], keywordMultiplier: 1.2, defaultMultiplier: 1 },
        lifecycle: { maxWillingness: 100, probabilityThreshold: 10, probabilityAmplifier: 1, replyCost: 35 },
    };
    const core: any = Object.create(AgentCore.prototype);
    const logger = { debug() {} };
    const ctx = stubCtx({ logging: { getLogger: () => logger } }, { on() {} });
    const scheduled: any[] = [];
    const decisions = new DecisionRecords();
    Object.assign(core, {
        activeTurnSettlements: new Map(),
        resettingHistory: new Set(),
        historyTargets: new Map(),
        resetStimuli: new Map(),
        config,
        stopped: false,
        decisions,
        pendingAssessments: new Map(),
        topicScores: new Map(),
        activeTurns: new Map(),
        willing: new WillingnessManager(ctx, config, loggingStub(logger)),
        scheduler: { noteUserMessage() {}, isBusy: () => false, schedule: (s: any) => scheduled.push(s) },
        worldState: { isBotMuted: () => false, peekBotMuted: () => false },
    });
    core.replyControl = new ReplyControl(
        { load: async () => [], save: async () => {}, remove: async () => {} },
        () => {},
        async () => {},
    );
    Object.defineProperty(core, "logger", {
        configurable: true,
        value: { debug: (message: string) => logs.push(message), info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) },
    });
    Object.defineProperty(core, "ctx", { value: ctx });
    return { core, ctx, session, target, decisions, scheduled, logs };
}

it("records the actual roll and accepted scheduling without retaining message text", () => {
    const t = setup();
    const random = Math.random;
    let draws = 0;
    Math.random = () => {
        draws++;
        return 0.2;
    };
    try {
        t.core.receiveStimulus({ type: "user_message", session: t.session });
        const record = t.decisions.latest(t.target)!;
        expect(record.stage).toBe("scheduled");
        expect(record.roll).toBe(0.2);
        expect(record.calculation?.after).toBe(12);
        expect(JSON.stringify(record)).not.toContain("private-text-marker");
        expect(t.core.queryDecision(t.session)).toContain("0.2");
        expect(draws).toBe(1);
        expect(t.scheduled).toHaveLength(1);
    } finally {
        Math.random = random;
    }
});

it.each(["observe", "adjust"] as const)("records semantic results and applies the correct gain in %s mode", async (mode) => {
    const t = setup();
    let evaluations = 0;
    t.core.config.systemOne = {
        mode,
        evaluationModel: { providerName: "test", modelId: "test" },
        timeoutMs: 1000,
        historyLimit: 0,
        interests: "test",
        influence: 0.5,
    };
    t.session.toJSON = () => ({ message: { content: t.session.content } });
    // 构造注入后 AgentCore 通过 this.modelService 取接话评估模型，不再读取 ctx 上的服务。
    Object.assign(t.core, {
        modelService: {
            getEvaluationModel: () => ({
                evaluate: async () => {
                    evaluations++;
                    return { answers: { addressed: { noul: 1 }, interested: { noul: 0 }, others: { noul: 0 } } };
                },
            }),
        },
    });
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const record = t.decisions.latest(t.target)!;
    expect(record.assessment).toMatchObject({
        mode,
        multiplier: 1.5,
        status: "completed",
        answers: { addressed: 1, interested: 0, others: 0 },
    });
    expect(record.calculation?.assessmentMultiplier).toBe(mode === "adjust" ? 1.5 : 1);
    expect(record.calculation?.after).toBe(mode === "adjust" ? 18 : 12);
    t.core.queryDecision(t.session);
    expect(evaluations).toBe(1);
    expect(t.logs.join("\n")).toContain(mode === "adjust" ? "System One 1.500（参与计分）" : "System One 1.500（仅观察）");
});

it("explains direct-message bypass without starting a semantic request", () => {
    const t = setup();
    t.session.isDirect = true;
    t.core.config.systemOne = { mode: "adjust", evaluationModel: { providerName: "p", modelId: "m" } };
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(t.logs.join("\n")).toContain("私聊");
    expect(t.decisions.latest({ ...t.target, isDirect: true })?.assessment?.status).toBe("bypassed");
});

it("records suppression and muting without scheduling a reply", async () => {
    const t = setup();
    await t.core.replyControl.set(t.target, ["all"], 1000);
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(t.decisions.latest(t.target)?.reason).toBe("reply_suppressed");
    expect(t.logs.join("\n")).toContain("管理员暂停回复 · 抑制类别 all");
    expect(t.logs.join("\n")).not.toContain("private-text-marker");
    expect(t.core.willing.getCurrentWillingness(JSON.stringify(["qq", "bot", "g"]))).toBe(0);
    await t.core.replyControl.resume(t.target);
    t.core.worldState.isBotMuted = () => true;
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(t.decisions.latest(t.target)?.reason).toBe("muted");
    expect(t.logs.join("\n")).toContain("机器人被禁言");
    expect(t.scheduled).toHaveLength(0);
});

it("separates Telegram topic decisions, scheduler keys, willingness and mute checks by guild", () => {
    const f = setup();
    const muted: string[] = [];
    f.core.worldState.isBotMuted = (cid: string) => {
        muted.push(cid);
        return false;
    };
    const a = { ...f.session, platform: "telegram", channelId: "7", guildId: "-10001", cid: "telegram:7" };
    const b = { ...a, guildId: "-10002" };
    const random = Math.random;
    Math.random = () => 0;
    try {
        f.core.receiveStimulus({ type: "user_message", session: a });
        f.core.receiveStimulus({ type: "user_message", session: b });
        const first = f.decisions.latest(a)!,
            second = f.decisions.latest(b)!;
        expect(first.id).not.toBe(second.id);
        expect(first.target.guildId).toBe("-10001");
        expect(second.calculation?.before).toBe(0);
        expect(first.key).not.toBe(second.key);
        expect(f.scheduled.map((s) => s.channelCid)).toEqual([first.key, second.key]);
        expect(new Set(muted)).toEqual(new Set(['telegram:telegram-topic:["-10001","7"]', 'telegram:telegram-topic:["-10002","7"]']));
        expect(a.channelId).toBe("7");
    } finally {
        Math.random = random;
    }
});

function continuationSetup(mode = "trigger") {
    const t = setup();
    t.ctx.filter = () => true;
    t.core.config.lifecycle.probabilityThreshold = 99;
    t.core.config.continuation = { enabled: true, mode, willingnessGain: 35, maxDurationSeconds: 300 };
    const state = {
        unknown: false,
        state: {
            revision: 1,
            topic: "",
            openIssues: [],
            sourceMessageIds: ["original"],
            updatedAt: new Date().toISOString(),
            followUp: { userIds: ["u"], expiresAt: Date.now() + 60000 },
        },
    };
    t.core.worldState.getConversationState = async () => state;
    t.core.worldState.isChannelAllowed = () => true;
    t.core.worldState.l2_manager = { getHistoryGeneration: () => 0 };
    return { ...t, state };
}
const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));
it("admits an explicit continuation despite low willingness without an extra model request", async () => {
    const t = continuationSetup();
    t.core.receiveStimulus({ type: "user_message", session: t.session, payload: { messageIds: ["incoming"] } });
    await nextTick();
    expect(t.scheduled).toHaveLength(1);
    expect(t.scheduled[0].continuation).toMatchObject({ revision: 1, sourceMessageIds: ["original"] });
    expect(t.decisions.latest(t.target)?.reason).toBe("conversation_continuation");
    expect(t.core.willing.getCurrentWillingness(t.decisions.latest(t.target)!.key)).toBe(12);
});
it("can only add willingness and leaves the final probability decision in place", async () => {
    const t = continuationSetup("willingness");
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await nextTick();
    expect(t.scheduled).toHaveLength(0);
    expect(t.decisions.latest(t.target)?.calculation).toMatchObject({ before: 0, after: 47, continuationGain: 35 });
});
it("falls back to ordinary willingness if validated state cannot be read", async () => {
    const t = continuationSetup();
    t.core.worldState.getConversationState = async () => {
        throw new Error("database failure");
    };
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await nextTick();
    expect(t.scheduled).toHaveLength(0);
    expect(t.decisions.latest(t.target)?.calculation?.after).toBe(12);
});
it.each(["identity", "history", "permission", "pause", "stop", "mute"])("does not admit a pending continuation after %s changes", async (change) => {
    const t = continuationSetup();
    let release!: (state: unknown) => void;
    t.core.worldState.getConversationState = () =>
        new Promise((resolve) => {
            release = resolve;
        });
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await nextTick();
    if (change === "identity") t.session.channelId = "other";
    if (change === "history") t.core.worldState.l2_manager.getHistoryGeneration = () => 1;
    if (change === "permission") t.core.worldState.isChannelAllowed = () => false;
    if (change === "pause") await t.core.replyControl.set(t.target, ["all"], 1000);
    if (change === "stop") t.core.stopped = true;
    if (change === "mute") t.core.worldState.isBotMuted = () => true;
    release(t.state);
    await nextTick();
    expect(t.scheduled).toHaveLength(0);
    expect(t.core.willing.getCurrentWillingness(t.decisions.latest(t.target)!.key)).toBe(0);
});

it("does not defer busy-message admission behind continuation database reads", () => {
    const t = continuationSetup();
    t.core.scheduler.isBusy = () => true;
    let reads = 0;
    t.core.worldState.getConversationState = async () => {
        reads++;
        return t.state;
    };
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(reads).toBe(0);
    expect(t.decisions.latest(t.target)?.calculation?.after).toBe(12);
});
it("marks only continuation-dependent admission for expiration cancellation", async () => {
    const t = continuationSetup();
    t.core.config.prioritizeMentions = true;
    t.session.elements = [{ type: "at", attrs: { id: "bot" } }];
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await nextTick();
    expect(t.scheduled).toHaveLength(1);
    expect(t.scheduled[0].continuationRequired).toBe(false);
});

it("does not revive a read admitted before a mute and immediate unmute", async () => {
    const t = continuationSetup();
    let release!: (state: unknown) => void;
    t.core.worldState.getConversationState = () =>
        new Promise((resolve) => {
            release = resolve;
        });
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await nextTick();
    t.core.resetWillingness(t.decisions.latest(t.target)!.key);
    release(t.state);
    await nextTick();
    expect(t.scheduled).toHaveLength(0);
    expect(t.decisions.latest(t.target)?.stage).toBe("cancelled");
});

it("retains topic willingness across mentions and failed assessment", async () => {
    const t = setup();
    t.core.config.topics = { enabled: true, model: { providerName: "test", modelId: "test" } };
    const topic = { id: "a", label: "A", scoreKey: "topic-A", share: 1, interest: 0.5, multiplier: 1 };
    t.core.topics = {
        noteMessage() {},
        getCurrent: () => undefined,
        getTopics: () => [topic],
        getFocus: () => topic,
        chooseFocus: () => topic,
        assess: async () => undefined,
    };
    t.core.willing.addBackgroundWillingness(t.session, topic.scoreKey, 80);
    t.core.willing.handlePostReply(t.session, topic.scoreKey);
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.decisions.latest(t.target)?.calculation?.before).toBe(45);
    const remaining = t.core.willing.getCurrentWillingness(topic.scoreKey);
    t.session.elements = [{ type: "at", attrs: { id: "bot" } }];
    t.session.stripped = { atSelf: true };
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(t.decisions.latest(t.target)?.calculation?.before).toBe(remaining);
    expect(t.scheduled.at(-1).scoringTopic.scoreKey).toBe(topic.scoreKey);
    expect(t.decisions.latest(t.target)?.scoreKey).toBe(topic.scoreKey);
});
it("keeps continuation source context separate while retaining topic score", async () => {
    const t = continuationSetup("willingness");
    t.core.config.lifecycle.probabilityThreshold = 10;
    t.core.config.topics = { enabled: true, model: { providerName: "test", modelId: "test" } };
    const topic = { id: "a", label: "A", scoreKey: "topic-A", share: 1, interest: 0.5, multiplier: 1 };
    t.core.topics = {
        noteMessage() {},
        getCurrent: () => topic,
        getTopics: () => [topic],
        getFocus: () => topic,
        chooseFocus: () => topic,
        assess: async () => topic,
    };
    t.core.willing.addBackgroundWillingness(t.session, topic.scoreKey, 45);
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    await nextTick();
    expect(t.decisions.latest(t.target)?.calculation?.before).toBe(45);
    expect(t.scheduled[0].topic).toBeUndefined();
    expect(t.scheduled[0].scoringTopic.scoreKey).toBe(topic.scoreKey);
});
it("fallback preserves unrelated topic scores and disabled topics use the ordinary pool", () => {
    const t = setup();
    t.core.config.topics = { enabled: true, model: { providerName: "test", modelId: "test" } };
    const topics = ["a", "b"].map((id) => ({ id, label: id, scoreKey: "topic-" + id, share: 0.5, interest: 0.5, multiplier: 1 }));
    t.core.topics = { noteMessage() {}, getCurrent: () => undefined, getTopics: () => topics, getFocus: () => topics[0], chooseFocus() {} };
    const key = JSON.stringify(["qq", "bot", "g"]);
    t.core.topicScores.set(key, new Set(topics.map((topic) => topic.scoreKey)));
    for (const topic of topics) t.core.willing.addBackgroundWillingness(t.session, topic.scoreKey, 45);
    t.session.stripped = { atSelf: true };
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(t.core.willing.getCurrentWillingness("topic-b")).toBe(45);
    expect(t.decisions.latest(t.target)?.scoreKey).toBe("topic-a");
    t.core.config.topics.enabled = false;
    t.core.receiveStimulus({ type: "user_message", session: t.session });
    expect(t.decisions.latest(t.target)?.scoreKey).toBe(key);
    expect(t.decisions.latest(t.target)?.calculation?.before).toBe(0);
});

it("separates normal, muted, paused and busy group messages in interleaved logs", async () => {
    const t = setup();
    const ctx = stubCtx(
        {},
        {
            logger: () => ({ debug: (line: string) => t.logs.push(line) }),
            debounce: (run: (value: any) => unknown) => Object.assign((value: any) => run(value), { dispose() {} }),
        },
    );
    const logging = new LoggerService(ctx, { logging: { level: LogLevel.DEBUG }, errorReporting: {} } as any);
    Object.defineProperty(t.core, "logger", { value: logging.getLogger("agent") });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
        release = resolve;
    });
    const scheduler = new StimulusScheduler(
        ctx,
        { debounceMs: 0, newMessageStrategy: "immediate" } as any,
        async ({ session }) => {
            if (session.messageId === "prior") await barrier;
        },
        logging,
    );
    t.core.scheduler = scheduler;
    t.core.worldState.isBotMuted = (cid: string) => cid === "qq:b";
    await t.core.replyControl.set({ ...t.target, channelId: "c" }, ["all"], 60_000);
    const message = (channelId: string, messageId: string) => ({
        ...t.session,
        channelId,
        messageId,
        stripped: { atSelf: true },
    });
    t.core.config.prioritizeMentions = true;
    try {
        for (const [channelId, id] of [
            ["d", "prior"],
            ["a", "101"],
            ["b", "102"],
            ["c", "103"],
            ["d", "104"],
        ])
            t.core.receiveStimulus({ type: "user_message", session: message(channelId, id) });

        expect(t.logs.some((line) => /\[qq\/bot\/群聊 a\] \[消息 101\].*意愿.*提交调度/u.test(line))).toBe(true);
        expect(t.logs.filter((line) => line.includes("[消息 102]"))).toEqual([expect.stringContaining("跳过意愿判定 · 机器人被禁言")]);
        expect(t.logs.filter((line) => line.includes("[消息 103]"))).toEqual([expect.stringContaining("跳过意愿判定 · 管理员暂停回复")]);
        expect(t.logs.some((line) => /\[qq\/bot\/群聊 d\] \[消息 104\].*回复正在执行 · 已排队/u.test(line))).toBe(true);
        expect(t.logs.join("\n")).not.toMatch(/跳过辅助模型评估|private-text-marker/);
    } finally {
        scheduler.dispose();
        release();
        await logging.stop();
    }
});
