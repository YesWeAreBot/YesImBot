export interface EvaluationRequestOptions {
    protocol?: "google-decisions" | "openai-decisions";
    baseURL: string;
    apiKey: string;
    model: string;
}

export type EvaluationQuestion =
    | { type: "noul"; instructions?: string; criteria?: { true?: string; false?: string } }
    | { type: "choice"; instructions?: string; criteria: Record<string, string> }
    | { type: "score"; instructions?: string; criteria: string[] };
export type EvaluationQuestions = Record<string, EvaluationQuestion>;

export interface NoulAnswer {
    type: "noul";
    noul: number;
}
export interface ChoiceAnswer {
    type: "choice";
    choice: string;
    probabilities: Record<string, number>;
    confidence: number;
}
export interface ScoreAnswer {
    type: "score";
    score: number;
    legend: Record<string, string>;
    probabilities: Record<string, number>;
    confidence: number;
}
export type EvaluationAnswer<Q extends EvaluationQuestion> = Q extends { type: "noul" }
    ? NoulAnswer
    : Q extends { type: "choice" }
      ? ChoiceAnswer
      : ScoreAnswer;
export interface EvaluationResult<Q extends EvaluationQuestions> {
    model: string;
    answers: { [K in keyof Q]: EvaluationAnswer<Q[K]> };
    usage?: { input_tokens: number; output_tokens: number };
}
export interface EvaluationPostOptions {
    headers: Record<string, string>;
    signal?: AbortSignal;
    timeout?: number;
    redirect: "error";
}
export interface SystemOneWireQuestion {
    type: "noul" | "choice" | "score";
    instructions?: string;
    criteria?: Record<string, string> | string[];
}
export type EvaluationPost = (
    url: string,
    body: { model: string; state: unknown; questions: Record<string, SystemOneWireQuestion> },
    options: EvaluationPostOptions,
) => Promise<unknown>;

const validProbability = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function validAnswer(question: EvaluationQuestion, answer: unknown): boolean {
    if (!record(answer) || answer.type !== question.type) return false;
    if (question.type === "noul") return validProbability(answer.noul);
    if (!validProbability(answer.confidence) || !record(answer.probabilities)) return false;
    const names = question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, i) => String(i));
    if (
        Object.keys(answer.probabilities).length !== names.length ||
        !names.every((name) => validProbability((answer.probabilities as Record<string, unknown>)[name]))
    )
        return false;
    if (question.type === "choice") return typeof answer.choice === "string" && names.includes(answer.choice);
    return (
        typeof answer.score === "number" &&
        Number.isFinite(answer.score) &&
        answer.score >= 0 &&
        answer.score <= names.length - 1 &&
        record(answer.legend) &&
        names.every((name) => (answer.legend as Record<string, unknown>)[name] === question.criteria[Number(name)])
    );
}

/** Send a System One request; callers select their answer validation policy. */
export async function requestSystemOne(
    options: EvaluationRequestOptions,
    request: { state: unknown; questions: Record<string, SystemOneWireQuestion> },
    transport: { signal?: AbortSignal; timeoutMs?: number; post?: EvaluationPost; fetch?: typeof globalThis.fetch } = {},
): Promise<unknown> {
    const openai = options.protocol === "openai-decisions";
    const google = options.protocol === "google-decisions";
    const url = `${options.baseURL.replace(/\/+$/, "")}/${google || openai ? "decisions" : "systemone"}`;
    const body = { model: options.model, state: request.state, questions: request.questions };
    const timeoutSignal = transport.timeoutMs && transport.timeoutMs > 0 ? AbortSignal.timeout(transport.timeoutMs) : undefined;
    const signal = timeoutSignal && transport.signal ? AbortSignal.any([transport.signal, timeoutSignal]) : (timeoutSignal ?? transport.signal);
    const init: EvaluationPostOptions = {
        headers: { ...(google ? { "x-goog-api-key": options.apiKey } : { Authorization: `Bearer ${options.apiKey}` }), "Content-Type": "application/json" },
        signal,
        timeout: transport.timeoutMs,
        redirect: "error",
    };
    const post: EvaluationPost =
        transport.post ??
        (async (endpoint, data, config) => {
            const response = await (transport.fetch ?? globalThis.fetch)(endpoint, {
                method: "POST",
                headers: config.headers,
                body: JSON.stringify(
                    openai
                        ? {
                              model: data.model,
                              input: JSON.stringify(data.state),
                              questions: Object.entries(data.questions).map(([name, q]) => {
                                  if (q.type !== "noul") throw new Error("OpenAI 接话判断仅支持二元问题");
                                  return { name, type: "predicate", instructions: [q.instructions, q.criteria ? JSON.stringify(q.criteria) : ""].join("\n") };
                              }),
                          }
                        : google
                          ? {
                                model: data.model.replace(/^models\//, ""),
                                input: typeof data.state === "string" ? data.state : JSON.stringify(data.state),
                                questions: Object.fromEntries(
                                    Object.entries(data.questions).map(([key, q]) => {
                                        const c = q.criteria;
                                        return [
                                            key,
                                            q.type === "noul" && c && !Array.isArray(c)
                                                ? { ...q, criteria: { true_description: c.true, false_description: c.false } }
                                                : q,
                                        ];
                                    }),
                                ),
                            }
                          : data,
                ),
                signal: config.signal,
                redirect: config.redirect,
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new Error(`System One request failed with status ${response.status}`);
            }
            return response.json();
        });
    const response = await post(url, body, init);
    if (openai && record(response) && Array.isArray(response.answers)) {
        const answers: Record<string, unknown> = Object.create(null);
        for (const answer of response.answers) {
            if (!record(answer) || typeof answer.name !== "string" || answer.type !== "predicate" || answer.name in answers)
                throw new Error("Invalid System One evaluation response");
            answers[answer.name] = { type: "noul", noul: answer.probability };
        }
        return { ...response, answers };
    }
    return response;
}

/** Execute the System One wire request, validating every requested answer. */
export async function evaluateQuestions<Q extends EvaluationQuestions>(
    options: EvaluationRequestOptions,
    request: { state: unknown; questions: Q },
    transport: { signal?: AbortSignal; timeoutMs?: number; post?: EvaluationPost; fetch?: typeof globalThis.fetch } = {},
): Promise<EvaluationResult<Q>> {
    const response = await requestSystemOne(options, request, transport);
    if (
        !record(response) ||
        !record(response.answers) ||
        (response.model !== undefined && typeof response.model !== "string") ||
        !Object.entries(request.questions).every(([name, question]) => validAnswer(question, (response.answers as Record<string, unknown>)[name]))
    ) {
        throw new Error("Invalid System One evaluation response");
    }
    return { ...response, model: typeof response.model === "string" ? response.model : options.model } as unknown as EvaluationResult<Q>;
}
