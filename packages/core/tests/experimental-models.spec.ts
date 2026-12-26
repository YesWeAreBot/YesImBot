import { createServer } from "node:http";

import { it, expect, onTestFinished } from "vitest";

import { ProviderConfigSchema, ModelAbility } from "../src/model/config";
import { ProviderFactoryRegistry } from "../src/model/factories";
import { withInteractionCycle, recordInteractionResult, experimentalModel } from "../src/model/native/experimental";
import { ProviderInstance } from "../src/model/provider-instance";
import { loggingStub } from "./helpers/yesimbot";

async function fixture(
    type: string,
    modelId: string,
    settings: Partial<import("../src/model/config").ModelConfig>,
    responses: any[],
    override?: import("../src/model/config").DynamicContextConfig,
) {
    const seen: any[] = [];
    const server = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(responses.shift() ?? {}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
        server.closeAllConnections();
        server.close();
    });
    const config = ProviderConfigSchema({
        type,
        name: "test",
        apiKey: "dummy",
        baseURL: "http://127.0.0.1:" + (server.address() as any).port + "/",
        models: [{ modelId, abilities: [ModelAbility.Chat, ModelAbility.FunctionCalling, ModelAbility.Evaluation], ...settings }],
    });
    const client = ProviderFactoryRegistry.get(config.type)!.createClient(config);
    const inst = new ProviderInstance(
        { yesimbot: {} } as any,
        config,
        client,
        loggingStub(),
        undefined,
        override ?? {
            enabled: true,
            models: [{ model: { providerName: "test", modelId }, enabled: true }],
            deepseek: { deferredTools: settings.deferredTools ?? [] },
            gemini: { continuationInstruction: settings.continuationInstruction ?? "" },
        },
    );
    const ask = (names: string[]) =>
        inst.getChatModel(modelId)!.chat({
            requestPurpose: "主对话",
            singleStep: true,
            toolChoice: "required",
            messages: [
                { role: "system", content: "fixed" },
                { role: "user", content: "user" },
            ],
            tools: names.map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } })),
        });
    return { ask, seen, inst, config };
}
it("loads only selected DeepSeek schemas via SDK, preserving reasoning, call IDs and total usage", async () => {
    const search = { type: "tool_search_call", execution: "client", call_id: "s", arguments: { query: "lookup" } };
    const reasoning = { type: "reasoning", summary: [] };
    const f = await fixture("DeepSeek", "deepseek-flash", { deferredTools: ["lookup", "other", "send_message"] }, [
        { status: "completed", output: [reasoning, search], usage: { input_tokens: 4, output_tokens: 2 } },
        {
            status: "completed",
            output: [{ type: "function_call", name: "lookup", call_id: "tool", arguments: "{}" }],
            usage: { input_tokens: 7, output_tokens: 3 },
        },
    ]);
    const reply = await f.ask(["send_message", "lookup", "other"]);
    expect(reply.toolCalls?.[0]).toMatchObject({ toolName: "lookup", toolCallId: "tool" });
    expect(reply.usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 5 });
    expect(f.seen.map((s) => s.url)).toEqual(["/responses", "/responses"]);
    expect(f.seen[0].body.tools.map((t: any) => t.name ?? t.type)).toEqual(["send_message", "tool_search"]);
    expect(f.seen[1].body.input.slice(-3)).toMatchObject([reasoning, search, { type: "tool_search_output", call_id: "s", tools: [{ name: "lookup" }] }]);
});
it("scopes Gemini changes to one cycle and keeps user text outside system_input", async () => {
    const response = { status: "requires_action", id: "interaction", steps: [{ type: "function_call", name: "keep", id: "tool", arguments: {} }] };
    const f = await fixture("Google Gemini", "gemini-4-neon", { interactionUpdates: true, continuationInstruction: "only trusted" }, [
        response,
        response,
        response,
    ]);
    await withInteractionCycle(async () => {
        await f.ask(["keep", "old"]);
        recordInteractionResult("keep", "success");
        await f.ask(["keep", "new"]);
    });
    await withInteractionCycle(() => f.ask(["keep"]));
    expect(f.seen.map((s) => s.url)).toEqual(["/interactions", "/interactions", "/interactions"]);
    expect(f.seen[1].body).toMatchObject({
        previous_interaction_id: "interaction",
        tools: f.seen[0].body.tools,
        input: [
            { type: "function_result", call_id: "tool" },
            { type: "system_input", content: [{ text: "only trusted" }], added_tools: [{ name: "new" }], removed_tools: [{ name: "old" }] },
            { type: "user_input" },
        ],
    });
    expect(f.seen[2].body.previous_interaction_id).toBeUndefined();
});
it.each([
    ["Google Gemini", "gemini-decision-2"],
    ["OpenAI", "gpt-6-luna"],
    ["TypeSafe", "jev-latest"],
])("normalizes %s decisions", async (type, model) => {
    const answers = type === "OpenAI" ? [{ type: "predicate", name: "a", probability: 0.8 }] : { a: { type: "noul", noul: 0.8 } };
    const f = await fixture(type, model, {}, [{ answers }]);
    const reply = await f.inst
        .getEvaluationModel(model)!
        .evaluate({ message: "x" }, { a: { type: "noul", instructions: "check", criteria: { true: "yes", false: "no" } } });
    expect(reply.answers.a.noul).toBe(0.8);
    expect(f.seen[0].url).toBe(type === "TypeSafe" ? "/systemone" : "/decisions");
    expect(f.seen[0].headers).toMatchObject(type === "Google Gemini" ? { "x-goog-api-key": "dummy" } : { authorization: "Bearer dummy" });
    expect(f.seen[0].body.questions).toMatchObject(
        type === "Google Gemini"
            ? { a: { criteria: { true_description: "yes", false_description: "no" } } }
            : type === "OpenAI"
              ? [{ type: "predicate", name: "a" }]
              : { a: { type: "noul" } },
    );
});
it("leaves other models and defaults unchanged", () => {
    expect(experimentalModel({ experimentProvider: "DeepSeek", modelId: "deepseek-v4-pro", deferredTools: ["foo"] } as any)).toBe(false);
    expect(experimentalModel({ experimentProvider: "Google Gemini", modelId: "gemini-4-neon" } as any)).toBe(false);
});

