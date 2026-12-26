import { expect, it } from "vitest";

import { ConversationReportRecorder, withConversationReport } from "../src/logger/conversation-report";
import { ChatModel } from "../src/model/chat-model";
import { ModelAbility } from "../src/model/config";
import { ChatModelSwitcher } from "../src/model/service";
import { AppError, ErrorDefinitions } from "../src/shared/errors";
import { loggingStub, stubCtx } from "./helpers/yesimbot";

function setup(chat: (options: any) => Promise<any>, maxRetries = 1, fallbackChat?: (options: any) => Promise<any>) {
    const logs: string[] = [];
    const visible: string[] = [];
    const logger: any = { extend: () => logger };
    for (const level of ["debug", "info", "warn", "error", "success"])
        logger[level] = (message: string) => {
            logs.push(message);
            if (level !== "debug") visible.push(message);
        };
    const model: any = {
        id: "test-model",
        config: { retryPolicy: { maxRetries }, timeoutPolicy: { firstTokenTimeout: 2, totalTimeout: 3 } },
        chat,
        isVisionModel: () => false,
    };
    const fallback = fallbackChat ? { ...model, id: "fallback-model", chat: fallbackChat } : undefined;
    const switcher = new ChatModelSwitcher(
        stubCtx({ logging: { getLogger: () => logger } }) as any,
        { name: "test", models: [{ providerName: "test", modelId: model.id }, ...(fallback ? [{ providerName: "test", modelId: fallback.id }] : [])] },
        (_providerName, modelId) => (modelId === fallback?.id ? fallback : model),
        loggingStub(logger),
    );
    return { switcher, logs, visible, model };
}
const success = { text: "ok", usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }, finishReason: "stop" };
function rateLimited(retryAfterMs: number) {
    return new AppError(ErrorDefinitions.LLM.RATE_LIMIT_EXCEEDED, {
        cause: Object.assign(new Error("upstream rejected"), { name: "XSAIError" }),
        context: { httpStatus: 429, retryAfterMs },
    });
}

it("respects Retry-After and records retry diagnostics", async () => {
    const times: number[] = [];
    const { switcher, logs, visible } = setup(async () => {
        times.push(Date.now());
        if (times.length === 1) throw rateLimited(620);
        return success;
    });
    expect(await switcher.chat({ messages: [] })).toBe(success);
    expect(times.length).toBe(2);
    expect(visible.some((line) => line.includes("HTTP: 429") && line.includes("LLM.RATE_LIMIT_EXCEEDED") && line.includes("耗时:"))).toBe(true);
    expect(visible.some((line) => line.includes("重试当前模型") && line.includes("620ms"))).toBe(true);
    expect(visible.some((line) => line.includes("请求成功") && line.includes("Tokens: 5"))).toBe(true);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(610);
    expect(logs.some((line) => line.includes("HTTP: 429") && line.includes("LLM.RATE_LIMIT_EXCEEDED") && line.includes("XSAIError"))).toBe(true);
    expect(logs.some((line) => line.includes("620ms") && line.includes("重试"))).toBe(true);
    expect(logs.some((line) => line.includes("首字超时: 2s") && line.includes("总超时: 3s"))).toBe(true);
    expect(logs.some((line) => line.includes("Tokens: 5") && line.includes("stop"))).toBe(true);
});

it("external cancellation interrupts Retry-After waiting without a further request", async () => {
    let calls = 0;
    const controller = new AbortController();
    const { switcher } = setup(async () => {
        calls++;
        setTimeout(() => controller.abort(new Error("cancelled")), 20);
        throw rateLimited(2000);
    });
    const start = Date.now();
    await expect(switcher.chat({ messages: [], abortSignal: controller.signal })).rejects.toThrow("cancelled");
    expect(Date.now() - start).toBeLessThan(400);
    expect(calls).toBe(1);
});

it("abandons the model rather than retrying before an excessive Retry-After", async () => {
    let calls = 0;
    const { switcher, logs, visible } = setup(async () => {
        calls++;
        throw rateLimited(300001);
    });
    const start = Date.now();
    await expect(switcher.chat({ messages: [] })).rejects.toBeInstanceOf(AppError);
    expect(calls).toBe(1);
    expect(Date.now() - start).toBeLessThan(200);
    expect(logs.some((line) => line.includes("Retry-After") && line.includes("放弃"))).toBe(true);
    expect(visible.some((line) => line.includes("Retry-After") && line.includes("放弃"))).toBe(true);
});

it("keeps the configured retry limit and reports exhaustion", async () => {
    let calls = 0;
    const { switcher, logs, visible } = setup(async () => {
        calls++;
        throw rateLimited(Number.NaN);
    });
    await expect(switcher.chat({ messages: [] })).rejects.toBeInstanceOf(AppError);
    expect(calls).toBe(2);
    expect(logs.some((line) => line.includes("等待: 500ms"))).toBe(true);
    expect(logs.some((line) => line.includes("重试次数已耗尽"))).toBe(true);
    expect(logs.some((line) => line.includes("故障转移"))).toBe(true);
    expect(visible.some((line) => line.includes("重试次数已耗尽"))).toBe(true);
    expect(visible.some((line) => line.includes("故障转移"))).toBe(true);
});

it("shows failover and recovery through the next candidate at ordinary log levels", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const { switcher, visible } = setup(
        async () => {
            primaryCalls++;
            throw rateLimited(0);
        },
        0,
        async () => {
            fallbackCalls++;
            return success;
        },
    );
    expect(await switcher.chat({ messages: [] })).toBe(success);
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    const transition = visible.findIndex((line) => line.includes("故障转移"));
    const recovery = visible.findIndex((line) => line.includes("请求成功"));
    expect(transition).toBeGreaterThanOrEqual(0);
    expect(recovery).toBeGreaterThan(transition);
});

