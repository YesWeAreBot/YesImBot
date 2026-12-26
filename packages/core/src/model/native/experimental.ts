import { AsyncLocalStorage } from "node:async_hooks";

import { supportsDynamicContext, getProviderBaseURL, type ProviderConfig, type ModelConfig } from "../config";
import { combineUsage, normalizeUsage, type TokenUsage } from "../token-usage";
import { completed, inlineImage, partsOf, type Json, safeToolArguments, rejectUnknown } from "./shared";

interface Interaction {
    key: string;
    id: string;
    system: string;
    original: Json[];
    current: Json[];
    calls: Json[];
    results: Json[];
    instructed: boolean;
}
const cycles = new AsyncLocalStorage<{ previous?: Interaction; loaded?: Map<string, Set<string>> }>();
const selection = new AsyncLocalStorage<ModelConfig>();
export function withInteractionCycle<T>(fn: () => T) {
    return cycles.run({}, fn);
}
export function recordInteractionResult(name: string, status: string) {
    const cycle = cycles.getStore();
    // A paused send includes an unsubmitted tail in its original arguments. Start clean, even in reference mode.
    if (cycle && name === "send_message" && status === "paused") {
        cycle.previous = undefined;
        return;
    }
    const previous = cycle?.previous;
    if (!previous) return;
    const call = previous.calls[previous.results.length];
    if (call?.name !== name) return;
    // Observation data stays in the freshly permission-filtered user context.
    previous.results.push({
        type: "function_result",
        name,
        call_id: call.id,
        result: [{ type: "text", text: JSON.stringify({ status, details: "See current conversation context." }) }],
    });
}
export function experimentalModel(model: ModelConfig) {
    return (
        !!model?.modelId &&
        supportsDynamicContext(model.experimentProvider, model.modelId) &&
        (model.experimentProvider === "DeepSeek" ? !!model.deferredTools?.some((x) => x.trim()) : model.interactionUpdates === true)
    );
}
export function supportsExperimentalMessages(
    providerType: string | undefined,
    messages: ReadonlyArray<{ role?: string; tool_calls?: unknown }> | undefined,
): boolean {
    if (!messages?.length) return false;
    if (messages.some((m) => m.role === "tool" || Boolean(m.tool_calls))) return false;
    if (providerType === "Google Gemini") {
        let userCount = 0;
        for (const m of messages) {
            if (m.role === "user") userCount++;
            else if (m.role !== "system") return false;
        }
        return userCount === 1;
    }
    return true;
}
export function withExperimentalRequest<T>(model: ModelConfig, fn: () => T) {
    return selection.run(model, fn);
}

