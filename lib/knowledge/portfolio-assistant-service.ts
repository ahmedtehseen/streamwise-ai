import "server-only";

import { z } from "zod";
import { GenerationCancelledError, GenerationTimeoutError, GenerationUnavailableError } from "../generation";
import { admitPublicAction } from "../public-allowance";
import { currentTrace, emitTrace, RequestTrace, runWithTrace, type TraceStore, untimed } from "../observability/trace";
import { issueAnswerResponseIdentity } from "./answer-flags";
import { contextualChunkText } from "./chunks";
import {
  createKnowledgeClient,
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL,
  embedProjectQuestion,
  extractSearchKeywords,
  generateGroundedAnswer,
  KNOWLEDGE_DISTANCE_THRESHOLD,
  KnowledgeError,
  knowledgeConfiguration
} from "./server";

const matchedChunkSchema = z.object({
  chunk_id: z.string().min(1),
  document_name: z.string().min(1),
  text: z.string().min(1),
  heading_path: z.array(z.string()),
  start_line: z.number().int().positive(),
  end_line: z.number().int().positive(),
  cosine_distance: z.number(),
  fts_rank: z.number().optional().default(0),
  rrf_score: z.number().optional().default(0)
});

export type PortfolioSourceReference = {
  id: string;
  documentName: string;
  headingPath: string[];
  startLine: number;
  endLine: number;
  excerpt: string;
};

export type PortfolioAnswer = {
  outcome: "answered" | "insufficient_evidence";
  paragraphs: Array<{ text: string; sourceReferences: PortfolioSourceReference[] }>;
  degradedSearch?: boolean;
  responseId: string;
  respondedAt: string;
};

export type PortfolioAssistantFailure = {
  error: string;
  code?: string;
  retryable?: boolean;
  limitedBy?: "visitor_minute" | "global_minute" | "visitor_day" | "global_day";
  resetAt?: string;
};

export type PortfolioAssistantResult =
  | { ok: true; value: PortfolioAnswer }
  | { ok: false; error: PortfolioAssistantFailure; status: number; headers?: Record<string, string> };

let cachedReadyDocumentCount: { count: number; timestamp: number } | null = null;
const COUNT_CACHE_TTL_MS = 60_000;

export function invalidateReadyDocumentCountCache() {
  cachedReadyDocumentCount = null;
}

function failure(error: string, code: string, retryable: boolean, status: number): PortfolioAssistantResult {
  return { ok: false, error: { error, code, retryable }, status };
}

function flaggableAnswer(
  question: string,
  response: Omit<PortfolioAnswer, "responseId" | "respondedAt">
): PortfolioAssistantResult {
  return { ok: true, value: { ...response, ...issueAnswerResponseIdentity(question, response) } };
}

/**
 * Public entry point: runs one question inside a Request Trace, then writes the
 * trace (see lib/observability/trace.ts and docs/observability/tracing.md).
 */
export async function askPortfolioAssistant(input: {
  question: string;
  request: Request;
}): Promise<PortfolioAssistantResult> {
  const trace = new RequestTrace(traceRoute(input.request));
  const result = await runWithTrace(trace, () => askPortfolioAssistantInTrace(input));
  trace.finish(result.ok
    ? { outcome: result.value.outcome, httpStatus: 200, responseId: result.value.responseId }
    : { outcome: "error", httpStatus: result.status, errorCode: result.error.code ?? result.error.limitedBy ?? `http_${result.status}` });
  await emitTrace(trace.record(), traceStore());
  return result;
}

function traceRoute(request: Request) {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "unknown";
  }
}

/**
 * Saving traces to the assistant_traces table is opt-in with
 * STREAMWISE_TRACE_STORE=supabase, so deploying this before the migration
 * is applied only writes log lines.
 */
function traceStore(): TraceStore | undefined {
  if (process.env.STREAMWISE_TRACE_STORE !== "supabase") return undefined;
  let configuration: ReturnType<typeof knowledgeConfiguration>;
  try {
    configuration = knowledgeConfiguration();
  } catch {
    return undefined;
  }
  const client = createKnowledgeClient(configuration.supabaseUrl, configuration.serviceRoleKey);
  return (record) => client.from("assistant_traces").insert(record);
}

