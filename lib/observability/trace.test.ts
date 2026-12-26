import { describe, expect, it, vi } from "vitest";

import { requestGeneration } from "../generation";
import {
  currentTrace,
  emitTrace,
  estimateCost,
  geminiTokenUsage,
  modelPricesFromEnvironment,
  RequestTrace,
  runWithTrace,
  traceErrorCode
} from "./trace";

describe("Request Trace", () => {
  it("times stages and records a failed stage by error code, rethrowing the original error", async () => {
    const trace = new RequestTrace("/api/test", "trace-1");
    await trace.stage("embed", async () => "ok");
    const failure = Object.assign(new Error("secret provider text"), { code: "gemini_unavailable" });
    await expect(trace.stage("generate", async () => { throw failure; })).rejects.toBe(failure);
    trace.finish({ outcome: "error", httpStatus: 503, errorCode: "gemini_unavailable" });

    const record = trace.record({});
    expect(record.stages).toEqual([
      { name: "embed", ms: expect.any(Number), ok: true },
      { name: "generate", ms: expect.any(Number), ok: false, errorCode: "gemini_unavailable" }
    ]);
    expect(record).toMatchObject({ trace_id: "trace-1", route: "/api/test", outcome: "error", http_status: 503, error_code: "gemini_unavailable" });
    expect(JSON.stringify(record)).not.toContain("secret provider text");
  });

  it("is reachable from nested calls only inside runWithTrace", async () => {
    const trace = new RequestTrace("/api/test");
    expect(currentTrace()).toBeUndefined();
    await runWithTrace(trace, async () => {
      await Promise.resolve();
      expect(currentTrace()).toBe(trace);
    });
    expect(currentTrace()).toBeUndefined();
  });

  it("records each Gemini attempt, including the fallback model after a daily quota", async () => {
    const dailyQuota = Response.json(
      { error: { status: "RESOURCE_EXHAUSTED", details: [{ quotaId: "GenerateRequestsPerDay" }] } },
      { status: 429 }
    );
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(dailyQuota)
      .mockResolvedValueOnce(Response.json({ ok: true })));
    const trace = new RequestTrace("/api/test");
    try {
      await runWithTrace(trace, () => requestGeneration("generateContent", "key", {}));
    } finally {
      vi.unstubAllGlobals();
    }
    trace.finish({ outcome: "answered", httpStatus: 200 });
    const record = trace.record({});
    expect(record.generation_attempts.map(({ model, httpStatus }) => [model, httpStatus])).toEqual([
      ["gemini-3.5-flash-lite", 429],
      ["gemini-3.1-flash-lite", 200]
    ]);
    expect(record.served_model).toBe("gemini-3.1-flash-lite");
    expect(record.fallback_used).toBe(true);
  });

  it("keeps unique selected document names and sums token usage", () => {
    const trace = new RequestTrace("/api/test");
    trace.retrieval({ degradedSearch: true, matchedChunks: 5, selectedChunks: 3, selectedDocuments: ["a.md", "b.txt", "a.md"] });
    trace.tokenUsage({ model: "m", inputTokens: 100, outputTokens: 20, thoughtTokens: 1 });
    trace.tokenUsage({ model: "m", inputTokens: 50, outputTokens: 10, thoughtTokens: 0 });
    trace.finish({ outcome: "answered", httpStatus: 200 });
    expect(trace.record({ m: { inputPerMillion: 1, outputPerMillion: 2 } })).toMatchObject({
      degraded_search: true,
      matched_chunks: 5,
      selected_chunks: 3,
      selected_documents: ["a.md", "b.txt"],
      input_tokens: 150,
      output_tokens: 30,
      thought_tokens: 1,
      estimated_cost_usd: 0.000212
    });
  });
});

describe("cost and usage helpers", () => {
  it("leaves the cost empty when a model has no configured price", () => {
    expect(estimateCost([{ model: "unpriced", inputTokens: 10, outputTokens: 1, thoughtTokens: 0 }], {})).toBeNull();
    expect(estimateCost([], {})).toBe(0);
  });

  it("reads only well-formed prices from the environment", () => {
    expect(modelPricesFromEnvironment(undefined)).toEqual({});
    expect(modelPricesFromEnvironment("not json")).toEqual({});
    expect(modelPricesFromEnvironment(JSON.stringify({
      good: { inputPerMillion: 0.1, outputPerMillion: 0.4 },
      negative: { inputPerMillion: -1, outputPerMillion: 0.4 },
      text: { inputPerMillion: "0.1", outputPerMillion: 0.4 }
    }))).toEqual({ good: { inputPerMillion: 0.1, outputPerMillion: 0.4 } });
  });

  it("reads Gemini usage metadata defensively", () => {
    expect(geminiTokenUsage("m", { usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: "x" } }))
      .toEqual({ model: "m", inputTokens: 7, outputTokens: 3, thoughtTokens: 0 });
    expect(geminiTokenUsage("m", {})).toBeNull();
    expect(geminiTokenUsage("m", null)).toBeNull();
  });

  it("names errors by code or class, never by message", () => {
    expect(traceErrorCode(Object.assign(new Error("x"), { code: "retrieval_unavailable" }))).toBe("retrieval_unavailable");
    expect(traceErrorCode(Object.assign(new Error("x"), { code: "has spaces and text" }))).toBe("Error");
    expect(traceErrorCode(new TypeError("secret"))).toBe("TypeError");
    expect(traceErrorCode("secret")).toBe("unknown_error");
  });
});

describe("emitTrace", () => {
  it("logs one line and survives a store that fails", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const trace = new RequestTrace("/api/test", "trace-2");
      trace.finish({ outcome: "answered", httpStatus: 200 });
      await emitTrace(trace.record({}), async () => ({ error: { code: "42P01", message: "relation does not exist" } }));
      await emitTrace(trace.record({}), async () => { throw new Error("network"); });

      expect(info).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(info.mock.calls[0][0]))).toMatchObject({ type: "streamwise.trace", trace_id: "trace-2" });
      expect(error.mock.calls).toEqual([
        ["Trace could not be stored:", "42P01"],
        ["Trace could not be stored:", "Error"]
      ]);
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });
});