it("keeps loaded tools within a single cycle and only while authorized", async () => {
    const search = { status: "completed", output: [{ type: "tool_search_call", execution: "client", call_id: "s", arguments: { query: "lookup" } }] };
    const reply = { status: "completed", output: [{ type: "function_call", name: "send_message", call_id: "msg", arguments: "{}" }] };
    const f = await fixture("DeepSeek", "deepseek-flash", { deferredTools: ["lookup"] }, [search, reply, reply, reply, reply]);
    await withInteractionCycle(async () => {
        await f.ask(["send_message", "lookup"]);
        await f.ask(["send_message", "lookup"]);
        await f.ask(["send_message"]);
    });
    await withInteractionCycle(() => f.ask(["send_message", "lookup"]));
    expect(f.seen[2].body.tools.map((t: any) => t.name)).toContain("lookup");
    expect(f.seen[3].body.tools.map((t: any) => t.name)).not.toContain("lookup");
    expect(f.seen[4].body.tools.map((t: any) => t.name)).not.toContain("lookup");
});
it.each(["completed", "incomplete"])("rejects unauthorized or incomplete tool calls (%s)", async (status) => {
    const f = await fixture("DeepSeek", "deepseek-flash", { deferredTools: ["lookup"] }, [
        { status, output: [{ type: "function_call", name: "lookup", call_id: "x", arguments: "{}" }] },
    ]);
    await expect(f.ask(["send_message", "lookup"])).rejects.toThrow(/.+/);
});
it("stops after two additional search requests", async () => {
    const f = await fixture(
        "DeepSeek",
        "deepseek-flash",
        { deferredTools: ["lookup"] },
        [1, 2, 3].map((i) => ({
            status: "completed",
            output: [{ type: "tool_search_call", execution: "client", call_id: String(i), arguments: { query: "unknown" } }],
        })),
    );
    await expect(f.ask(["send_message", "lookup"])).rejects.toThrow(/.+/);
    expect(f.seen).toHaveLength(3);
});

