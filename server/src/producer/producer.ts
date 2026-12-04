// Replays the rows that were NOT part of the initial load as a live stream.
//
// It reads rows from staging_raw in pickup-time order, publishes them to SQS in small
// messages (rowsPerMessage rows each, up to 10 messages per SendMessageBatch call), and
// paces itself to STREAM_ROWS_PER_SEC. To make the worker prove itself it also:
//   - re-sends some messages (duplicate events)
//   - corrupts some rows (negative fares, bad dates, missing fields, wrong types)
//   - sends a few messages that are not valid JSON at all (poison messages)
//   - marks a few messages simulate_failure so the retry + dead-letter path is exercised
//
// The API controls it through the stream_control table: Start/Stop buttons in the UI
// write a 'command' row; the producer polls it and writes its 'progress' row.
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';
import { appClient, queryRows, waitForClickHouse } from '../lib/clickhouse.js';
import { config } from '../lib/config.js';
import { queueUrl, sleep, sqs, type StreamMessage } from '../lib/sqs.js';
import { readControl, writeControl } from '../lib/stream.js';
import type { RawRow } from '../lib/rules.js';

const STAGING_COLUMNS = [
  'VendorID', 'tpep_pickup_datetime', 'tpep_dropoff_datetime', 'passenger_count', 'trip_distance', 'RatecodeID',
  'PULocationID', 'DOLocationID', 'payment_type', 'fare_amount', 'tip_amount', 'tolls_amount', 'total_amount',
  'congestion_surcharge', 'Airport_fee', 'cbd_congestion_fee',
];
const FETCH = 5_000;

// Deterministic pseudo-random so a replay produces the same duplicates and bad rows.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const CORRUPTIONS: Array<(r: RawRow) => RawRow> = [
  (r) => ({ ...r, fare_amount: -Math.abs(Number(r.fare_amount) || 5) }),
  (r) => ({ ...r, trip_distance: 0 }),
  (r) => ({ ...r, tpep_pickup_datetime: '2031-02-30 25:61:00' }),
  (r) => ({ ...r, tpep_dropoff_datetime: r.tpep_pickup_datetime, tpep_pickup_datetime: r.tpep_dropoff_datetime }),
  (r) => { const c = { ...r }; delete c.total_amount; return c; },
  (r) => ({ ...r, PULocationID: 'Manhattan' }),
  (r) => ({ ...r, VendorID: null }),
  (r) => ({ ...r, trip_distance: 'four miles' }),
];

