import type { Context } from "koishi";
import { afterEach, expect, it, vi } from "vitest";

import { EngineConfigSchema } from "../src/extension/builtin/search/config";
import { createEngines } from "../src/extension/builtin/search/engines/index";

afterEach(() => vi.unstubAllGlobals());
const context = (type: string) => ({ yesimbot: { config: { providers: [{ name: "glm", type, apiKey: "fixture-key" }] } } }) as unknown as Context;
function make(type = "Zhipu") {
    const config = EngineConfigSchema({ id: "z", backend: "zhipu", providerName: "glm" });
    return createEngines([config], 1000, context(type))[0];
}
const request = { query: "Koishi", limit: 3, signal: AbortSignal.timeout(5000) };
it("uses only the official search endpoint and maps Zhipu hits", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit & { body: string }) => Promise<Response>>().mockResolvedValue(
        Response.json({
            search_result: [{ title: "T", link: "https://example.org", content: "C", publish_date: "2026-01-10" }, { title: "missing link" }],
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await make().search!(request);
    expect(result.results).toEqual([{ title: "T", url: "https://example.org", snippet: "C", publishedAt: "2026-01-10" }]);
    expect(fetch).toHaveBeenCalledWith(
        "https://open.bigmodel.cn/api/paas/v4/web_search",
        expect.objectContaining({ redirect: "error", method: "POST", headers: expect.objectContaining({ authorization: "Bearer fixture-key" }) }),
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ search_engine: "search_std", search_query: "Koishi", count: 3 });
});
it("never borrows another provider key", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit & { body: string }) => Promise<Response>>();
    vi.stubGlobal("fetch", fetch);
    await expect(make("OpenAI").search!(request)).rejects.toThrow("智谱");
    expect(fetch).not.toHaveBeenCalled();
});
it("does not surface provider errors or keys", async () => {
    vi.stubGlobal(
        "fetch",
        vi
            .fn<(url: string, init: RequestInit & { body: string }) => Promise<Response>>()
            .mockResolvedValue(Response.json({ error: { message: "private fixture-key" } })),
    );
    await expect(make().search!(request)).rejects.toThrow("智谱搜索响应异常");
});
