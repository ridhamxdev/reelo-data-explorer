import type { ClickHouseClient } from '@clickhouse/client';
import { queryRows } from './clickhouse.js';

// Two rows in rde.stream_control:
//   'command'  - written by the API: should the stream run, and how fast.
//   'progress' - written by the producer: where it is, and whether it is actually running.
// Keeping them separate means the API and the producer never overwrite each other's fields.

export interface ControlRow {
  name: string;
  running: number;
  rows_per_sec: number;
  next_seq: number;
  stop_at_seq: number;
}

export async function readControl(ch: ClickHouseClient): Promise<{ command: ControlRow | null; progress: ControlRow | null }> {
  const rows = await queryRows<ControlRow>(
    ch,
    `SELECT name, running, rows_per_sec, toUInt64(next_seq) AS next_seq, toUInt64(stop_at_seq) AS stop_at_seq
     FROM stream_control FINAL`,
  );
  const norm = (r?: ControlRow) =>
    r ? { ...r, running: Number(r.running), rows_per_sec: Number(r.rows_per_sec), next_seq: Number(r.next_seq), stop_at_seq: Number(r.stop_at_seq) } : null;
  return {
    command: norm(rows.find((r) => r.name === 'command')),
    progress: norm(rows.find((r) => r.name === 'progress')),
  };
}

export async function writeControl(ch: ClickHouseClient, row: ControlRow): Promise<void> {
  await ch.insert({ table: 'stream_control', values: [row], format: 'JSONEachRow' });
}
