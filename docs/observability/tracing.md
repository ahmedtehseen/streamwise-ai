# Portfolio Assistant request tracing

Every question to the Portfolio Assistant (`/api/knowledge/questions` and the public MCP `ask_portfolio` tool) produces one **Request Trace**: a record of what happened between admission and the answer.

## What a trace holds

| Field | Meaning |
| --- | --- |
| `trace_id` | Random id for this request |
| `route` | Request path, e.g. `/api/knowledge/questions` or `/api/mcp` |
| `outcome`, `http_status`, `error_code` | `answered`, `insufficient_evidence` or `error`, with the error code the caller got |
| `response_id` | The answer's response id, the same one an Answer Flag carries, so a flagged answer leads to its trace |
| `stages` | `knowledge_check`, `allowance`, `embed`, `retrieve`, `generate`, each with `ms`, `ok` and an error code when it failed |
| `generation_attempts` | Every Gemini call: model, HTTP status, ms. Shows short-window retries and the fallback model |
| `served_model`, `fallback_used` | Which model produced the answer, and whether the fallback was needed |
| `embedding_calls`, `embedding_ms` | Query embedding calls, including the retry |
| `input_tokens`, `output_tokens`, `thought_tokens` | From Gemini's `usageMetadata` on the answer call |
| `estimated_cost_usd` | Only when prices are configured (below); otherwise empty |
| `degraded_search`, `matched_chunks`, `selected_chunks`, `selected_documents` | What retrieval returned and which Knowledge Base documents fed the answer |

**Never stored:** question text, answer text, passage text, provider error messages, IP addresses or visitor ids.

The streaming chat (`/api/chat`) and document indexing are not traced yet.

## Where traces go

1. **Logs, always.** One JSON line per question with `"type":"streamwise.trace"`. Search Vercel runtime logs for `streamwise.trace`.
2. **Supabase, opt-in.** Apply `supabase/migrations/202612220001_create_assistant_traces.sql`, then set `STREAMWISE_TRACE_STORE=supabase` in the deployment. A failed save is logged by error code and never affects the visitor's answer.

### Cost estimate

Set `STREAMWISE_MODEL_PRICES_USD` to the current per-million-token prices from Google's pricing page, for example:

```json
{"gemini-3.5-flash-lite":{"inputPerMillion":0.1,"outputPerMillion":0.4},"gemini-3.1-flash-lite":{"inputPerMillion":0.1,"outputPerMillion":0.4}}
```

The numbers above are placeholders, not real prices. Thinking tokens are counted as output. Embedding cost is not estimated because the embedding response carries no token count.

## Saved queries

Run these in the Supabase SQL editor once traces are stored.

**Last 24 hours at a glance**

```sql
select
  count(*) as questions,
  count(*) filter (where outcome = 'answered') as answered,
  count(*) filter (where outcome = 'insufficient_evidence') as insufficient_evidence,
  count(*) filter (where outcome = 'error') as errors,
  percentile_cont(0.5) within group (order by total_ms) as p50_ms,
  percentile_cont(0.95) within group (order by total_ms) as p95_ms,
  avg(fallback_used::int) as fallback_rate,
  sum(input_tokens) as input_tokens,
  sum(output_tokens + thought_tokens) as output_tokens,
  sum(estimated_cost_usd) as estimated_cost_usd
from public.assistant_traces
where started_at > now() - interval '24 hours';
```

**Time per stage**

```sql
select
  stage->>'name' as stage,
  count(*) as runs,
  percentile_cont(0.5) within group (order by (stage->>'ms')::int) as p50_ms,
  percentile_cont(0.95) within group (order by (stage->>'ms')::int) as p95_ms,
  count(*) filter (where (stage->>'ok')::boolean = false) as failures
from public.assistant_traces, jsonb_array_elements(stages) as stage
where started_at > now() - interval '7 days'
group by 1
order by 1;
```

**Errors by code**

```sql
select error_code, count(*), max(started_at) as last_seen
from public.assistant_traces
where error_code is not null and started_at > now() - interval '7 days'
group by 1
order by 2 desc;
```

**Which documents feed answers** (the Week 2 crowding check)

```sql
select document, count(*) as answers
from public.assistant_traces, unnest(selected_documents) as document
where started_at > now() - interval '7 days'
group by 1
order by 2 desc;
```

**From a flagged answer to its trace**

```sql
select t.*
from public.answer_flags f
join public.assistant_traces t on t.response_id = f.response_id
where f.id = '<flag id>';
```

## Retention

Traces hold no personal text, but they still grow. Delete old rows when they stop being useful, for example:

```sql
delete from public.assistant_traces where started_at < now() - interval '90 days';
```

## Investigation template

Use one real trace to explain one real problem (the Week 3 evidence gate asks for one):

1. **Symptom:** what the visitor or the eval saw, with the response id.
2. **Trace:** the trace id, the stage that failed or was slow, attempts and models.
3. **Cause:** what the trace and logs show, and what they don't.
4. **Fix or decision:** the change made, or why none, with the PR.
