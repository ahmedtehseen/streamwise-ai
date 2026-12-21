import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/**
 * Request tracing for the Portfolio Assistant (roadmap Week 3).
 *
 * One RequestTrace follows one question from admission through retrieval and
 * generation. Code deeper in the call (Gemini requests, embeddings) reaches the
 * active trace through `currentTrace()`, so no signatures change and code that
 * runs outside a traced request records nothing.
 *
 * Privacy: a trace never holds question text, answer text, passage text,
 * provider messages or visitor identifiers. It holds ids, timings, counts,
 * model names, token counts, document names (public Knowledge Base documents)
 * and error codes.
 */

export type TraceStage = {
  name: string;
  ms: number;
  ok: boolean;
  errorCode?: string;
};

export type GenerationAttempt = {
  model: string;
  httpStatus: number | null;
  ms: number;
};

export type TokenUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
};

export type TraceOutcome = {
  outcome: "answered" | "insufficient_evidence" | "error";
  httpStatus: number;
  errorCode?: string;
  responseId?: string;
};

export type TraceRecord = {
  trace_id: string;
  route: string;
  started_at: string;
  total_ms: number;
  outcome: TraceOutcome["outcome"];
  http_status: number;
  error_code: string | null;
  response_id: string | null;
  stages: TraceStage[];
  generation_attempts: GenerationAttempt[];
  served_model: string | null;
  fallback_used: boolean;
  embedding_calls: number;
  embedding_ms: number;
  input_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  estimated_cost_usd: number | null;
  degraded_search: boolean;
  matched_chunks: number;
  selected_chunks: number;
  selected_documents: string[];
};

const storage = new AsyncLocalStorage<RequestTrace>();

/** The trace of the request this code is running in, if any. */
export function currentTrace(): RequestTrace | undefined {
  return storage.getStore();
}

/** Runs a step without timing it, with the same shape as RequestTrace.stage. */
export function untimed<T>(fn: () => PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn().then(resolve, reject);
  });
}

export function runWithTrace<T>(trace: RequestTrace, fn: () => Promise<T>): Promise<T> {
  return storage.run(trace, fn);
}

/** A log-safe error code: the error's own `code` when it has one, otherwise its class name. */
export function traceErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[a-z0-9_]{1,64}$/i.test(error.code)) {
    return error.code;
  }
  if (error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name)) return error.name;
  return "unknown_error";
}

export class RequestTrace {
  readonly traceId: string;
  readonly route: string;
  private readonly startedAt = new Date();
  private readonly startedMs = performance.now();
  private readonly stages: TraceStage[] = [];
  private readonly attempts: GenerationAttempt[] = [];
  private readonly usage: TokenUsage[] = [];
  private embeddingCalls = 0;
  private embeddingMs = 0;
  private degradedSearch = false;
  private matchedChunks = 0;
  private selectedChunks = 0;
  private selectedDocuments: string[] = [];
  private result: TraceOutcome | null = null;
  private totalMs = 0;

  constructor(route: string, traceId: string = randomUUID()) {
    this.route = route;
    this.traceId = traceId;
  }

  /** Times one pipeline stage. The error, if any, is recorded by code and rethrown unchanged. */
  stage<T>(name: string, fn: () => PromiseLike<T>): Promise<T> {
    const start = performance.now();
    const settle = (errorCode?: string) => {
      this.stages.push({ name, ms: elapsed(start), ok: !errorCode, ...(errorCode ? { errorCode } : {}) });
    };
    return new Promise<T>((resolve, reject) => {
      let pending: PromiseLike<T>;
      try {
        pending = fn();
      } catch (error) {
        settle(traceErrorCode(error));
        reject(error);
        return;
      }
      pending.then(
        (value) => {
          settle();
          resolve(value);
        },
        (error: unknown) => {
          settle(traceErrorCode(error));
          reject(error);
        }
      );
    });
  }

  /** Records a stage timed by the caller, for steps that are not a single awaited call. */
  timedStage(name: string, ms: number, errorCode?: string) {
    this.stages.push({ name, ms: Math.round(ms), ok: !errorCode, ...(errorCode ? { errorCode } : {}) });
  }

  /** Marks the most recent stage with this name as failed, for failures returned rather than thrown. */
  failStage(name: string, errorCode: string) {
    const stage = [...this.stages].reverse().find((item) => item.name === name);
    if (stage) {
      stage.ok = false;
      stage.errorCode = errorCode;
    } else {
      this.stages.push({ name, ms: 0, ok: false, errorCode });
    }
  }

  generationAttempt(attempt: GenerationAttempt) {
    this.attempts.push(attempt);
  }

  /** The model of the most recent successful generation attempt. */
  servedModel(): string | null {
    return [...this.attempts].reverse().find((attempt) => attempt.httpStatus !== null && attempt.httpStatus < 400)?.model ?? null;
  }

  tokenUsage(usage: TokenUsage) {
    this.usage.push(usage);
  }

  embeddingCall(ms: number) {
    this.embeddingCalls += 1;
    this.embeddingMs += ms;
  }

