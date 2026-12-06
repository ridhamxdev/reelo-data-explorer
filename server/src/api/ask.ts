// The question pipeline. Yields events that the API streams to the browser as Server-Sent Events.
//
//   status        {stage}                       thinking | running | repairing | summarizing
//   sql           {sql, title, chart}           the query the model wrote (after guardrails)
//   rows          {columns, rows, rowCount, ms, truncated}
//   token         {text}                        one piece of the streamed summary
//   cannot_answer {reason, suggestion}          the model says the data cannot answer it
//   blocked       {reason, sql}                 guardrails refused the query
//   empty         {}                            query ran, no rows
//   error         {message}                     something failed after a repair attempt
//   done          {usage, cache}                always last on success
import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ClickHouseClient } from '@clickhouse/client';
import { config } from '../lib/config.js';
import { llmClient } from '../lib/clickhouse.js';
import { checkSql } from './guardrails.js';
import { describeLlmError, llm, llmSettings, type Usage, zeroUsage } from './llm.js';
import { REPAIR_PROMPT, SQL_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT, SUMMARY_USER_PROMPT, TOOLS } from './prompts.js';

export type AskEvent =
  | { event: 'status'; data: { stage: string } }
  | { event: 'sql'; data: { sql: string; title: string; chart: Chart } }
  | { event: 'rows'; data: { columns: string[]; rows: unknown[][]; rowCount: number; ms: number; truncated: boolean } }
  | { event: 'token'; data: { text: string } }
  | { event: 'cannot_answer'; data: { reason: string; suggestion?: string } }
  | { event: 'blocked'; data: { reason: string; sql: string } }
  | { event: 'empty'; data: Record<string, never> }
  | { event: 'error'; data: { message: string } }
  | { event: 'done'; data: { usage: Record<string, Usage>; cache: boolean; requestId: string } };

export interface Chart { type: 'bar' | 'line' | 'table'; x: string; y: string[] }
interface Plan { sql: string; title: string; chart: Chart }

// Cache of question -> plan, so a repeated question skips the first (largest) LLM call.
const planCache = new Map<string, { plan: Plan; at: number }>();
const normalizeQuestion = (q: string) => q.toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();

export interface UsageLogger {
  (entry: { request_id: string; step: string; usage: Usage; cache_hit: boolean; latency_ms: number; outcome: string }): Promise<void>;
}

async function callForPlan(messages: ChatCompletionMessageParam[]) {
  const { model } = llmSettings();
  const t = Date.now();
  const res = await llm().chat.completions.create({
    model,
    messages,
    tools: TOOLS,
    tool_choice: 'required',
    temperature: 0,
    // Reasoning models (gpt-oss) spend part of this on hidden reasoning; only used tokens are billed.
    max_tokens: 1500,
  });
  const usage: Usage = { prompt_tokens: res.usage?.prompt_tokens ?? 0, completion_tokens: res.usage?.completion_tokens ?? 0 };
  const raw = res.choices[0]?.message?.tool_calls?.[0];
  const call = raw && raw.type === 'function' ? { name: raw.function.name, arguments: raw.function.arguments } : undefined;
  return { call, usage, latency: Date.now() - t };
}

function parseArgs(args: string | undefined): Record<string, unknown> {
  try {
    return JSON.parse(args ?? '{}');
  } catch {
    return {};
  }
}

async function runQuery(sql: string): Promise<{ columns: string[]; rows: unknown[][]; ms: number }> {
  const ch: ClickHouseClient = llmClient();
  const t = Date.now();
  try {
    const rs = await ch.query({ query: sql, format: 'JSONCompact' });
    const json = (await rs.json()) as { meta: { name: string }[]; data: unknown[][] };
    return { columns: json.meta.map((m) => m.name), rows: json.data, ms: Date.now() - t };
  } finally {
    await ch.close();
  }
}

