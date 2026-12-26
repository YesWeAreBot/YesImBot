import type { Context } from "koishi";

import type { ZhipuEngineConfig, SearchEngine } from "../types.js";
import { engineTimeout, requestJson } from "../utils.js";

interface ZhipuResponse {
    error?: unknown;
    search_result?: Array<{ title?: string; link?: string; content?: string; publish_date?: string }>;
}
export function createZhipuEngine(config: ZhipuEngineConfig, pluginTimeout: number, ctx?: Context): SearchEngine {
    const timeoutMs = engineTimeout(config, pluginTimeout);
    return {
        id: config.id,
        backend: config.backend,
        async search({ query, limit, signal }) {
            const provider = ctx?.yesimbot?.config?.providers?.find((p) => p.name === config.providerName && p.type === "Zhipu");
            if (!provider?.apiKey) throw new Error("未找到可用的智谱提供商");
            // Keep the shared provider credential bound to the official endpoint.
            const data = await requestJson<ZhipuResponse>("https://open.bigmodel.cn/api/paas/v4/web_search", {
                method: "POST",
                headers: { authorization: `Bearer ${provider.apiKey}` },
                body: { search_engine: "search_std", search_query: query, count: Math.min(50, Math.max(1, limit)) },
                timeoutMs,
                signal,
            });
            if (data?.error || !Array.isArray(data?.search_result)) throw new Error("智谱搜索响应异常");
            return {
                results: data.search_result
                    .flatMap((item) =>
                        item?.link
                            ? [{ title: item.title?.trim() || item.link, url: item.link, snippet: item.content ?? "", publishedAt: item.publish_date }]
                            : [],
                    )
                    .slice(0, limit),
            };
        },
    };
}
