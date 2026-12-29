/**
 * Week 4 fault drills for the Portfolio Assistant question path.
 *
 * Each drill injects one failure at the provider or database boundary and checks
 * three things: what the visitor gets back, that no provider or database detail
 * leaks, and what the Request Trace records for the investigation afterwards.
 * docs/reliability/fault-matrix.md lists every drill with its expected behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

const database = vi.hoisted(() => ({
  readyDocumentCount: 1,
  storedChunks: [] as Array<Record<string, unknown>>,
  rpcCalls: [] as string[],
  countError: null as { message: string } | null,
  retrievalError: null as { message: string } | null
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    from: () => ({
      select: () => ({
        eq: async () => ({ count: database.readyDocumentCount, error: database.countError })
      })
    }),
    rpc: async (name: string) => {
      database.rpcCalls.push(name);
      return { data: database.retrievalError ? null : database.storedChunks, error: database.retrievalError };
    }
  }))
}));

vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/public-allowance", () => ({
  admitPublicAction: vi.fn(async () => null)
}));

const PRIMARY = "gemini-3.5-flash-lite";
const SECONDARY = "gemini-3.1-flash-lite";
const PROVIDER_SECRET = "provider account 42 secret detail";
const DATABASE_SECRET = "relation document_chunks secret detail";

type Trace = Record<string, unknown> & {
  stages: Array<{ name: string; ok: boolean; errorCode?: string }>;
  generation_attempts: Array<{ model: string; httpStatus: number | null }>;
};

type Handler = (url: string, init?: RequestInit) => Promise<Response>;

const embedding = () => Response.json({ embedding: { values: [1, ...Array.from({ length: 767 }, () => 0)] } });
const answered = () => Response.json({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ outcome: "answered", paragraphs: [{ text: "Atlas deploys on Fridays.", chunkIds: ["source-1"] }] }) }] } }]
});
const serverError = (status = 503) => Response.json({ error: { message: PROVIDER_SECRET } }, { status });
const quota = (kind: "PerMinute" | "PerDay") => Response.json(
  { error: { status: "RESOURCE_EXHAUSTED", message: PROVIDER_SECRET, details: [{ quotaId: `GenerateRequests${kind}` }] } },
  { status: 429 }
);

/** Routes embedding calls and answer calls to their own scripted responses, in order. */
function provider(script: { embed?: Handler[]; generate?: Handler[] }) {
  const embed = [...(script.embed ?? [])];
  const generate = [...(script.generate ?? [])];
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const next = url.includes(":embedContent") ? embed.shift() ?? (async () => embedding()) : generate.shift();
    if (!next) throw new Error(`Unscripted provider call: ${url}`);
    return next(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, generationCalls: () => calls.filter((url) => !url.includes(":embedContent")) };
}

async function ask(question = "When does Atlas deploy?") {
  const { POST } = await import("./route");
  return POST(new Request("http://localhost/api/knowledge/questions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question })
  }));
}

function lastTrace(info: MockInstance<typeof console.info>): Trace {
  const lines = info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"type":"streamwise.trace"'));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as Trace;
}

function stage(trace: Trace, name: string) {
  return trace.stages.find((item) => item.name === name);
}

