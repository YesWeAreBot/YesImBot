import { Context } from "koishi";
import { expect, it } from "vitest";

import { englishSchema } from "../client/english";
import { commandDescriptions, registerCommandDescriptions } from "../src/commands/descriptions";

it("resolves command descriptions in both Koishi locales", async () => {
    const app = new Context();
    try {
        registerCommandDescriptions(app);
        for (const [key, [zh, en]] of Object.entries(commandDescriptions)) {
            const name = "commands." + key + ".description";
            expect(app.i18n.text(["zh-CN"], [name], {})).toBe(zh);
            expect(app.i18n.text(["en-US"], [name], {})).toBe(en);
        }
    } finally {
        await app.stop();
    }
});
it("translates nested help without changing the original schema", () => {
    const schema = { type: "object", meta: {}, dict: { afterSendRefresh: { type: "boolean", meta: { description: "发送后" } } } };
    expect(englishSchema(schema, "busyFollowUp").dict!.afterSendRefresh.meta.description).toContain("16,000");
    expect(schema.dict.afterSendRefresh.meta.description).toBe("发送后");
});
