# Portfolio Assistant runbook

What to do when the Streamwise Portfolio Assistant misbehaves. It assumes request tracing is on (`docs/observability/tracing.md`) and reads alongside the fault matrix (`docs/reliability/fault-matrix.md`), which says what each failure looks like to a visitor.

## First look (5 minutes)

1. **Is it everyone or one question?** Run the "Last 24 hours at a glance" and "Errors by code" queries in `docs/observability/tracing.md`. Without the trace table, search Vercel runtime logs for `streamwise.trace`.
2. **Which step?** Run "Time per stage". The failing or slow stage tells you which section below to use.
3. **Was something just deployed?** Check the Vercel deployments list. If the trouble started with a deploy, roll back first (last section) and investigate after.

## Symptoms

### Many `gemini_unavailable` or `gemini_throttled` errors

- **Check:** `generation_attempts` in recent traces. Three failed attempts per question means the retry budget is spent on both models. Mostly 429s means quota.
- **Daily quota:** if `fallback_used` is true on most traces, the primary model's daily quota is gone and the secondary is carrying the load. It resets on Google's schedule; nothing to deploy.
- **Provider outage:** check Google's AI Studio or Cloud status page. There is no circuit breaker, so visitors wait for three failed calls each until Gemini recovers. If it lasts, consider a notice on the site.
- **Visitor impact:** a retryable error; asking again later works.

### Many `generation_timeout` errors

- **Check:** `ms` on the `generate` stage and on each attempt. Slow attempts followed by retries can use up the 30 s deadline.
- **Act:** if the provider is slow across the board, wait. If one model is consistently slow, note it in the trace investigation and raise it as a code change (model order or deadline), not a hot fix.

### `degraded_search` rising

- **Meaning:** query embeddings are failing and answers come from keyword search only, so quality drops but answers still flow.
- **Check:** the `embed` stage error code. `gemini_unavailable` or `gemini_timeout` is the provider; anything else is likely configuration.

### `database_unavailable` or `retrieval_unavailable`

- **Check:** the Supabase project status. A paused free-tier project produces exactly this.
- **Act:** restore or unpause the project. No code change is needed; questions recover on their own.

### `gemini_authentication_failed`, or 502s on every question

- **Meaning:** the Gemini key is wrong, revoked or out of credit. Google may report a bad key as 400, so the code can also show as `gemini_unavailable` with `retryable: false`.
- **Act:** create a new key in Google AI Studio, set `GEMINI_API_KEY` in Vercel, and redeploy. Never paste the key into a chat, an issue or a doc.

### Visitors hit 429 "allowance" errors

- **Meaning:** the public allowance is working as designed: 3 questions per visitor per minute, 10 per visitor per day, 15 per minute and 50 per day across everyone (set in the `202611060001` migration).
- **Act:** nothing, unless real demand outgrows it. Raising the limits is a migration and a cost decision.

### A visitor flags a wrong answer

1. List open flags with the owner MCP tool `list_answer_flags` and read one with `get_answer_flag`.
2. Find its trace with the "From a flagged answer to its trace" query: it shows which documents fed the answer and whether search was degraded.
3. If the right document never appeared in `selected_documents`, it's a retrieval problem: check the document's content, re-index it through Document Replacement, and add the question to the eval set.
4. If the right document was there and the answer was still wrong, it's a generation problem: add the question to the eval set and look at the prompt.
5. Mark the flag reviewed with `review_answer_flag`.

### Answers look worse after a Knowledge Base change

- **Check:** the "Which documents feed answers" query. One document taking most slots is the Week 2 crowding problem.
- **Act:** re-run `EVAL_DATASET=dataset.v2.jsonl EVAL_DELAY_MS=4000 npm run eval:portfolio` and compare with the last saved run. Undo the change with Document Replacement if the eval drops.

## Rolling back

- **Code:** in Vercel, promote the previous production deployment (Instant Rollback), then revert the pull request on GitHub so `main` matches what's live.
- **Database migrations:** none of the Week 3 or 4 changes need a rollback migration. The trace table can stay; turn storage off by removing `STREAMWISE_TRACE_STORE` in Vercel.
- **Knowledge Base:** a failed Document Replacement leaves the current document live, so there's nothing to roll back. Discard the replacement.

## After an incident

Write it up with the investigation template at the end of `docs/observability/tracing.md`: symptom with response id, trace id and failing stage, cause, and the fix or decision with its PR.

## Known limits

See the list at the end of `docs/reliability/fault-matrix.md`. The ones that matter most here: no circuit breaker, chat and the task tools are not retried on server errors, and chat and indexing are not traced yet.