export async function* ask(question: string, log: UsageLogger): AsyncGenerator<AskEvent> {
  const requestId = randomUUID();
  const usage: Record<string, Usage> = {};
  const q = question.trim().slice(0, 500);
  if (q.length < 3) {
    yield { event: 'error', data: { message: 'Please ask a longer question.' } };
    return;
  }

  // 1. Plan: cached or from the model.
  let plan: Plan | null = null;
  let cacheHit = false;
  const key = normalizeQuestion(q);
  const cached = planCache.get(key);
  if (cached && Date.now() - cached.at < config.api.sqlCacheTtlSec * 1000) {
    plan = cached.plan;
    cacheHit = true;
    await log({ request_id: requestId, step: 'generate_sql', usage: zeroUsage(), cache_hit: true, latency_ms: 0, outcome: 'cache' });
  } else {
    yield { event: 'status', data: { stage: 'thinking' } };
    let first;
    try {
      first = await callForPlan([{ role: 'system', content: SQL_SYSTEM_PROMPT }, { role: 'user', content: q }]);
    } catch (err) {
      const d = describeLlmError(err);
      await log({ request_id: requestId, step: 'generate_sql', usage: zeroUsage(), cache_hit: false, latency_ms: 0, outcome: `llm_error_${d.status}` });
      yield { event: 'error', data: { message: d.message } };
      return;
    }
    usage.generate_sql = first.usage;
    if (!first.call) {
      await log({ request_id: requestId, step: 'generate_sql', usage: first.usage, cache_hit: false, latency_ms: first.latency, outcome: 'no_tool_call' });
      yield { event: 'error', data: { message: 'The model did not produce a query. Please rephrase the question.' } };
      return;
    }
    const args = parseArgs(first.call.arguments);
    if (first.call.name === 'cannot_answer') {
      await log({ request_id: requestId, step: 'generate_sql', usage: first.usage, cache_hit: false, latency_ms: first.latency, outcome: 'cannot_answer' });
      yield { event: 'cannot_answer', data: { reason: String(args.reason ?? 'This question cannot be answered from the trip data.'), suggestion: args.suggestion ? String(args.suggestion) : undefined } };
      return;
    }
    await log({ request_id: requestId, step: 'generate_sql', usage: first.usage, cache_hit: false, latency_ms: first.latency, outcome: 'run_sql' });
    plan = toPlan(args);
  }

  // 2. Guardrails, then run. One repair attempt if ClickHouse rejects the query.
  let guard = checkSql(plan.sql);
  if (!guard.ok) {
    yield { event: 'blocked', data: { reason: guard.reason, sql: plan.sql } };
    return;
  }
  yield { event: 'sql', data: { sql: guard.sql, title: plan.title, chart: plan.chart } };
  yield { event: 'status', data: { stage: 'running' } };

  let result: Awaited<ReturnType<typeof runQuery>>;
  try {
    result = await runQuery(guard.sql);
  } catch (err) {
    const message = String((err as Error).message ?? err);
    yield { event: 'status', data: { stage: 'repairing' } };
    let repair;
    try {
      repair = await callForPlan([
        { role: 'system', content: SQL_SYSTEM_PROMPT },
        { role: 'user', content: q },
        { role: 'user', content: REPAIR_PROMPT(plan.sql, message) },
      ]);
    } catch (e2) {
      yield { event: 'error', data: { message: describeLlmError(e2).message } };
      return;
    }
    usage.repair_sql = repair.usage;
    const args = parseArgs(repair.call?.arguments);
    if (!repair.call || repair.call.name !== 'run_sql') {
      await log({ request_id: requestId, step: 'repair_sql', usage: repair.usage, cache_hit: false, latency_ms: repair.latency, outcome: 'gave_up' });
      yield { event: 'error', data: { message: `The query could not be run: ${shortError(message)}` } };
      return;
    }
    plan = toPlan(args);
    guard = checkSql(plan.sql);
    if (!guard.ok) {
      await log({ request_id: requestId, step: 'repair_sql', usage: repair.usage, cache_hit: false, latency_ms: repair.latency, outcome: 'blocked' });
      yield { event: 'blocked', data: { reason: guard.reason, sql: plan.sql } };
      return;
    }
    yield { event: 'sql', data: { sql: guard.sql, title: plan.title, chart: plan.chart } };
    try {
      result = await runQuery(guard.sql);
      await log({ request_id: requestId, step: 'repair_sql', usage: repair.usage, cache_hit: false, latency_ms: repair.latency, outcome: 'ok' });
    } catch (e3) {
      await log({ request_id: requestId, step: 'repair_sql', usage: repair.usage, cache_hit: false, latency_ms: repair.latency, outcome: 'failed_again' });
      yield { event: 'error', data: { message: `The query could not be run: ${shortError(String((e3 as Error).message))}` } };
      return;
    }
  }

  planCache.set(key, { plan, at: Date.now() });
  const truncated = result.rows.length >= 1000;
  yield { event: 'rows', data: { columns: result.columns, rows: result.rows, rowCount: result.rows.length, ms: result.ms, truncated } };
  if (result.rows.length === 0) {
    yield { event: 'empty', data: {} };
    yield { event: 'done', data: { usage, cache: cacheHit, requestId } };
    return;
  }

  // 3. Summary, streamed. Only the first 50 rows go to the model (covers hour/day/zone answers whole).
  yield { event: 'status', data: { stage: 'summarizing' } };
  const { model } = llmSettings();
  const t = Date.now();
  const sample = result.rows.slice(0, 50);
  try {
    const stream = await llm().chat.completions.create({
      model,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: SUMMARY_USER_PROMPT(q, result.columns, sample, result.rows.length, truncated) },
      ],
      temperature: 0.2,
      // 300 cut gpt-oss summaries mid-sentence (205 of 300 went to reasoning); only used tokens are billed.
      max_tokens: 1000,
      stream: true,
      stream_options: { include_usage: true },
    });
    const summaryUsage = zeroUsage();
    for await (const chunk of stream) {
      const text = chunk.choices?.[0]?.delta?.content;
      if (text) yield { event: 'token', data: { text } };
      if (chunk.usage) {
        summaryUsage.prompt_tokens = chunk.usage.prompt_tokens ?? 0;
        summaryUsage.completion_tokens = chunk.usage.completion_tokens ?? 0;
      }
    }
    usage.summary = summaryUsage;
    await log({ request_id: requestId, step: 'summary', usage: summaryUsage, cache_hit: false, latency_ms: Date.now() - t, outcome: 'ok' });
  } catch (err) {
    const d = describeLlmError(err);
    await log({ request_id: requestId, step: 'summary', usage: zeroUsage(), cache_hit: false, latency_ms: Date.now() - t, outcome: `llm_error_${d.status}` });
    // The rows and chart are already on screen; the summary is the only thing missing.
    yield { event: 'token', data: { text: `(The written summary could not be generated: ${d.message})` } };
  }
  yield { event: 'done', data: { usage, cache: cacheHit, requestId } };
}

function toPlan(args: Record<string, unknown>): Plan {
  const chart = (args.chart ?? {}) as Partial<Chart>;
  const type = chart.type === 'bar' || chart.type === 'line' || chart.type === 'table' ? chart.type : 'table';
  return {
    sql: String(args.sql ?? ''),
    title: String(args.title ?? 'Result').slice(0, 120),
    chart: { type, x: String(chart.x ?? ''), y: Array.isArray(chart.y) ? chart.y.map(String) : [] },
  };
}

function shortError(message: string): string {
  // ClickHouse errors are long; keep the human part.
  const m = /DB::Exception: ([^\n]+?)(\. \(|$)/.exec(message);
  return (m ? m[1] : message).slice(0, 240);
}
