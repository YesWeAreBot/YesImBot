import type { Schema } from "koishi";

import type { ToolCallResult } from "./types";

export function toolEventSummary(name: string, result: ToolCallResult): string {
    const operation = name.replace(/\p{Cc}/gu, "").slice(0, 128);
    const state = result.metadata?.execution?.timedOut ? "执行超时" : result.status === "success" ? "已返回成功回执" : "已返回失败回执";
    if (name === "send_message" && result.status === "success" && result.metadata?.intentionalSilence === true)
        return `工具 ${operation} 已结束发送动作，本次保持沉默。`;
    const delivery = result.metadata?.delivery;
    if (name !== "send_message" || !delivery) return `工具 ${operation} ${state}。`;
    const count = Array.isArray(delivery.messageIds) ? new Set(delivery.messageIds.filter((id: unknown) => typeof id === "string" && id.trim())).size : 0;
    const segments =
        Number.isSafeInteger(delivery.sentMessages) &&
        delivery.sentMessages >= 0 &&
        Number.isSafeInteger(delivery.totalMessages) &&
        delivery.totalMessages >= delivery.sentMessages
            ? `，已完整发送 ${delivery.sentMessages}/${delivery.totalMessages} 段`
            : "";
    const unknown = delivery.deliveryUnknown === true || delivery.inFlight === true ? "；仍有消息送达结果未知" : "";
    if (result.status === "success" && delivery.paused === true && !unknown)
        return `工具 ${operation} 已暂停；已确认 ${count} 条消息${segments}，其余未提交。请勿重发已送达内容。`;
    return `工具 ${operation} ${state}；已确认 ${count} 条消息${segments}${unknown}。${result.status !== "success" || unknown ? "请勿自动重发。" : ""}`;
}

/** Keep JSON containers and quoted values intact before Koishi's tool-schema validation. */
export function parseCommandParams(source: string): Record<string, string> {
    const result: Record<string, string> = Object.create(null);
    let position = 0;
    while (position < source.length) {
        while (/\s/.test(source[position] || "") && position < source.length) position++;
        if (position === source.length) break;
        const match = /^(\w+)=/.exec(source.slice(position));
        if (!match) throw new Error("参数应使用 key=value 格式");
        position += match[0].length;
        const start = position;
        const stack: string[] = [];
        let quote = "";
        for (; position < source.length; position++) {
            const char = source[position];
            if (quote) {
                if (char === "\\") position++;
                else if (char === quote) quote = "";
            } else if (char === '"' || char === "'") quote = char;
            else if (char === "{" || char === "[") stack.push(char === "{" ? "}" : "]");
            else if (char === "}" || char === "]") {
                if (stack.pop() !== char) throw new Error("JSON 括号不匹配");
            } else if (/\s/.test(char) && !stack.length) break;
        }
        if (quote || stack.length) throw new Error("参数中的引号或 JSON 括号未闭合");
        let value = source.slice(start, position);
        if (!value) throw new Error(`参数 ${match[1]} 缺少值`);
        if (value.startsWith('"') && value.endsWith('"')) value = JSON.parse(value);
        else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replace(/\\(['\\])/g, "$1");
        result[match[1]] = value;
    }
    return result;
}

function parameterSchemas(schema: Schema, name: string): Schema[] {
    if (schema.type === "object") return schema.dict?.[name] ? [schema.dict[name]] : [];
    if (schema.type === "union" || schema.type === "intersect") return (schema.list || []).flatMap((branch) => parameterSchemas(branch, name));
    if (schema.type === "transform" && schema.inner) return parameterSchemas(schema.inner, name);
    return [];
}

function jsonSchemaPropertyCandidates(schema: Record<string, unknown> | undefined, name: string): Array<Record<string, unknown>> {
    if (!schema || typeof schema !== "object") return [];
    const results: Array<Record<string, unknown>> = [];
    const props = schema.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
        const prop = (props as Record<string, unknown>)[name];
        if (prop && typeof prop === "object" && !Array.isArray(prop)) {
            results.push(prop as Record<string, unknown>);
        }
    }
    for (const key of ["anyOf", "oneOf", "allOf"] as const) {
        const branches = schema[key];
        if (Array.isArray(branches)) {
            for (const branch of branches) {
                if (branch && typeof branch === "object" && !Array.isArray(branch)) {
                    results.push(...jsonSchemaPropertyCandidates(branch as Record<string, unknown>, name));
                }
            }
        }
    }
    return results;
}

function matchesJsonSchemaValue(schema: Record<string, unknown>, value: unknown): boolean {
    if ("const" in schema) return Object.is(schema.const, value);
    if (Array.isArray(schema.enum)) return schema.enum.some((item) => Object.is(item, value));
    if (Array.isArray(schema.anyOf)) {
        return schema.anyOf.some((branch) => branch && typeof branch === "object" && matchesJsonSchemaValue(branch as Record<string, unknown>, value));
    }
    if (Array.isArray(schema.oneOf)) {
        return schema.oneOf.some((branch) => branch && typeof branch === "object" && matchesJsonSchemaValue(branch as Record<string, unknown>, value));
    }
    if (Array.isArray(schema.allOf)) {
        return schema.allOf.every((branch) => branch && typeof branch === "object" && matchesJsonSchemaValue(branch as Record<string, unknown>, value));
    }
    const declaredType = schema.type;
    const types = Array.isArray(declaredType) ? declaredType : typeof declaredType === "string" ? [declaredType] : [];
    if (!types.length) return true;
    return types.some((t) => {
        switch (t) {
            case "string":
                return typeof value === "string";
            case "number":
                return typeof value === "number" && Number.isFinite(value);
            case "integer":
                return typeof value === "number" && Number.isInteger(value);
            case "boolean":
                return typeof value === "boolean";
            case "null":
                return value === null;
            case "array":
                return Array.isArray(value);
            case "object":
                return typeof value === "object" && value !== null && !Array.isArray(value);
            default:
                return false;
        }
    });
}

/** Prefer valid strings (notably long IDs); parse JSON only when the declared input rejects a string. */
export function convertCommandParams(
    schema: Schema | undefined,
    params: Record<string, string>,
    jsonSchema?: Record<string, unknown>,
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(params).map(([name, value]) => {
            const candidates = schema ? parameterSchemas(schema, name) : [];
            const jsonCandidates = candidates.length ? [] : jsonSchemaPropertyCandidates(jsonSchema, name);
            const accepts = (input: unknown) => {
                if (candidates.length) {
                    return candidates.some((candidate) => {
                        try {
                            candidate(input);
                            return true;
                        } catch {
                            return false;
                        }
                    });
                }
                if (jsonCandidates.length) {
                    return jsonCandidates.some((candidate) => matchesJsonSchemaValue(candidate, input));
                }
                return false;
            };
            if (accepts(value)) return [name, value];
            try {
                const parsed: unknown = JSON.parse(value);
                if (accepts(parsed)) return [name, parsed];
            } catch {
                /* Full tool-schema validation reports invalid input below. */
            }
            return [name, value];
        }),
    );
}
