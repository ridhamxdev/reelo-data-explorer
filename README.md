# Data Explorer

Ask questions about NYC yellow-taxi trips in plain English. An LLM turns the question into a
read-only SQL query, ClickHouse runs it, and the answer streams back with a chart and the SQL that
produced it. Behind the UI, a mock real-time pipeline keeps feeding new trips through an SQS-compatible
queue into the database.

**Live demo:** https://atlas.ridhamgoyal.cloud (web app on Vercel) · API: https://delta.ridhamgoyal.cloud
(the full backend stack on a small VPS, see [Deploy](#deploy)).

**Stack:** TypeScript (Node 22) · ClickHouse · ElasticMQ (SQS-compatible) · Groq (free tier, `openai/gpt-oss-120b`) · React + Vite + Recharts · Docker Compose · Caddy

```
                 ┌──────────┐  SendMessageBatch   ┌──────────────┐  ReceiveMessage   ┌────────┐  INSERT   ┌────────────┐
 Parquet file ─▶ │ producer │ ──────────────────▶ │ trips-ingest │ ────────────────▶ │ worker │ ────────▶ │ ClickHouse │
 (3.7M trips)    └──────────┘  duplicates, bad    │  (ElasticMQ) │  retry+backoff    └────────┘  validate │  trips     │
                               rows, poison msgs  └──────┬───────┘  ×5, then DLQ         │              │  rejected  │
                                                         ▼                                └─ rejected ──▶│  ingest_log│
                                                  trips-ingest-dlq                                       └─────┬──────┘
                                                                                                               │ SELECT (llm_reader, read-only)
 ┌─────────┐  question   ┌─────┐ tool call ┌───────────┐  SQL  ┌────────────┐  rows  ┌───────────┐  SSE  ┌─────┴─────┐
 │ browser │ ──────────▶ │ api │ ────────▶ │ Groq LLM  │ ────▶ │ guardrails │ ─────▶ │ summarize │ ────▶ │  browser  │
 └─────────┘             └─────┘           └───────────┘       └────────────┘        └───────────┘       └───────────┘
```

## Run it

```bash
cp .env.example .env        # put a free Groq key in LLM_API_KEY (console.groq.com/keys, no card needed)
docker compose up --build   # first start downloads the 50 MB dataset and loads 2.5M rows (~1-2 min)
```

Open **http://localhost:5173**. The header shows the row count, the queue depth and a **Start live stream**
button that replays the remaining 1.2M trips through the queue at 500 rows/second.

No LLM key at hand? A canned stand-in answers the example questions so the rest of the stack can be tried:

```bash
LLM_PROVIDER=openai_compatible LLM_BASE_URL=http://mock-llm:4010/v1 LLM_MODEL=mock docker compose --profile mock up --build
```

Other free providers work with the same code: `LLM_PROVIDER=gemini` (AI Studio key, `LLM_MODEL=gemini-2.5-flash`)
or `LLM_PROVIDER=ollama` (local, `ollama pull qwen2.5:7b`). The LLM is called through the OpenAI-compatible
API, so any such server fits.

Useful endpoints: `GET /api/stats` (live numbers), `GET /api/usage` (token counts per step),
`POST /api/stream/start|stop`, `POST /api/ask {question}` (Server-Sent Events).

## Repository layout

```
clickhouse/            server config, user profiles (users.d), schema.sql, the three queries (queries.sql)
elasticmq/             queue + dead-letter queue definition
server/src/lib         config, ClickHouse clients, SQS client, validation rules, ingest helpers
server/src/scripts     init (load data), bench, replay, dlq, mock-llm
server/src/producer    replays staging rows into the queue as a paced stream
server/src/worker      consumes the queue, validates, inserts, retries, dead-letters
server/src/api         server (Fastify), ask (pipeline), guardrails (+ tests), llm, prompts
web/                   React UI
deploy/                production compose files (own VPS with Caddy, or behind an existing proxy), Caddyfile, deploy.sh
docs/benchmark.md      measured before/after numbers for the optimized query
```

## Part 1 · Ingestion

**Dataset.** NYC TLC yellow-taxi trips, January 2026 (3,724,889 rows, Parquet). `init` loads the file into a
`staging_raw` table with a sequence number per row, validates the first 2.5M rows and inserts the good ones
into `trips`. The remaining rows are the "future": the producer replays them later as a live stream.

**Queue.** [ElasticMQ](https://github.com/softwaremill/elasticmq) exposes the SQS API locally, and the code
uses the real `@aws-sdk/client-sqs`. Pointing `SQS_ENDPOINT` at AWS (and removing the local credentials)
is the only change needed for real SQS. Two queues: `trips-ingest` and `trips-ingest-dlq`, with a redrive
policy of `maxReceiveCount = 5`.

**Producer** (`producer.ts`). Reads `stream_control` once a second, so the UI can start, stop and change the
rate. It sends batches of 50 rows per message with `SendMessageBatch` (10 messages per call). To make the
pipeline prove itself, it also injects realistic trouble with a seeded random generator:

| Injected | Rate | What should happen |
|---|---|---|
| Duplicate messages (same batch sent twice) | 3% | row count does not change |
| Corrupted rows (negative fare, 1970 timestamp, location 999, …) | 1% | stored in `rejected_rows` with a reason |
| Poison messages (truncated JSON) | 0.2% | rejected once, never retried |
| Messages flagged to fail inside the worker | 0.1% | retried 5× with backoff, then DLQ |

**Worker** (`worker.ts`). Long-polls 10 messages at a time. Each row goes through `validateRow`
(17 rules: timestamps inside the month, drop-off after pickup, ≤24 h, distance 0–200 mi, amounts within
range, valid vendor/payment/location codes…). Good rows are inserted, bad rows go to `rejected_rows` with
the raw JSON and the reason, and the message is deleted. If the insert throws, the message is **not**
deleted: its visibility timeout is set to `min(60, 2^attempt)` seconds (`ChangeMessageVisibility`), so SQS
redelivers it later; after the 5th failure SQS moves it to the DLQ. `npm run dlq` lists the DLQ and
`npm run dlq redrive` sends its messages back.

**Idempotency.** Every trip gets `trip_id = cityHash64(vendor, pickup, dropoff, locations, distance,
amounts, payment)` and `trips` is a `ReplacingMergeTree` keyed on it. Replaying any range of the data
(`npm run replay <from> <to>`) leaves `SELECT count() FROM trips FINAL` unchanged; the duplicates exist on
disk until the next merge and `FINAL` hides them before that. ClickHouse's insert-block deduplication
catches an exactly repeated batch even earlier.

Measured on the stream test: 1,231 messages, 59,558 rows ok, 1,992 rejected with reason, 1 poison
message rejected, 5 retries with 2/4/8/16/32 s backoff and then 1 message in the DLQ. Every number is
visible in `ingest_log`, `rejected_rows` and the header of the UI.

## Part 2 · Analytical database

**Why ClickHouse.** The questions people ask of this data are aggregations over millions of rows
(by hour, by zone, by day). A column store reads only the columns a query touches and compresses them
well, so 2.4M trips take about 90 MB on disk and a full-month aggregation takes ~250 ms on 2 CPUs.
Postgres would answer the same questions in seconds and needs indexes per question; DuckDB is a fine
embedded choice but has no concurrent writers, and this pipeline writes continuously. ClickHouse also
gives the two things the LLM layer needs: **server-side user profiles** (read-only, time/row/memory
caps that the application cannot override) and `ReplacingMergeTree` for the idempotent writes above.

**Schema** (`clickhouse/sql/schema.sql`): `trips` is partitioned by pickup day and ordered by
`(pickup_date, pu_location_id, trip_id)`. A `trips_clean` view joins the zone names and exposes only the
columns the LLM may see. `zone_daily_mv` is a *refreshable* materialized view (one row per day and zone,
rebuilt every minute) used for the heavy "whole month by zone" questions.

**The three queries** are in `clickhouse/sql/queries.sql`: average distance and fare by hour; top 10
pickup zones by revenue; day-over-day change in trips (window function).

**Optimization, before/after** (`npm run bench`, full numbers in [docs/benchmark.md](docs/benchmark.md),
median of 5 runs, caches dropped, read from `system.query_log`):

| Query 2 variant | Time | Rows read | Peak memory |
|---|---|---|---|
| A. naive table (ORDER BY trip_id, no partitions), one week | 115 ms | 2,480,645 | 33.5 MB |
| A. partitioned + sorted table, one week | **66 ms** | **817,822** | 29.2 MB |
| B. `trips FINAL`, whole month | 259 ms | 2,865,335 | 310 MB |
| B. `zone_daily_mv`, whole month | **6 ms** | **5,581** | 6.5 MB |

A is 1.7× faster from the sort key alone (ClickHouse skips parts outside the week). B is 43× faster and
reads 513× fewer rows because the rollup has ~8K rows instead of millions; the price is up to one minute
of staleness, which is stated next to any answer that uses it.

## Part 3 · Natural language → SQL

**Flow** (`server/src/api/ask.ts`):

1. The question goes to the model with a system prompt that holds the `trips_clean` schema, the rules,
   and two tools: `run_sql {sql, title, chart}` and `cannot_answer {reason, suggestion}`.
   `tool_choice: required` forces one of the two, so the output is always structured JSON, never prose.
2. **Guardrails** (`guardrails.ts`, unit-tested) check the SQL before it runs: single statement, must start
   with `SELECT`/`WITH`, no comments, no DDL/DML/`SETTINGS`/`SHOW`/`EXPLAIN`, no table functions (`url`,
   `file`, `remote`…), no `system.*`, every `FROM`/`JOIN` must be `trips_clean` or a subquery/CTE, and
   `LIMIT` is capped at 1,000 (added if missing).
3. The query runs as the ClickHouse user `llm_reader`, whose server-side profile is `readonly = 1`,
   `max_execution_time = 5`, `max_result_rows = 1000`, `max_rows_to_read = 20M`, `max_memory_usage = 500 MB`,
   and whose only grant is `SELECT ON rde.trips_clean`. So even if the guardrails missed something, the
   database refuses writes, other tables and runaway queries. Both layers were tested: `llm_reader` cannot
   `INSERT`, read `rde.trips`, call `url()`, change settings or `DROP`.
4. If ClickHouse rejects the query (an unknown function, a bad column), the error is sent back to the
   model once for a repair; the repaired query goes through the same guardrails.
5. The first 50 rows go to the model for a short written summary, streamed token by token.

**Clear errors, not stack traces.** The UI shows four distinct states: *cannot be answered from this data*
(the model's own refusal, with a suggestion), *blocked* (guardrails, with the SQL and the rule),
*no rows matched*, and *could not run* (after the repair attempt, with the database's message trimmed).
A 429 from the rate limiter says to wait a minute.

**Cache.** Identical questions (normalized) reuse the generated SQL for 10 minutes and skip the largest
LLM call; the UI marks these as *cached query*.

## Part 4 · UI

React + Vite, no state library. `/api/ask` is a POST that answers with Server-Sent Events read through
`fetch` + `ReadableStream`, so the status ("writing a query", "running", "repairing", "writing the
answer"), the SQL, the rows and each summary token appear as they happen. Charts are Recharts; the model
picks bar/line/table and the axes, the UI validates them against the columns it actually got and falls
back to a table. Column aliases are shown as words with units (`avg_fare_usd` → "Avg fare ($)").
"Show generated SQL" reveals the query (with a copy button), row count, query time and tokens used. The header
polls `/api/stats` every 3 seconds and has the Start/Stop stream button.

## Part 5 · Cost and scale

**Tokens per question**, measured on the live deployment (6 Dec 2026): the seven example questions asked
through `/api/ask`, counts taken from each answer's `usage` (the model's own usage field). Model:
`openai/gpt-oss-120b` on Groq. It is a reasoning model, so "output" includes its hidden reasoning tokens.

| Step | Input | Output | When |
|---|---|---|---|
| generate_sql (schema + rules + tools + question) | 758 | 361 | every uncached question |
| repair_sql | not hit in this run | | only when ClickHouse rejects the query |
| summary (up to 50 rows + question) | 351 | 254 | every question with rows |
| **Total, uncached question** | **1,109** | **615** | **1,724 tokens** |
| Total, cached question (summary only) | 351 | 254 | 605 tokens (743 measured on the cached example) |

With Groq's on-demand price for `openai/gpt-oss-120b` ($0.33 input / $0.71 output per million tokens, from
the model's page on console.groq.com, read 6 Dec 2026): **≈ $0.00080 per question**, so
**1M questions/month ≈ $803**. The SQL step is 63% of that. Ways to cut it:

1. **SQL cache (built)** — identical questions reuse the SQL for 10 minutes and skip the planning call.
   At a 40% hit rate (dashboards, shared examples): **≈ $600** per 1M questions.
2. **Smaller model for the summary (one change in `ask.ts`)** — the summary is easy. `openai/gpt-oss-20b`
   costs $0.17 / $0.36: with the cache, **≈ $455** per 1M questions.
3. **Less reasoning, trimmed schema (not measured)** — `reasoning_effort: "low"` for the summary and
   describing only the columns a question mentions would cut the two biggest numbers in the table further;
   they are listed here, not built, so there is no measured figure.

The free tier is enough for a demo (a few hundred questions a day).

**What breaks first at 100× (3.7M → 370M rows, ~100 questions/second):**

| Component | Breaks because | Fix |
|---|---|---|
| `FINAL` on every query | merge-at-read over 370M rows is seconds, not ms | query the rollups; `OPTIMIZE FINAL` on closed partitions; or dedupe at ingest with an exact-id check |
| One worker, one DB node | 50K rows/s ingest and 100 q/s on 2 vCPU | several workers (SQS scales reads), ClickHouse replicas behind a load balancer, partitions by month |
| In-process SQL cache and rate limit | each API replica has its own | move both to Redis |
| ElasticMQ | single container, in-memory | real SQS (the SDK code does not change) |
| Groq rate limits (tokens/minute) | 100 q/s × 1,724 tokens ≈ 10.3M TPM | request queueing, multiple keys/providers behind the same `openai` client, cache |
| `max_rows_to_read = 20M` | a whole-year question would exceed it | raise per profile, or route year-level questions to rollups |

## Deploy

**How the live demo runs.** The web app is on Vercel (root directory `web`, `VITE_API_URL` set to the API
address at build time). The backend runs on a 2 vCPU / 8 GB VPS that already serves other apps through
its own Caddy, so it uses `deploy/docker-compose.148.yml`: no Caddy and no web container, the API joins the
proxy's Docker network, and nothing is published on the host. ClickHouse is capped at 3 GB. `CORS_ORIGIN`
lists only the two web addresses, and one "Start live stream" press replays at most
`STREAM_MAX_ROWS_PER_RUN` (200,000) rows, whatever the request asks for.

```bash
docker compose -p reelo -f deploy/docker-compose.148.yml --env-file .env up -d --build
```

**Own VPS (HTTPS through the bundled Caddy).** Tested target: a 2 vCPU / 8 GB VM. `deploy/docker-compose.prod.yml` adds Caddy (automatic HTTPS) in front,
publishes only ports 80/443, and sets memory limits per container; the database, queue and API are reachable
only inside the Docker network.

```bash
git clone <repo> && cd <repo>
cp .env.example .env            # set DOMAIN, LLM_API_KEY and the three ClickHouse passwords
bash deploy/deploy.sh           # installs Docker if missing, opens 22/80/443 in ufw, starts the stack
```

Point an A record for `DOMAIN` at the server before starting so Caddy can get its certificate.

## Tests and checks

```bash
cd server && npm test                       # guardrail unit tests
npm run bench                               # re-measures docs/benchmark.md
npm run replay 2500001 2510000 2000         # replays 10K rows; trips FINAL count must not change
npm run dlq && npm run dlq redrive          # inspect / re-drive the dead-letter queue
```
