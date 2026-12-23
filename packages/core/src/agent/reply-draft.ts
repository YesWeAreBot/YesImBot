import { randomUUID } from "node:crypto";

import type { ToolSchema } from "../extension";
import type { BusyFollowUpConfig } from "./config";

export const DRAFT_TOOL = "use_reply_draft";
const LIMIT = 32768;
const fields = new Set(["draft_id", "part", "replacement", "append"]);
const separator = "<sep/>";

export const draftFunction = {
    name: DRAFT_TOOL,
    description:
        "本次复查可选。若复用草稿，仅单独调用一次并结束本轮，不传 inner_thoughts 或目标参数。按编号发送未发草稿；可选替换一段、在末尾追加文字，或两者同时使用。只发往当前会话。",
    parameters: {
        type: "object",
        additionalProperties: false,
        required: ["draft_id"],
        properties: {
            draft_id: { type: "string", description: "当前 reply_draft 的 id" },
            part: { type: "integer", minimum: 1, description: "从 1 开始的非空分段序号，与 replacement 同时提供" },
            replacement: { type: "string", description: "替换这一段的非空正文，不含分段符" },
            append: { type: "string", description: "原样拼接到末尾；如需另起一段，以 <sep/> 开始" },
        },
    },
};

export const draftSchema: ToolSchema = {
    name: DRAFT_TOOL,
    description: draftFunction.description,
    parametersJSONSchema: draftFunction.parameters,
    parameters: Object.fromEntries(
        Object.entries(draftFunction.parameters.properties).map(([key, value]) => [
            key,
            { ...value, required: draftFunction.parameters.required.includes(key) },
        ]),
    ),
};

/** An immutable request-local value, never a saved action plan or a global tool. */
export class ReplyDraft {
    private readonly id = randomUUID();
    private readonly segments: string[];
    private readonly positions: number[];

    static create(mode: BusyFollowUpConfig["draftMode"], message: string): ReplyDraft | undefined {
        if ((mode !== "full" && mode !== "reference") || message.length > LIMIT) return;
        const draft = new ReplyDraft(message, mode);
        return draft.positions.length ? draft : undefined;
    }

    private constructor(
        private readonly message: string,
        private readonly mode: "full" | "reference",
    ) {
        this.segments = message.split(separator);
        this.positions = this.segments.flatMap((text, i) => (text.trim() ? [i] : []));
    }

    /** JSON.parse must restore tags and literal entities without allowing a closing prompt tag. */
    serialize(): string {
        return JSON.stringify(this.view()).replace(/[<>&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    }

    view() {
        return { id: this.id, parts: this.positions.length, ...(this.mode === "full" ? { message: this.message } : {}) };
    }

    resolve(params: Record<string, unknown>) {
        if (params.draft_id !== this.id || Object.keys(params).some((key) => !fields.has(key))) return;
        const { part, replacement, append } = params;
        const segments = this.segments.slice();
        if (part !== undefined || replacement !== undefined) {
            if (typeof part !== "number" || !Number.isSafeInteger(part) || part < 1 || part > this.positions.length) return;
            if (typeof replacement !== "string" || !replacement.trim() || replacement.includes(separator)) return;
            segments[this.positions[part - 1]] = replacement;
        }
        if (append !== undefined && typeof append !== "string") return;
        const message = segments.join(separator) + (append ?? "");
        if (message.length > LIMIT) return;
        return { function: "send_message", params: { message } };
    }
}