it.each([400, 401, 403, 404, 413, 422])("does not replay deterministic HTTP %s requests before failover", async (httpStatus) => {
    let calls = 0;
    const { switcher, logs } = setup(
        async () => {
            calls++;
            throw new AppError(ErrorDefinitions.LLM.REQUEST_FAILED, {
                args: [httpStatus === 400 ? 'HTTP 400: {"code":"1301","message":"content filtered"}' : `HTTP ${httpStatus}`],
                context: { httpStatus },
            });
        },
        1,
        async () => success,
    );
    expect(await switcher.chat({ messages: [] })).toBe(success);
    expect(calls).toBe(1);
    expect(logs.some((line) => line.includes("确定性请求错误") && line.includes("不重复"))).toBe(true);
});

it("still retries a timed-out model within the configured bound", async () => {
    let calls = 0;
    const { switcher } = setup(async () => {
        if (++calls === 1) throw new AppError(ErrorDefinitions.LLM.TIMEOUT, { args: [1] });
        return success;
    });
    expect(await switcher.chat({ messages: [] })).toBe(success);
    expect(calls).toBe(2);
});

it("does not replay an actual HTTP 400 content-filtered transport response", async () => {
    const logger: any = { extend: () => logger, debug() {}, info() {}, warn() {}, error() {}, success() {} };
    const ctx = stubCtx({ logging: { getLogger: () => logger } });
    let requests = 0;
    const model = new ChatModel(
        ctx,
        () => ({ model: "filtered", baseURL: "https://test.invalid/v1/" }),
        {
            modelId: "filtered",
            abilities: [ModelAbility.Chat],
            parameters: { stream: false },
            retryPolicy: { maxRetries: 2 },
        },
        async () => {
            requests++;
            return Response.json({ error: { code: "1301", message: "content filtered" } }, { status: 400 });
        },
        loggingStub(logger),
    );
    const switcher = new ChatModelSwitcher(ctx, { name: "test", models: [{ providerName: "p", modelId: "filtered" }] }, () => model, loggingStub(logger));
    const error = await switcher.chat({ messages: [] }).catch((error) => error);
    expect(requests).toBe(1);
    expect(error.context.accumulatedErrors[0].error.context.httpStatus).toBe(400);
    expect(error.context.accumulatedErrors[0].error.message).toContain("1301");
});

it("cancels non-native fallback even when its client ignores cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("history cleared");
    let attempts = 0;
    const { switcher, model } = setup(async () => {
        attempts++;
        controller.abort(reason);
        return new Promise(() => {});
    });
    model.config.disableNativeToolCalling = true;
    await expect(switcher.chat({ messages: [], abortSignal: controller.signal, nativeToolCallingFallback: { messages: [] } })).rejects.toBe(reason);
    expect(attempts).toBe(1);
});

it("fails over on a stalled client and suppresses late stream callbacks", async () => {
    let late!: () => void;
    let started = 0;
    const { switcher, model } = setup(
        async (options) => {
            late = options.onStreamStart;
            return new Promise(() => {});
        },
        0,
        async () => success,
    );
    model.config = { ...model.config, timeoutPolicy: { totalTimeout: 0.025 } };
    expect(
        await switcher.chat({
            messages: [],
            onStreamStart: () => {
                started++;
            },
        }),
    ).toBe(success);
    late();
    expect(started).toBe(0);
});

it("rejects a successful result returned after cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("reset");
    const { switcher } = setup(async () => {
        controller.abort(reason);
        return success;
    });
    await expect(switcher.chat({ messages: [], abortSignal: controller.signal })).rejects.toBe(reason);
});

it("logs normalized input, output and cache counts including explicit zeroes", async () => {
    const { switcher, visible } = setup(async () => ({
        ...success,
        usage: { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
    }));
    await switcher.chat({ messages: [] });
    expect(visible.some((line) => line.includes("Tokens: 10 (输入: 10, 输出: 0, 缓存读: 5, 缓存写: 2)"))).toBe(true);
});

it("uses the same 503 retry decision in execution, logs and the conversation report", async () => {
    const entries: unknown[] = [];
    const recorder = new ConversationReportRecorder((_, entry) => entries.push(entry));
    const trace = recorder.start({ platform: "test", selfId: "bot", channelId: "group" }, "retry");
    let calls = 0;
    const { switcher, visible } = setup(async () => {
        if (++calls === 1) throw new AppError(ErrorDefinitions.LLM.PROVIDER_ERROR, { context: { httpStatus: 503, retryAfterMs: 625 } });
        return success;
    });
    expect(await withConversationReport(trace, () => switcher.chat({ messages: [] }))).toBe(success);
    expect(calls).toBe(2);
    expect(visible.some((line) => line.includes("625ms"))).toBe(true);
    expect(entries).toContainEqual(
        expect.objectContaining({
            kind: "model.retry_decision",
            data: expect.objectContaining({ httpStatus: 503, attempt: 1, willRetry: true, delayMs: 625 }),
        }),
    );
});
it("fails over rather than retrying a 503 before Retry-After", async () => {
    let calls = 0;
    const { switcher } = setup(
        async () => {
            calls++;
            throw new AppError(ErrorDefinitions.LLM.PROVIDER_ERROR, { context: { httpStatus: 503, retryAfterMs: 300001 } });
        },
        1,
        async () => success,
    );
    expect(await switcher.chat({ messages: [] })).toBe(success);
    expect(calls).toBe(1);
});
