import { expect, it } from "vitest";

import { LiveDeliveryWindow } from "../src/world/event-listener";
it("deduplicates live deliveries per bot, channel and generation, not by history membership", () => {
    const window = new LiveDeliveryWindow();
    const session: any = { platform: "test", selfId: "bot", channelId: "room", messageId: "m" };
    expect(window.accept(session, 1, 0)).toBe(true);
    expect(window.accept(session, 1, 1)).toBe(false);
    expect(window.accept({ ...session, selfId: "other" }, 1, 1)).toBe(true);
    expect(window.accept({ ...session, channelId: "other" }, 1, 1)).toBe(true);
    expect(window.accept(session, 2, 1)).toBe(true);
    expect(window.accept(session, 1, 120000)).toBe(true);
    window.clear();
    expect(window.accept(session, 1, 120001)).toBe(true);
});
