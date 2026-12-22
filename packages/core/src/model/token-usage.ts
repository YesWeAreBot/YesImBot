export interface TokenUsage {
    in: number | null;
    out: number | null;
    cr: number | null;
    cw: number | null;
    total: number | null;
}
const number = (...values: unknown[]): number | null =>
    (values.find((value) => typeof value === "number" && Number.isFinite(value) && value >= 0) as number) ?? null;
export const emptyUsage = (): TokenUsage => ({ in: null, out: null, cr: null, cw: null, total: null });

/** Anthropic excludes cached input from input_tokens; OpenAI includes it in prompt_tokens. */
export function normalizeUsage(value: any): TokenUsage {
    if (!value || typeof value !== "object") return emptyUsage();
    let input = number(value.prompt_tokens, value.input_tokens, value.total_input_tokens, value.promptTokens, value.inputTokens);
    if (input === null) {
        const hit = number(value.prompt_cache_hit_tokens);
        const miss = number(value.prompt_cache_miss_tokens);
        if (hit !== null && miss !== null) input = number(hit + miss);
    }
    const out = number(value.completion_tokens, value.output_tokens, value.total_output_tokens, value.completionTokens, value.outputTokens);
    const cr = number(
        value.prompt_tokens_details?.cached_tokens,
        value.input_tokens_details?.cached_tokens,
        value.cache_read_input_tokens,
        value.prompt_cache_hit_tokens,
        value.cached_tokens,
    );
    const cw = number(
        value.cache_creation_input_tokens,
        value.cache_creation && number(value.cache_creation.ephemeral_5m_input_tokens, value.cache_creation.ephemeral_1h_input_tokens) !== null
            ? (number(value.cache_creation.ephemeral_5m_input_tokens) ?? 0) + (number(value.cache_creation.ephemeral_1h_input_tokens) ?? 0)
            : undefined,
        value.prompt_tokens_details?.cache_write_tokens,
        value.input_tokens_details?.cache_write_tokens,
    );
    if (
        value.prompt_tokens === undefined &&
        input !== null &&
        (value.cache_read_input_tokens !== undefined || value.cache_creation_input_tokens !== undefined || value.cache_creation !== undefined)
    )
        input += (cr ?? 0) + (cw ?? 0);
    return {
        in: input,
        out,
        cr,
        cw,
        total: number(value.total_tokens, value.totalTokens) ?? (input !== null && out !== null ? input + out : null),
    };
}

/** A missing measure in any round makes that measure unknown for the whole request. */
export function combineUsage(rounds: TokenUsage[]) {
    const total = (key: keyof TokenUsage): number | undefined => {
        if (!rounds.length) return;
        let sum = 0;
        for (const round of rounds) {
            const count = round[key];
            if (count === null) return;
            sum += count;
        }
        return sum;
    };
    return {
        prompt_tokens: total("in"),
        completion_tokens: total("out"),
        total_tokens: total("total"),
        prompt_tokens_details: { cached_tokens: total("cr"), cache_write_tokens: total("cw") },
    };
}
