import { expect, it } from "vitest";

import { backfillFailureReason } from "../src/world/onebot-history";
it("reports known failures without leaking upstream payloads", () => {
    expect(backfillFailureReason(new Error("OneBot 历史查询超时"))).toBe("OneBot 历史查询超时");
    expect(backfillFailureReason(Object.assign(new Error("private"), { code: "ECONNRESET" }))).toBe("ECONNRESET");
    expect(backfillFailureReason(Object.assign(new Error("private"), { name: "private", code: "private" }))).toBe("未分类异常");
    expect(backfillFailureReason(null)).toBe("未知异常");
});