type Post = (data: Json) => Promise<Response>;
function normalized(value: Json, catalog: Json[], calls: Json[], content: string, usage: Json) {
    const seen = new Set<string>();
    const tool_calls = calls.map((c) => {
        const id = c.call_id ?? c.id;
        if (!id || typeof id !== "string" || seen.has(id) || !catalog.some((t) => t.name === c.name)) throw new Error("工具尚未加载、未授权或调用 ID 无效");
        seen.add(id);
        const args = typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {});
        safeToolArguments(args);
        return { id, type: "function", function: { name: c.name, arguments: args } };
    });
    return Response.json(completed({ content, ...(calls.length ? { tool_calls } : {}) }, calls.length ? "tool_calls" : "stop", usage, value.id));
}
async function deepseek(body: Json, model: ModelConfig, catalog: Json[], post: Post) {
    const deferred = new Set(model.deferredTools?.map((n) => n.trim()));
    const cycle = cycles.getStore();
    const key = JSON.stringify([model.providerName, body.model]);
    const loaded = cycle?.loaded?.get(key) ?? new Set<string>();
    for (const name of loaded) deferred.delete(name);
    deferred.delete("send_message");
    deferred.delete("end_turn_without_reply");
    const visible = catalog.filter((t) => !deferred.has(t.name));
    const pending = catalog.filter((t) => deferred.has(t.name));
    const tools = [...visible];
    if (pending.length)
        tools.push({
            type: "tool_search",
            execution: "client",
            description: "Load additional functions by exact name before calling them: " + pending.map((t) => t.name).join(", "),
            parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        });
    const input: Json[] = body.messages.map((m: Json) => {
        if (!["user", "assistant", "system"].includes(m.role) || m.tool_calls) throw new Error("Responses 不支持此历史格式");
        return {
            role: m.role,
            content: partsOf(m.content)
                .map((p) => {
                    if (p.type !== "text") throw new Error("DeepSeek 延迟加载仅支持文本");
                    return p.text;
                })
                .join("\n"),
        };
    });
    const rounds: TokenUsage[] = [];
    const searches = new Set<string>();
    for (let round = 0; round <= 2; round++) {
        const response = await post({
            model: body.model,
            tools,
            input,
            tool_choice: "required",
            reasoning: body.thinking?.type === "disabled" ? { effort: "none" } : body.reasoning,
            temperature: body.temperature,
            top_p: body.top_p,
            max_output_tokens: body.max_completion_tokens ?? body.max_tokens,
        });
        if (!response.ok) return response;
        const data = (await response.json()) as Json;
        if (data.status !== "completed" || !Array.isArray(data.output) || data.error || data.output.some((o: Json) => o.status && o.status !== "completed"))
            throw new Error("DeepSeek Responses 未完整结束");
        rounds.push(normalizeUsage(data.usage));
        const calls = data.output.filter((o: Json) => o.type === "function_call");
        const queries = data.output.filter((o: Json) => o.type === "tool_search_call");
        if (!queries.length)
            return normalized(
                data,
                visible,
                calls,
                data.output
                    .flatMap((o: Json) => o.content ?? [])
                    .map((p: Json) => p.text ?? "")
                    .join(""),
                combineUsage(rounds),
            );
        if (round === 2 || calls.length || queries.length > 16) throw new Error("工具搜索超限或混合了尚未执行的函数调用");
        input.push(...data.output);
        for (const q of queries) {
            const query = q.arguments?.query;
            if (!q.call_id || searches.has(q.call_id) || q.execution !== "client" || typeof query !== "string" || !query.trim() || query.length > 256)
                throw new Error("工具搜索参数无效");
            searches.add(q.call_id);
            const terms = query
                .toLowerCase()
                .split(/[ ,，]+/)
                .filter(Boolean);
            const matches = pending.filter((t) => !visible.includes(t) && terms.some((term) => t.name.toLowerCase() === term));
            if (!matches.length)
                matches.push(
                    ...pending
                        .filter((t) => !visible.includes(t) && terms.some((term) => (t.name + " " + (t.description ?? "")).toLowerCase().includes(term)))
                        .slice(0, 5),
                );
            visible.push(...matches);
            if (cycle) {
                for (const t of matches) loaded.add(t.name);
                (cycle.loaded ??= new Map()).set(key, loaded);
            }
            input.push({ type: "tool_search_output", execution: "client", call_id: q.call_id, tools: matches });
        }
    }
    throw new Error("工具搜索超限");
}
const changed = (from: Json[], to: Json[]) => from.filter((a) => !to.some((b) => JSON.stringify(a) === JSON.stringify(b)));
async function gemini(body: Json, model: ModelConfig, tools: Json[], post: Post) {
    const cycle = cycles.getStore();
    const key = JSON.stringify([model.providerName, body.model]);
    const system = body.messages
        .filter((m: Json) => m.role === "system")
        .map((m: Json) => m.content)
        .join("\n");
    const users = body.messages.filter((m: Json) => m.role === "user");
    if (users.length !== 1 || body.messages.some((m: Json) => !["user", "system"].includes(m.role))) throw new Error("Interactions 仅支持核心生成的单轮输入");
    const last = cycle?.previous;
    const prev = last && last.key === key && last.system === system && last.calls.length === last.results.length ? last : undefined;
    const input: Json[] = [...(prev?.results ?? [])];
    const note = model.continuationInstruction?.trim();
    if (prev) {
        const added = changed(tools, prev.current),
            removed = changed(prev.current, tools).map((t) => ({ type: "function", name: t.name }));
        const instruction = prev.instructed ? undefined : note;
        if (added.length || removed.length || instruction)
            input.push({
                type: "system_input",
                ...(instruction ? { content: [{ type: "text", text: instruction }] } : {}),
                ...(added.length ? { added_tools: added } : {}),
                ...(removed.length ? { removed_tools: removed } : {}),
            });
    }
    input.push({
        type: "user_input",
        content: partsOf(users[0].content).map((part) => {
            if (part.type === "text") return { type: "text", text: part.text };
            const image = part.type === "image_url" && inlineImage(part.image_url?.url);
            if (!image) throw new Error("Interactions 仅支持文本和内嵌图片");
            return { type: "image", mime_type: image.mimeType, data: image.data };
        }),
    });
    const original = prev?.original ?? tools;
    const response = await post({
        model: body.model.replace(/^models\//, ""),
        store: true,
        previous_interaction_id: prev?.id,
        system_instruction: system,
        tools: original,
        input,
        generation_config: {
            temperature: body.temperature,
            top_p: body.top_p,
            max_output_tokens: body.max_completion_tokens ?? body.max_tokens,
            tool_choice: { allowed_tools: { mode: "any", tools: tools.map((t) => t.name) } },
        },
    });
    if (!response.ok) return response;
    const data = (await response.json()) as Json;
    if (typeof data.id !== "string" || !data.id || !Array.isArray(data.steps) || data.error) throw new Error("Interactions 响应无效");
    const calls = data.steps.filter((s: Json) => s.type === "function_call");
    if (calls.some((c: Json) => !c.id || typeof c.id !== "string") || data.status !== (calls.length ? "requires_action" : "completed"))
        throw new Error("Interactions 未完整结束");
    const message = data.steps
        .filter((s: Json) => s.type === "model_output")
        .flatMap((s: Json) => s.content)
        .map((p: Json) => p.text ?? "")
        .join("");
    const result = normalized(data, tools, calls, message, {
        prompt_tokens: data.usage?.total_input_tokens,
        completion_tokens: data.usage?.total_output_tokens,
        total_tokens: data.usage?.total_tokens,
    });
    if (cycle) cycle.previous = { key, id: data.id, system, original, current: tools, calls, results: [], instructed: !!prev && !!note };
    return result;
}
export function experimentalTransport(config: ProviderConfig, transport: typeof fetch, ordinary: typeof fetch): typeof fetch {
    return async (input, init) => {
        const selected = selection.getStore();
        if (!selected || selected.experimentProvider !== config.type || !experimentalModel(selected) || typeof init?.body !== "string")
            return ordinary(input, init);
        const body = JSON.parse(init.body);
        if (body.model !== selected.modelId || !body.tools?.length || !supportsExperimentalMessages(config.type, body.messages)) return ordinary(input, init);
        const google = config.type === "Google Gemini";
        rejectUnknown(body, [
            "model",
            "messages",
            "tools",
            "tool_choice",
            "temperature",
            "top_p",
            "max_tokens",
            "max_completion_tokens",
            "stream",
            "stream_options",
            ...(!google ? ["thinking", "reasoning"] : []),
        ]);
        const base = new URL(getProviderBaseURL(config));
        if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) throw new Error("模型服务地址无效");
        base.pathname = base.pathname.replace(/\/?$/, "/") + (google ? "interactions" : "responses");
        const headers = new Headers({ "content-type": "application/json" });
        if (google) headers.set("x-goog-api-key", config.apiKey);
        else headers.set("Authorization", "Bearer " + config.apiKey);
        const post: Post = (data) => {
            init.signal?.throwIfAborted();
            return transport(base, { method: "POST", headers, redirect: "error", signal: init.signal, body: JSON.stringify(data) });
        };
        const tools = body.tools.map((t: Json) => {
            if (t.type !== "function" || !t.function?.name) throw new Error("实验接口仅支持函数工具");
            return { type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters };
        });
        return google ? gemini(body, selected, tools, post) : deepseek(body, selected, tools, post);
    };
}
