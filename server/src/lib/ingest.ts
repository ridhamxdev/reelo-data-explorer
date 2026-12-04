import type { ClickHouseClient } from '@clickhouse/client';
import { validateRow, type RawRow, type TripRow } from './rules.js';

export interface RejectedRow {
  source: string;
  message_id: string;
  reason: string;
  raw: string;
}

export function splitRows(rows: RawRow[], month: string, source: string, messageId: string) {
  const good: TripRow[] = [];
  const bad: RejectedRow[] = [];
  for (const raw of rows) {
    const res = validateRow(raw, month, source);
    if (res.ok) good.push(res.row);
    else bad.push({ source, message_id: messageId, reason: res.reason, raw: safeJson(raw).slice(0, 2000) });
  }
  return { good, bad };
}

export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

export async function insertTrips(ch: ClickHouseClient, rows: TripRow[], settings: Record<string, unknown> = {}) {
  if (rows.length === 0) return;
  await ch.insert({ table: 'trips', values: rows, format: 'JSONEachRow', clickhouse_settings: settings as never });
}

export async function insertRejected(ch: ClickHouseClient, rows: RejectedRow[], settings: Record<string, unknown> = {}) {
  if (rows.length === 0) return;
  await ch.insert({ table: 'rejected_rows', values: rows, format: 'JSONEachRow', clickhouse_settings: settings as never });
}
