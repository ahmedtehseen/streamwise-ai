-- Request Traces for the Portfolio Assistant (roadmap Week 3).
-- One row per question. No question, answer, passage or visitor text is stored:
-- only ids, timings, counts, model names, token counts, public document names and error codes.
-- Rows are written by the server with the service role only when STREAMWISE_TRACE_STORE=supabase.

create table public.assistant_traces (
  trace_id uuid primary key,
  route text not null check (char_length(route) <= 200),
  started_at timestamptz not null,
  total_ms integer not null check (total_ms >= 0),
  outcome text not null check (outcome in ('answered', 'insufficient_evidence', 'error')),
  http_status integer not null,
  error_code text check (error_code is null or char_length(error_code) <= 64),
  response_id text,
  stages jsonb not null default '[]'::jsonb check (jsonb_typeof(stages) = 'array'),
  generation_attempts jsonb not null default '[]'::jsonb check (jsonb_typeof(generation_attempts) = 'array'),
  served_model text,
  fallback_used boolean not null default false,
  embedding_calls integer not null default 0 check (embedding_calls >= 0),
  embedding_ms integer not null default 0 check (embedding_ms >= 0),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  thought_tokens integer not null default 0 check (thought_tokens >= 0),
  estimated_cost_usd numeric(12, 9),
  degraded_search boolean not null default false,
  matched_chunks integer not null default 0,
  selected_chunks integer not null default 0,
  selected_documents text[] not null default '{}',
  created_at timestamptz not null default now()
);

create index assistant_traces_started_at_idx on public.assistant_traces (started_at desc);
create index assistant_traces_error_code_idx on public.assistant_traces (error_code) where error_code is not null;
create index assistant_traces_response_id_idx on public.assistant_traces (response_id) where response_id is not null;

alter table public.assistant_traces enable row level security;

revoke all on table public.assistant_traces from public, anon, authenticated;
grant select, insert, delete on table public.assistant_traces to service_role;
