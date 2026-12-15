import crypto from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { stubYesImBot } from "../../core/tests/helpers/yesimbot";
import RR3 from "../src";

afterEach(() => {
    vi.restoreAllMocks();
});

describe("RR3 ToolContext.signal cancellation (#05)", () => {
    it("aborts in-flight fetch and skips downstream submit/asset creation when toolContext.signal aborts", async () => {
        const { publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
        const pubPemBase64 = Buffer.from(publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8").toString("base64");

        const createAsset = vi.fn(async () => "asset-1");
        const logger = Object.assign(() => logger, { info() {}, debug() {}, warn() {}, error() {} });
        const ctx: any = {
            on: () => () => {},
            logger,
            yesimbot: stubYesImBot({ asset: { create: createAsset }, tool: { register() {}, unregister() {} } }),
        };
        const rr3 = new RR3(ctx, {
            token: "tok",
            endpoint: "https://rr3.invalid",
            preset: "preset",
            usePreset: false,
            defaultArgs: { negative_prompt: "", steps: 20, cfg_scale: 6 },
        });

        const calls: string[] = [];
        let releasePub!: () => void;
        const pubStarted = new Promise<void>((resolve) => {
            vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
                const url = String(input);
                calls.push(url);
                if (url.includes("/v1/access/pub")) {
                    resolve();
                    await new Promise<void>((done) => {
                        releasePub = done;
                    });
                    return new Response(JSON.stringify({ pub: pubPemBase64 }), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    });
                }
                throw new Error(`Unexpected downstream call after abort: ${url}`);
            });
        });

        const controller = new AbortController();
        const pending = rr3.generateImage({
            prompt: "cat",
            orientation: "square",
            toolContext: { signal: controller.signal },
        } as any);

        await pubStarted;
        controller.abort(new Error("tool timeout"));
        releasePub();

        const res = await pending;
        expect(res.status).toBe("error");
        expect(calls).toHaveLength(1);
        expect(createAsset).not.toHaveBeenCalled();
    });
});