async function askPortfolioAssistantInTrace(input: {
  question: string;
  request: Request;
}): Promise<PortfolioAssistantResult> {
  const trace = currentTrace();
  let configuration: ReturnType<typeof knowledgeConfiguration>;
  try {
    configuration = knowledgeConfiguration();
  } catch (error) {
    return {
      ok: false,
      error: { error: error instanceof Error ? error.message : "Knowledge mode is not configured." },
      status: 500
    };
  }

  const client = createKnowledgeClient(configuration.supabaseUrl, configuration.serviceRoleKey);
  let count: number | null = null;
  let countError: unknown = null;
  const now = Date.now();

  if (process.env.NODE_ENV !== "test" && cachedReadyDocumentCount && now - cachedReadyDocumentCount.timestamp < COUNT_CACHE_TTL_MS) {
    count = cachedReadyDocumentCount.count;
  } else {
    const countDocuments = () => client
      .from("project_documents")
      .select("*", { count: "exact", head: true })
      .eq("status", "ready");
    const countResponse = trace ? await trace.stage("knowledge_check", countDocuments) : await untimed(countDocuments);
    count = countResponse.count;
    countError = countResponse.error;
    if (!countError && typeof count === "number" && count > 0) {
      cachedReadyDocumentCount = { count, timestamp: now };
    } else {
      cachedReadyDocumentCount = null;
    }
  }

  if (countError) {
    trace?.failStage("knowledge_check", "database_unavailable");
    return failure("The Knowledge Base could not be checked.", "database_unavailable", true, 503);
  }
  if (!count) {
    return {
      ok: false,
      error: { error: "Index at least one Project Document before asking a question." },
      status: 409
    };
  }

  const allowanceResponse = trace
    ? await trace.stage("allowance", () => admitPublicAction(input.request))
    : await untimed(() => admitPublicAction(input.request));
  if (allowanceResponse) {
    const error = await allowanceResponse.json() as PortfolioAssistantFailure;
    const retryAfter = allowanceResponse.headers.get("Retry-After");
    return {
      ok: false,
      error,
      status: allowanceResponse.status,
      ...(retryAfter ? { headers: { "Retry-After": retryAfter } } : {})
    };
  }

  return answerPortfolioQuestion(input.question, configuration, client);
}

type KnowledgeConfiguration = ReturnType<typeof knowledgeConfiguration>;
type KnowledgeClient = ReturnType<typeof createKnowledgeClient>;
export type MatchedChunk = z.infer<typeof matchedChunkSchema>;

/** What retrieval saw for one question; filled in when a caller passes it (used by evals). */
export type PortfolioPipelineTrace = {
  matchedChunks?: MatchedChunk[];
  selectedChunks?: MatchedChunk[];
  degradedSearch?: boolean;
};

/**
 * Retrieval plus Grounded Answer generation, without the Knowledge Base count
 * check or public allowance. askPortfolioAssistant is the public entry point;
 * the offline eval harness calls this directly so it measures the same path.
 */