async function main() {
  const ch = appClient();
  await waitForClickHouse(ch, 'producer');
  const url = await queueUrl(config.sqs.queueName);
  const [{ n }] = await queryRows<{ n: string }>(ch, 'SELECT max(seq) AS n FROM staging_raw');
  const lastSeq = Number(n);
  console.log(`[producer] ready, staging ends at seq ${lastSeq.toLocaleString()}`);

  let buffer: RawRow[] = [];
  let bufferFrom = 0;
  let runId = 0;

  for (;;) {
    const { command, progress } = await readControl(ch);
    if (!command || !progress) { await sleep(2000); continue; }
    if (!command.running) {
      if (progress.running) await writeControl(ch, { ...progress, running: 0 });
      await sleep(1000);
      continue;
    }

    // A run: from progress.next_seq until stop_at_seq, the data end, or a Stop command.
    const stopAt = command.stop_at_seq > 0 ? Math.min(command.stop_at_seq, lastSeq) : lastSeq;
    let seq = progress.next_seq;
    if (seq > stopAt) {
      console.log('[producer] nothing left to stream');
      await writeControl(ch, { name: 'command', running: 0, rows_per_sec: command.rows_per_sec, next_seq: 0, stop_at_seq: 0 });
      await writeControl(ch, { ...progress, running: 0 });
      continue;
    }
    runId++;
    const random = rng(runId * 7919 + seq);
    const rowsPerSec = command.rows_per_sec || config.stream.rowsPerSec;
    const perMessage = config.stream.rowsPerMessage;
    console.log(`[producer] run ${runId}: seq ${seq.toLocaleString()} → ${stopAt.toLocaleString()} at ${rowsPerSec} rows/s`);
    await writeControl(ch, { ...progress, running: 1, rows_per_sec: rowsPerSec, next_seq: seq, stop_at_seq: stopAt });

    let sentRows = 0;
    let lastCheck = Date.now();
    const started = Date.now();
    let stopped = false;

    while (seq <= stopAt && !stopped) {
      // Refill the buffer from staging.
      if (buffer.length === 0 || seq < bufferFrom || seq >= bufferFrom + buffer.length) {
        buffer = await queryRows<RawRow>(
          ch,
          `SELECT ${STAGING_COLUMNS.join(', ')} FROM staging_raw WHERE seq >= {from:UInt64} ORDER BY seq LIMIT {n:UInt32}
           SETTINGS output_format_json_quote_64bit_integers = 0`,
          { from: seq, n: FETCH },
        );
        bufferFrom = seq;
        if (buffer.length === 0) break;
      }

      // Build up to 10 messages (the SendMessageBatch limit).
      const entries: { Id: string; MessageBody: string }[] = [];
      let batchRows = 0;
      while (entries.length < 10 && seq <= stopAt) {
        const start = seq - bufferFrom;
        if (start >= buffer.length) break;
        const slice = buffer.slice(start, start + perMessage).map((r) => ({ ...r }));
        const seqFrom = seq;
        const seqTo = seq + slice.length - 1;
        seq = seqTo + 1;

        for (let i = 0; i < slice.length; i++) {
          if (random() < config.stream.badRowRate) {
            slice[i] = CORRUPTIONS[Math.floor(random() * CORRUPTIONS.length)](slice[i]);
          }
        }
        const msg: StreamMessage = { batch_id: randomUUID(), seq_from: seqFrom, seq_to: seqTo, rows: slice };
        if (random() < config.stream.failureTestRate) msg.simulate_failure = true;

        let body = JSON.stringify(msg);
        if (random() < config.stream.poisonMessageRate) body = body.slice(0, Math.floor(body.length / 2)); // broken JSON
        entries.push({ Id: `m${entries.length}`, MessageBody: body });
        batchRows += slice.length;

        // Duplicate event: the same message, sent again with a different SQS id.
        if (entries.length < 10 && random() < config.stream.duplicateRate) {
          entries.push({ Id: `m${entries.length}`, MessageBody: body });
        }
      }
      if (entries.length === 0) break;

      const out = await sqs.send(new SendMessageBatchCommand({ QueueUrl: url, Entries: entries }));
      if (out.Failed?.length) console.warn('[producer] some messages were not accepted:', out.Failed);
      sentRows += batchRows;

      // Pace to rows/sec and pick up Stop commands once a second.
      const expectedMs = (sentRows / rowsPerSec) * 1000;
      const aheadMs = expectedMs - (Date.now() - started);
      if (aheadMs > 0) await sleep(Math.min(aheadMs, 1000));
      if (Date.now() - lastCheck > 1000) {
        lastCheck = Date.now();
        await writeControl(ch, { name: 'progress', running: 1, rows_per_sec: rowsPerSec, next_seq: seq, stop_at_seq: stopAt });
        const { command: c } = await readControl(ch);
        if (!c?.running) stopped = true;
      }
    }

    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[producer] run ${runId} ${stopped ? 'stopped' : 'finished'}: ${sentRows.toLocaleString()} rows in ${secs}s, next seq ${seq.toLocaleString()}`);
    await writeControl(ch, { name: 'progress', running: 0, rows_per_sec: rowsPerSec, next_seq: seq, stop_at_seq: stopAt });
    if (!stopped) await writeControl(ch, { name: 'command', running: 0, rows_per_sec: rowsPerSec, next_seq: 0, stop_at_seq: 0 });
  }
}

main().catch((err) => {
  console.error('[producer] fatal:', err);
  process.exit(1);
});
