# Fault matrix (roadmap Week 4)

What the Streamwise Portfolio Assistant, chat and document indexing do when a dependency fails, and which test proves it. Every row is an automated drill that runs in CI with the provider and database replaced by scripted failures. None of them prove behaviour against the live Gemini or Supabase services; the live drills section below covers that.

"Visitor sees" is the HTTP status and the error body. Provider and database messages never reach the visitor or the logs: every drill that injects a message checks that it doesn't leak.

## Portfolio Assistant questions (`/api/knowledge/questions` and MCP `ask_portfolio`)

Drills are in `app/api/knowledge/questions/fault-drills.test.ts`.

| # | Fault | Visitor sees | Recovery | Trace shows |
| --- | --- | --- | --- | --- |
| F1 | Gemini doesn't answer before the 30 s deadline | 504, `generation_timeout`, retryable | Visitor can ask again; no retry inside the request because the deadline is spent | `generate` stage failed with `GenerationTimeoutError` |
| F2 | Short-window rate limit (429 per minute) on the answer | Normal answer, slightly slower | One retry on the primary model after 100–200 ms | Two attempts on the primary model, 429 then 200 |
| F3 | Daily quota exhausted on the primary model | Normal answer | Secondary model answers | `served_model` is the secondary model, `fallback_used` true |
| F4 | One provider server error (408, 500, 502, 503 or 504) on the answer | Normal answer, slightly slower | **New:** one retry on the primary model after 100–200 ms | Two attempts, 5xx then 200 |
| F5 | Provider server errors that persist | 503, `gemini_unavailable`, retryable | **New:** primary twice, then secondary once, then stop (three calls at most) | Three attempts, `served_model` empty |
| F6 | Network failure reaching Gemini (the request throws) | 502, generic "could not be generated" | None inside the request | `generate` stage failed with the error class only (`TypeError`) |
| F7 | Embedding service down (both embedding attempts fail) | Answer from keyword search, marked `degradedSearch: true` | One embedding retry, then full-text search | `embed` stage failed, `degraded_search` true, two embedding calls |
| F8 | Retrieval database call fails | 503, `retrieval_unavailable`, retryable | None; the answer model is never called | `retrieve` stage failed |
| F9 | Knowledge Base check fails | 503, `database_unavailable`, retryable | None; no provider call is made | `knowledge_check` stage failed |
| F10 | Model returns malformed output | 502, `invalid_model_output`, not retryable | None; fails closed with no retry | `generate` stage failed with `invalid_model_output` |
| F11 | Gemini rejects the API key | 502, `gemini_authentication_failed`, not retryable | No retry or fallback, because the secondary model would fail the same way | One attempt |

Related drills already in the suite: a cited passage that wasn't retrieved is rejected (`questions/route.test.ts`, "rejects an invented Source Reference"), an embedding 408 degrades to keyword search ("degrades retrieval after an Embedding 2 request timeout"), and both models out of daily quota give a stable 503 (`generation-fallback-routes.test.ts`).

## Chat (`/api/chat`, streaming)

Drills are in `app/api/chat/stream-semantics.test.ts` and `app/api/generation-fallback-routes.test.ts`.

| Fault | Visitor sees | Recovery |
| --- | --- | --- |
| Stream breaks after text was sent | The text so far, then an error record ("The model stream failed.") | No restart, so the visitor never gets a second, different answer appended |
| Deadline passes mid-stream | Text so far, then a timeout record | None |
| Model ends with an empty answer | An error record instead of a blank reply | None |
| Visitor cancels | Upstream provider stream is cancelled | Nothing keeps running or billing |
| Provider error before any text | 503 with a stable message, never the provider's body or status | Daily quota falls back to the secondary model; server errors are **not** retried here, because the chat request is streamed |

## Document indexing and replacement (owner only)

Drills are in `app/api/knowledge/documents/route.test.ts` and `replacement.route.test.ts`.

| Fault | Owner sees | Recovery |
| --- | --- | --- |
| Embedding fails part way through indexing | Document marked failed and retryable; partial chunks cleaned up | Retry button re-indexes the same document |
| Permanent embedding failure | Failed, not retryable | Upload a corrected document |
| Database fails while saving chunks | Failed and retryable, after cleanup | Retry |
| Replacement fails while processing | The current document stays ready and searchable | Retry or discard the replacement |
| Two replacements or retries at once | Only one goes through | None needed |

## Live drills (to run before the Week 4 gate)

The CI drills prove the code's handling. These prove the deployed app behaves the same with the real services. Run each against a preview deployment, not production, and note the trace id:

1. **Bad API key:** set an invalid `GEMINI_API_KEY` on the preview and ask a question. Expect a 502 marked not retryable and a trace whose `embed` stage failed, because the embedding call fails first. (Gemini may report a bad key as 400 or 401, so the error code can be `gemini_unavailable` or `gemini_authentication_failed`.)
2. **Database outage:** point the preview at a paused or unreachable Supabase project. Expect F9 (503, `database_unavailable`).
3. **Slow answers:** ask ten real questions and read `p95` per stage from the trace report. Compare with the 30 s deadline.
4. **Real provider errors:** after a few days of stored traces, run the "Errors by code" query in `docs/observability/tracing.md` and check that every code that appears has a row above.

An embedding outage or a Gemini 5xx can't be forced on a preview without a fault switch in the code, so those rely on the CI drills and on real occurrences in the traces.

## Known limits

- The server-error retry is for the non-streaming answer only. Chat and the task tools still fail on the first server error.
- The 30 s answer deadline covers every retry, so a slow first attempt leaves less time for the others.
- No circuit breaker: during a long Gemini outage every visitor still waits for three failed calls.
- Embedding cost is not estimated, and chat and indexing are not traced yet.
- The drills use scripted failures. Real provider behaviour (for example, how Gemini reports overload) can differ; the live drills and the traces are how that gets checked.