describe("Portfolio Assistant fault drills", () => {
  let info: MockInstance<typeof console.info>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    vi.resetModules();
    database.readyDocumentCount = 1;
    database.rpcCalls = [];
    database.countError = null;
    database.retrievalError = null;
    database.storedChunks = [{
      chunk_id: "chunk-1",
      document_name: "atlas.md",
      text: "Atlas deployments happen on Fridays.",
      heading_path: ["Atlas"],
      start_line: 3,
      end_line: 3,
      cosine_distance: 0.04,
      fts_rank: 0.5
    }];
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test-key";
    process.env.GEMINI_API_KEY = "gemini-test-key";
    info = vi.spyOn(console, "info").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  it("F1 answer timeout: returns a retryable timeout and records where the time went", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), 20);
      return controller.signal;
    });
    provider({
      generate: [(_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init?.signal?.reason), { once: true });
      })]
    });

    const response = await ask();

    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toEqual({ error: "Generation took too long. Please try again.", code: "generation_timeout", retryable: true });
    const trace = lastTrace(info);
    expect(trace).toMatchObject({ outcome: "error", error_code: "generation_timeout", served_model: null });
    expect(stage(trace, "generate")).toMatchObject({ ok: false, errorCode: "GenerationTimeoutError" });
  });

  it("F2 short-window rate limit: retries the primary model once and answers", async () => {
    const calls = provider({ generate: [async () => quota("PerMinute"), async () => answered()] });

    const response = await ask();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ outcome: "answered" });
    expect(calls.generationCalls().every((url) => url.includes(PRIMARY))).toBe(true);
    expect(lastTrace(info).generation_attempts.map(({ model, httpStatus }) => [model, httpStatus])).toEqual([[PRIMARY, 429], [PRIMARY, 200]]);
  });

  it("F3 daily quota on the primary model: the secondary model answers", async () => {
    provider({ generate: [async () => quota("PerDay"), async () => answered()] });

    const response = await ask();

    expect(response.status).toBe(200);
    expect(lastTrace(info)).toMatchObject({ outcome: "answered", served_model: SECONDARY, fallback_used: true });
  });

  it("F4 one provider server error: retries the primary model and answers", async () => {
    provider({ generate: [async () => serverError(503), async () => answered()] });

    const response = await ask();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ outcome: "answered" });
    const trace = lastTrace(info);
    expect(trace.generation_attempts.map(({ model, httpStatus }) => [model, httpStatus])).toEqual([[PRIMARY, 503], [PRIMARY, 200]]);
    expect(trace).toMatchObject({ served_model: PRIMARY, fallback_used: false });
  });

  it("F5 persistent provider server errors: stops after primary twice and secondary once, without leaking detail", async () => {
    const calls = provider({ generate: [async () => serverError(503), async () => serverError(502), async () => serverError(500)] });

    const response = await ask();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: "Gemini is temporarily unavailable.", code: "gemini_unavailable", retryable: true });
    expect(calls.generationCalls()).toHaveLength(3);
    expect(JSON.stringify(body)).not.toContain("secret");
    const trace = lastTrace(info);
    expect(trace.generation_attempts.map(({ model, httpStatus }) => [model, httpStatus])).toEqual([[PRIMARY, 503], [PRIMARY, 502], [SECONDARY, 500]]);
    expect(trace).toMatchObject({ outcome: "error", error_code: "gemini_unavailable", served_model: null, fallback_used: true });
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret");
  });

  it("F6 provider network failure: returns a generic error and logs only the error class", async () => {
    provider({ generate: [async () => { throw new TypeError(`fetch failed: ${PROVIDER_SECRET}`); }] });

    const response = await ask();
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({ error: "A Grounded Answer could not be generated." });
    expect(error).toHaveBeenCalledWith("Grounded Answer failed:", "TypeError");
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret");
    expect(stage(lastTrace(info), "generate")).toMatchObject({ ok: false, errorCode: "TypeError" });
  });

  it("F7 embedding service down: answers from keyword search and says the search was degraded", async () => {
    provider({ embed: [async () => serverError(503), async () => serverError(503)], generate: [async () => answered()] });

    const response = await ask();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ outcome: "answered", degradedSearch: true });
    expect(database.rpcCalls).toEqual(["match_ready_document_chunks_full_text"]);
    const trace = lastTrace(info);
    expect(trace).toMatchObject({ degraded_search: true, embedding_calls: 2 });
    expect(stage(trace, "embed")).toMatchObject({ ok: false, errorCode: "gemini_unavailable" });
  });

  it("F8 retrieval database failure: returns a retryable error and never calls the answer model", async () => {
    database.retrievalError = { message: DATABASE_SECRET };
    const calls = provider({});

    const response = await ask();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: "The Knowledge Base could not be searched.", code: "retrieval_unavailable", retryable: true });
    expect(calls.generationCalls()).toHaveLength(0);
    expect(JSON.stringify(body)).not.toContain("secret");
    expect(stage(lastTrace(info), "retrieve")).toMatchObject({ ok: false, errorCode: "retrieval_unavailable" });
  });

  it("F9 Knowledge Base check failure: returns a retryable error before any provider call", async () => {
    database.countError = { message: DATABASE_SECRET };
    const calls = provider({});

    const response = await ask();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "The Knowledge Base could not be checked.", code: "database_unavailable", retryable: true });
    expect(calls.calls).toHaveLength(0);
    expect(stage(lastTrace(info), "knowledge_check")).toMatchObject({ ok: false, errorCode: "database_unavailable" });
  });

  it("F10 malformed model output: fails closed without a retry", async () => {
    const calls = provider({ generate: [async () => Response.json({ candidates: [{ content: { parts: [{ text: "not-json" }] } }] })] });

    const response = await ask();

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: "Gemini returned an invalid Grounded Answer.", code: "invalid_model_output", retryable: false });
    expect(calls.generationCalls()).toHaveLength(1);
    expect(stage(lastTrace(info), "generate")).toMatchObject({ ok: false, errorCode: "invalid_model_output" });
  });

  it("F11 authentication failure: does not retry or fall back", async () => {
    const calls = provider({ generate: [async () => Response.json({ error: { status: "UNAUTHENTICATED", message: PROVIDER_SECRET } }, { status: 401 })] });

    const response = await ask();

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ code: "gemini_authentication_failed", retryable: false });
    expect(calls.generationCalls()).toHaveLength(1);
  });
});