export async function answerPortfolioQuestion(
  rawQuestion: string,
  configuration: KnowledgeConfiguration,
  client: KnowledgeClient,
  trace?: PortfolioPipelineTrace
): Promise<PortfolioAssistantResult> {
  const requestTrace = currentTrace();
  const timed = <T,>(name: string, fn: () => PromiseLike<T>): Promise<T> => (requestTrace ? requestTrace.stage(name, fn) : untimed(fn));
  try {
    const question = rawQuestion.trim();
    const searchKeywords = extractSearchKeywords(question);
    let degradedSearch = false;
    let queryEmbedding: number[] | null = null;
    try {
      queryEmbedding = await timed("embed", () => embedProjectQuestion(question, configuration.geminiApiKey));
    } catch (error) {
      if (!(error instanceof KnowledgeError) || !error.retryable) throw error;
      degradedSearch = true;
    }

    const retrievalStart = performance.now();
    let rpcResult;
    if (degradedSearch) {
      rpcResult = await client.rpc("match_ready_document_chunks_full_text", {
        p_query_text: searchKeywords,
        p_match_count: 5
      });
    } else {
      rpcResult = await client.rpc("match_ready_document_chunks_hybrid", {
        p_query_embedding: queryEmbedding!,
        p_query_text: searchKeywords,
        p_match_count: 5,
        p_embedding_model: EMBEDDING_MODEL,
        p_embedding_dimension: EMBEDDING_DIMENSION
      });
    }

    if (!degradedSearch && rpcResult.error && (rpcResult.error.message?.includes("function") || rpcResult.error.code === "PGRST202")) {
      rpcResult = await client.rpc("match_ready_document_chunks", {
        p_query_embedding: queryEmbedding,
        p_match_count: 5,
        p_embedding_model: EMBEDDING_MODEL,
        p_embedding_dimension: EMBEDDING_DIMENSION
      });
    }

    const { data, error: matchError } = rpcResult;
    requestTrace?.timedStage("retrieve", performance.now() - retrievalStart, matchError ? "retrieval_unavailable" : undefined);
    if (matchError) return failure("The Knowledge Base could not be searched.", "retrieval_unavailable", true, 503);
    const matchedChunks = z.array(matchedChunkSchema).parse(data);
    if (trace) {
      trace.matchedChunks = matchedChunks;
      trace.selectedChunks = [];
      trace.degradedSearch = degradedSearch;
    }
    const relevantChunks = matchedChunks.filter(
      (chunk) => (!degradedSearch && chunk.cosine_distance <= KNOWLEDGE_DISTANCE_THRESHOLD) || (chunk.fts_rank && chunk.fts_rank > 0)
    );
    requestTrace?.retrieval({
      degradedSearch,
      matchedChunks: matchedChunks.length,
      selectedChunks: Math.min(relevantChunks.length, 5),
      selectedDocuments: relevantChunks.slice(0, 5).map((chunk) => chunk.document_name)
    });
    if (relevantChunks.length === 0) {
      return flaggableAnswer(question, {
        outcome: "insufficient_evidence",
        paragraphs: [],
        ...(degradedSearch ? { degradedSearch: true } : {})
      });
    }

    const selectedChunks = relevantChunks.slice(0, 5);
    if (trace) trace.selectedChunks = selectedChunks;
    const evidence = selectedChunks.map((chunk, index) => ({
      id: `source-${index + 1}`,
      text: contextualChunkText(chunk.heading_path, chunk.text)
    }));
    const answer = await timed("generate", () => generateGroundedAnswer(question, evidence, configuration.geminiApiKey));
    if (answer.outcome === "insufficient_evidence") {
      return flaggableAnswer(question, {
        outcome: "insufficient_evidence",
        paragraphs: [],
        ...(degradedSearch ? { degradedSearch: true } : {})
      });
    }

    const sources = new Map(selectedChunks.map((chunk, index) => [`source-${index + 1}`, chunk]));
    const paragraphs = answer.paragraphs.map((paragraph) => {
      if (paragraph.chunkIds.length === 0) {
        throw new KnowledgeError(
          "Gemini returned a Grounded Answer without a Source Reference for every paragraph.",
          "invalid_model_output",
          false,
          502
        );
      }
      return {
        text: paragraph.text,
        sourceReferences: [...new Set(paragraph.chunkIds)].map((id) => {
          const chunk = sources.get(id);
          if (!chunk) {
            throw new KnowledgeError("Gemini cited a passage that was not retrieved.", "invalid_model_output", false, 502);
          }
          return {
            id,
            documentName: chunk.document_name,
            headingPath: chunk.heading_path,
            startLine: chunk.start_line,
            endLine: chunk.end_line,
            excerpt: chunk.text
          };
        })
      };
    });
    return flaggableAnswer(question, {
      outcome: "answered",
      paragraphs,
      ...(degradedSearch ? { degradedSearch: true } : {})
    });
  } catch (error) {
    if (error instanceof GenerationUnavailableError) {
      return failure(error.message, "generation_unavailable", true, 503);
    }
    if (error instanceof GenerationTimeoutError) {
      return failure(error.message, "generation_timeout", true, 504);
    }
    if (error instanceof GenerationCancelledError) {
      return failure(error.message, "generation_cancelled", false, 499);
    }
    if (error instanceof KnowledgeError) {
      return failure(error.message, error.code, error.retryable, error.status);
    }
    // Unknown errors can carry provider or database detail; never echo them to the client.
    console.error("Grounded Answer failed:", error instanceof Error ? error.name : typeof error);
    return {
      ok: false,
      error: { error: "A Grounded Answer could not be generated." },
      status: 502
    };
  }
}