it.each(["DeepSeek", "Google Gemini"])("requires explicit unique provider/model consent for %s", async (type) => {
    const modelId = type === "DeepSeek" ? "deepseek-flash" : "gemini-4-neon";
    const model = { providerName: "test", modelId };
    const row = { model, enabled: true };
    const settings = { deferredTools: ["lookup"], interactionUpdates: true, continuationInstruction: "test" };
    const policy = { enabled: false, models: [row], deepseek: settings, gemini: settings };
    const f = await fixture(type, modelId, settings, [], policy);
    const active = () => experimentalModel((f.inst.getChatModel(modelId) as any).config);
    expect(active()).toBe(false);
    policy.enabled = true;
    for (const rows of [
        [],
        [row, row],
        [{ ...row, enabled: false }],
        [{ ...row, model: { ...model, providerName: "other" } }],
        [{ ...row, model: { ...model, modelId: "other" } }],
    ]) {
        policy.models = rows;
        expect(active()).toBe(false);
    }
    policy.models = [row];
    expect(active()).toBe(true);
});

it("does not invent a complete usage total when a DeepSeek search round omits input", async () => {
    const f = await fixture("DeepSeek", "deepseek-flash", { deferredTools: ["lookup"] }, [
        {
            status: "completed",
            output: [{ type: "tool_search_call", execution: "client", call_id: "s", arguments: { query: "lookup" } }],
            usage: { output_tokens: 0 },
        },
        {
            status: "completed",
            output: [{ type: "function_call", name: "lookup", call_id: "t", arguments: "{}" }],
            usage: { input_tokens: 5, output_tokens: 3 },
        },
    ]);
    const reply = await f.ask(["send_message", "lookup"]);
    expect(reply.usage?.prompt_tokens).toBeUndefined();
    expect(reply.usage?.total_tokens).toBeUndefined();
    expect(reply.usage?.completion_tokens).toBe(3);
});

it("starts a fresh Gemini interaction after a paused delivery instead of reusing unsent text", async () => {
    const response = {
        status: "requires_action",
        id: "prior",
        steps: [{ type: "function_call", name: "send_message", id: "send", arguments: { message: "sent<sep/>unsent" } }],
    };
    const f = await fixture("Google Gemini", "gemini-4-neon", { interactionUpdates: true }, [response, response]);
    await withInteractionCycle(async () => {
        await f.ask(["send_message"]);
        recordInteractionResult("send_message", "paused");
        await f.ask(["send_message"]);
    });
    expect(f.seen[1].body.previous_interaction_id).toBeUndefined();
    expect(f.seen[1].body.input.map((item: any) => item.type)).toEqual(["user_input"]);
});

it("falls back to ordinary transport for Gemini plain-text correction histories containing an assistant turn", async () => {
    const ordinaryReply = {
        candidates: [
            {
                content: {
                    role: "model",
                    parts: [{ functionCall: { name: "send_message", args: {} } }],
                },
                finishReason: "STOP",
            },
        ],
    };
    const f = await fixture("Google Gemini", "gemini-4-neon", { interactionUpdates: true }, [ordinaryReply]);
    const reply = await f.inst.getChatModel("gemini-4-neon")!.chat({
        requestPurpose: "主对话",
        singleStep: true,
        stream: false,
        toolChoice: "required",
        messages: [
            { role: "system", content: "fixed" },
            { role: "user", content: "user" },
            { role: "assistant", content: "plain text instead of tool call" },
            { role: "system", content: "Please use a native tool call." },
        ],
        tools: [{ type: "function", function: { name: "send_message", description: "send", parameters: { type: "object", properties: {} } } }],
    });
    expect(reply.toolCalls?.[0]).toMatchObject({ toolName: "send_message" });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0].url).not.toBe("/interactions");
});
