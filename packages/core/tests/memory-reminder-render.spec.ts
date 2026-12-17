import { readFileSync } from "node:fs";

import { expect, it, onTestFinished } from "vitest";

import { apply as applyPersonMemory } from "../../person-memory/src/index";
import { fixture } from "../../person-memory/tests/helpers";
import { PromptService } from "../src/prompt/service";
import { loggingStub } from "./helpers/yesimbot";

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const syntax = "{{session.bot.config.token}} {{#unclosed}} {{> agent.system}}";
const session: any = {
    platform: "onebot",
    channelId: "g",
    selfId: "bot",
    userId: "u",
    isDirect: false,
    content: "hello",
    author: { id: "u", name: "User" },
    bot: { selfId: "bot", config: { token: "FAKE_SECRET_MUST_NOT_LEAK" } },
};

it.each([true, false])("recalls group sources without releasing private messages, contextual=%s", async (contextualRecall) => {
    let prompt!: PromptService;
    const app = await fixture({ onTestFinished } as any, (ctx) => {
        prompt = new PromptService(ctx, { injectionPlaceholder: "extensions" } as any, loggingStub(logger));
        Object.defineProperty(ctx, "bots", {
            value: [
                { platform: "onebot", selfId: "bot", session: (event: any) => ({ ...event, channelId: event.channel.id, isDirect: event.channel.type === 1 }) },
            ],
        });
        ctx.set("yesimbot", {
            prompt,
            tool: { capabilities: { trustedToolSession: 1 }, registerTool: () => () => {}, unregisterTool() {} },
            world: { capabilities: { beforeUserStimulus: 1, memoryCorrectionFilter: 1 }, isChannelAllowed: () => true },
        });
        ctx.plugin({
            inject: ["database", "yesimbot"],
            apply: (ready) =>
                applyPersonMemory(ready, {
                    enabled: true,
                    mode: "auto",
                    sharedMemory: true,
                    contextualRecall,
                    modelGroup: "",
                    summaryThreshold: 6,
                    cooldownSeconds: 600,
                    timeoutSeconds: 30,
                    maxQueue: 32,
                    automaticRecall: true,
                    recallScope: "mind",
                    profileSystemPrompt: `PROFILE_POLICY ${syntax}`,
                } as any),
        });
    });
    await prompt.start();
    const { SystemBaseTemplate } = await import("../src/contracts/prompt-templates");
    for (const [ch, uid, text, direct] of [
        ["A", "alice", "蓝莓蛋糕放在七号柜", false],
        ["dm", "bob", "蓝莓蛋糕放在八号柜", true],
        ["g", "admin", "记得蓝莓蛋糕吗", false],
    ] as const) {
        await app.parallel("yesimbot/before-user-stimulus", {
            ...session,
            channelId: ch,
            isDirect: direct,
            userId: uid,
            messageId: ch,
            content: text,
            timestamp: Date.now(),
            author: { name: uid },
        });
    }
    prompt.registerTemplate("agent.system", SystemBaseTemplate);
    const ask = { ...session, userId: "admin", messageId: "g", content: contextualRecall ? "蓝莓蛋糕在哪" : "记得蓝莓蛋糕吗" };
    const rendered = await prompt.render("agent.system", { session: ask });
    expect.soft(rendered).toContain("七号柜");
    expect(rendered).not.toContain("八号柜");
});
it("renders reminder body without L1 history", async () => {
    const { UserBaseTemplate } = await import("../src/contracts/prompt-templates");
    let prompt!: PromptService;
    await fixture({ onTestFinished } as any, (ctx) => {
        prompt = new PromptService(ctx, { injectionPlaceholder: "extensions" } as any, loggingStub(logger));
    });
    await prompt.start();
    const { dispatchReminder } = await import("../../durable-tasks/src/dispatch");
    let event: any;
    let stimulus: any;
    await dispatchReminder(
        {
            stimulusOwnerId: "owner",
            l2_manager: { getHistoryGeneration: () => 1 },
            recordSystemEvent: async (e: any) => {
                event = e;
                return true;
            },
        } as any,
        (_s, _name, s) => {
            stimulus = s;
        },
        () => true,
        session,
        { ...session, id: "probe123", content: "提醒买花", requester: "u" } as any,
        "owner",
    );
    expect(event.message).toBe("提醒买花");
    prompt.registerTemplate("agent.user", UserBaseTemplate);
    for (const name of ["world_state", "l1_history_item"])
        prompt.registerTemplate("agent.partial." + name, readFileSync("packages/core/resources/templates/" + name + ".mustache", "utf8"));
    const renderedTask = await prompt.render("agent.user", {
        session,
        WORLD_STATE: {
            triggerContext: { isScheduledTask: true, details: JSON.stringify(stimulus.payload) },
            l1_working_memory: { processed_events: [], new_events: [] },
        },
    });
    expect(renderedTask).toContain("probe123");
    expect(renderedTask).toContain("提醒买花");
});
