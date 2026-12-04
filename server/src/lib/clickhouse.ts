import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { config } from './config.js';

// Trusted client for the app's own queries (loader, worker, API stats).
export function appClient(extraSettings: Record<string, unknown> = {}, database: string | null = config.clickhouse.database): ClickHouseClient {
  return createClient({
    url: config.clickhouse.url,
    username: config.clickhouse.appUser,
    password: config.clickhouse.appPassword,
    ...(database ? { database } : {}),
    request_timeout: 300_000,
    // Progress headers keep the HTTP connection alive during the long initial load.
    clickhouse_settings: { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: '10000', ...extraSettings } as never,
  });
}

// Client used ONLY for SQL written by the LLM. It logs in as llm_reader, whose server-side
// profile is read-only and enforces the time, row and memory limits. It must not send any
// settings of its own: the profile is readonly=1, so the server would reject them anyway.
export function llmClient(): ClickHouseClient {
  return createClient({
    url: config.clickhouse.url,
    username: config.clickhouse.llmUser,
    password: config.clickhouse.llmPassword,
    database: config.clickhouse.database,
    request_timeout: 15_000,
  });
}

export async function waitForClickHouse(client: ClickHouseClient, label: string): Promise<void> {
  for (let attempt = 1; attempt <= 60; attempt++) {
    try {
      const r = await client.ping();
      if (r.success) return;
    } catch {
      /* not up yet */
    }
    console.log(`[${label}] waiting for ClickHouse (attempt ${attempt})`);
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error('ClickHouse did not become reachable');
}

export async function queryRows<T>(client: ClickHouseClient, query: string, params?: Record<string, unknown>): Promise<T[]> {
  const rs = await client.query({ query, format: 'JSONEachRow', query_params: params });
  return (await rs.json()) as T[];
}
