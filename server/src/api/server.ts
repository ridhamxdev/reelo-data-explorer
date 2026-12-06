import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { appClient, queryRows, waitForClickHouse } from '../lib/clickhouse.js';
import { config } from '../lib/config.js';
import { queueDepth } from '../lib/sqs.js';
import { readControl, writeControl } from '../lib/stream.js';
import { ask, type UsageLogger } from './ask.js';
import { llmSettings } from './llm.js';
import { EXAMPLE_QUESTIONS } from './prompts.js';

const app = Fastify({ logger: { level: 'info' }, trustProxy: true }); // trustProxy: rate limit by real client IP behind Caddy
const ch = appClient();

await app.register(cors, { origin: config.api.corsOrigin === '*' ? true : config.api.corsOrigin.split(',') });
await app.register(rateLimit, { global: false });

const logUsage: UsageLogger = async (e) => {
  const { provider, model } = llmSettings();
  await ch
    .insert({
      table: 'llm_usage',
      values: [{ request_id: e.request_id, provider, model, step: e.step, prompt_tokens: e.usage.prompt_tokens, completion_tokens: e.usage.completion_tokens, cache_hit: e.cache_hit ? 1 : 0, latency_ms: e.latency_ms, outcome: e.outcome }],
      format: 'JSONEachRow',
    })
    .catch((err) => app.log.warn({ err }, 'could not log llm usage'));
};

app.get('/api/health', async () => ({ ok: true, llm: llmSettings().provider }));
app.get('/api/examples', async () => EXAMPLE_QUESTIONS);

// Live numbers for the header strip. Cheap queries only; polled every few seconds by the UI.
app.get('/api/stats', async () => {
  const [[trips], [rej], [ingest], [recent], control, queue, dlq] = await Promise.all([
    queryRows<{ n: string }>(ch, 'SELECT count() AS n FROM trips FINAL'),
    queryRows<{ n: string }>(ch, 'SELECT count() AS n FROM rejected_rows'),
    queryRows<{ msgs: string; ok: string; bad: string; retries: string; poison: string }>(
      ch,
      `SELECT countIf(status = 'ok') AS msgs, sum(rows_ok) AS ok, sum(rows_bad) AS bad,
              countIf(status = 'retry') AS retries, countIf(status = 'rejected_message') AS poison FROM ingest_log`,
    ),
    queryRows<{ n: string }>(ch, "SELECT count() AS n FROM trips WHERE ingested_at > now() - INTERVAL 60 SECOND AND source = 'stream'"),
    readControl(ch),
    queueDepth(config.sqs.queueName).catch(() => null),
    queueDepth(config.sqs.dlqName).catch(() => null),
  ]);
  const [{ n: stagingMax }] = await queryRows<{ n: string }>(ch, 'SELECT max(seq) AS n FROM staging_raw');
  return {
    trips: Number(trips.n),
    rejectedRows: Number(rej.n),
    stream: {
      running: Boolean(control.progress?.running),
      requested: Boolean(control.command?.running),
      rowsPerSec: control.progress?.rows_per_sec ?? config.stream.rowsPerSec,
      nextSeq: control.progress?.next_seq ?? 0,
      remaining: Math.max(0, Number(stagingMax) - (control.progress?.next_seq ?? 0) + 1),
      rowsLastMinute: Number(recent.n),
    },
    ingest: { messagesOk: Number(ingest.msgs), rowsOk: Number(ingest.ok), rowsBad: Number(ingest.bad), retries: Number(ingest.retries), poisonMessages: Number(ingest.poison) },
    queue,
    dlq,
  };
});

// Start / stop the live stream. The producer polls stream_control and reacts within a second.
app.post<{ Body: { rowsPerSec?: number; maxRows?: number } }>('/api/stream/start', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const { progress, command } = await readControl(ch);
  const rowsPerSec = Math.min(5000, Math.max(10, Number(req.body?.rowsPerSec ?? command?.rows_per_sec ?? config.stream.rowsPerSec)));
  // The server's cap wins over the request, so a public visitor cannot ask for an endless run (0) or a bigger one.
  const cap = config.stream.maxRowsPerRun;
  const asked = Number(req.body?.maxRows ?? cap);
  const maxRows = cap > 0 ? Math.min(cap, asked > 0 ? asked : cap) : asked;
  const stopAt = maxRows > 0 && progress ? progress.next_seq + maxRows - 1 : 0;
  await writeControl(ch, { name: 'command', running: 1, rows_per_sec: rowsPerSec, next_seq: 0, stop_at_seq: stopAt });
  return { ok: true, rowsPerSec, stopAt };
});
app.post('/api/stream/stop', async () => {
  const { command } = await readControl(ch);
  await writeControl(ch, { name: 'command', running: 0, rows_per_sec: command?.rows_per_sec ?? config.stream.rowsPerSec, next_seq: 0, stop_at_seq: 0 });
  return { ok: true };
});

// Token usage summary for the cost notes.
app.get('/api/usage', async () => {
  const rows = await queryRows(
    ch,
    `SELECT step, count() AS calls, round(avg(prompt_tokens)) AS avg_prompt, round(avg(completion_tokens)) AS avg_completion,
            round(avg(latency_ms)) AS avg_latency_ms, countIf(cache_hit = 1) AS cache_hits
     FROM llm_usage GROUP BY step ORDER BY step`,
  );
  const [perQuestion] = await queryRows<{ questions: string; avg_tokens: string; cache_rate: string }>(
    ch,
    `SELECT uniqExact(request_id) AS questions,
            round(sum(prompt_tokens + completion_tokens) / uniqExact(request_id)) AS avg_tokens,
            round(countIf(step = 'generate_sql' AND cache_hit = 1) / countIf(step = 'generate_sql'), 3) AS cache_rate
     FROM llm_usage`,
  );
  return { steps: rows, perQuestion };
});

// The question endpoint. POST body {question}, response is a Server-Sent Events stream.
app.post<{ Body: { question?: string } }>('/api/ask', { config: { rateLimit: { max: config.api.askRateLimitPerMin, timeWindow: '1 minute' } } }, async (req, reply) => {
  const question = String(req.body?.question ?? '');
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': config.api.corsOrigin === '*' ? '*' : config.api.corsOrigin.split(',').includes(req.headers.origin ?? '') ? req.headers.origin! : '',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    for await (const ev of ask(question, logUsage)) {
      if (reply.raw.destroyed) break;
      send(ev.event, ev.data);
    }
  } catch (err) {
    app.log.error({ err }, 'ask failed');
    send('error', { message: 'Something went wrong on the server. Please try again.' });
  }
  reply.raw.end();
  return reply;
});

await waitForClickHouse(ch, 'api');
try {
  llmSettings();
} catch (err) {
  app.log.warn(`LLM not configured: ${(err as Error).message}. /api/ask will return an error until it is.`);
}
await app.listen({ port: config.api.port, host: '0.0.0.0' });