  retrieval(details: { degradedSearch: boolean; matchedChunks: number; selectedChunks: number; selectedDocuments: string[] }) {
    this.degradedSearch = details.degradedSearch;
    this.matchedChunks = details.matchedChunks;
    this.selectedChunks = details.selectedChunks;
    this.selectedDocuments = [...new Set(details.selectedDocuments)];
  }

  finish(result: TraceOutcome) {
    if (this.result) return;
    this.result = result;
    this.totalMs = elapsed(this.startedMs);
  }

  record(prices: ModelPrices = modelPricesFromEnvironment()): TraceRecord {
    const result: TraceOutcome = this.result ?? { outcome: "error", httpStatus: 500, errorCode: "trace_not_finished" };
    const models = new Set(this.attempts.map((attempt) => attempt.model));
    return {
      trace_id: this.traceId,
      route: this.route,
      started_at: this.startedAt.toISOString(),
      total_ms: this.result ? this.totalMs : elapsed(this.startedMs),
      outcome: result.outcome,
      http_status: result.httpStatus,
      error_code: result.errorCode ?? null,
      response_id: result.responseId ?? null,
      stages: this.stages.map((stage) => ({ ...stage })),
      generation_attempts: this.attempts.map((attempt) => ({ ...attempt })),
      served_model: this.servedModel(),
      fallback_used: models.size > 1,
      embedding_calls: this.embeddingCalls,
      embedding_ms: this.embeddingMs,
      input_tokens: sum(this.usage, "inputTokens"),
      output_tokens: sum(this.usage, "outputTokens"),
      thought_tokens: sum(this.usage, "thoughtTokens"),
      estimated_cost_usd: estimateCost(this.usage, prices),
      degraded_search: this.degradedSearch,
      matched_chunks: this.matchedChunks,
      selected_chunks: this.selectedChunks,
      selected_documents: this.selectedDocuments
    };
  }
}

/** USD per million tokens, per generation model. */
export type ModelPrices = Record<string, { inputPerMillion: number; outputPerMillion: number }>;

/**
 * Reads STREAMWISE_MODEL_PRICES_USD, for example
 * {"gemini-3.5-flash-lite":{"inputPerMillion":0.1,"outputPerMillion":0.4}}.
 * Prices are not hard-coded because they change; with none configured the
 * trace keeps token counts and leaves the cost estimate empty.
 */
export function modelPricesFromEnvironment(value = process.env.STREAMWISE_MODEL_PRICES_USD): ModelPrices {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const prices: ModelPrices = {};
    for (const [model, price] of Object.entries(parsed as Record<string, unknown>)) {
      const candidate = price as { inputPerMillion?: unknown; outputPerMillion?: unknown } | null;
      if (
        candidate
        && typeof candidate.inputPerMillion === "number" && Number.isFinite(candidate.inputPerMillion) && candidate.inputPerMillion >= 0
        && typeof candidate.outputPerMillion === "number" && Number.isFinite(candidate.outputPerMillion) && candidate.outputPerMillion >= 0
      ) {
        prices[model] = { inputPerMillion: candidate.inputPerMillion, outputPerMillion: candidate.outputPerMillion };
      }
    }
    return prices;
  } catch {
    return {};
  }
}

/** Thinking tokens are billed as output. Returns null when any model used has no configured price. */
export function estimateCost(usage: TokenUsage[], prices: ModelPrices): number | null {
  if (usage.length === 0) return 0;
  let total = 0;
  for (const item of usage) {
    const price = prices[item.model];
    if (!price) return null;
    total += (item.inputTokens * price.inputPerMillion + (item.outputTokens + item.thoughtTokens) * price.outputPerMillion) / 1_000_000;
  }
  return Math.round(total * 1_000_000_000) / 1_000_000_000;
}

/** Reads Gemini's usageMetadata without trusting its shape. */
export function geminiTokenUsage(model: string, payload: unknown): TokenUsage | null {
  const metadata = (payload as { usageMetadata?: Record<string, unknown> } | null)?.usageMetadata;
  if (!metadata || typeof metadata !== "object") return null;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
  return {
    model,
    inputTokens: count(metadata.promptTokenCount),
    outputTokens: count(metadata.candidatesTokenCount),
    thoughtTokens: count(metadata.thoughtsTokenCount)
  };
}

export type TraceStore = (record: TraceRecord) => PromiseLike<{ error: unknown }>;

/**
 * Writes one structured log line (searchable in Vercel logs as "streamwise.trace")
 * and, when a store is given, saves the record. A failed save is logged by code
 * only and never changes the answer the visitor gets.
 */
export async function emitTrace(record: TraceRecord, store?: TraceStore) {
  console.info(JSON.stringify({ type: "streamwise.trace", ...record }));
  if (!store) return;
  try {
    const { error } = await store(record);
    if (error) console.error("Trace could not be stored:", traceErrorCode(error));
  } catch (error) {
    console.error("Trace could not be stored:", traceErrorCode(error));
  }
}

function elapsed(start: number) {
  return Math.round(performance.now() - start);
}

function sum(usage: TokenUsage[], key: "inputTokens" | "outputTokens" | "thoughtTokens") {
  return usage.reduce((total, item) => total + item[key], 0);
}
