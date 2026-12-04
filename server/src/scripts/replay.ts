// Replay a range of staging rows through the queue again, to show idempotency:
//   node dist/scripts/replay.js <from_seq> <to_seq> [rows_per_sec]
//   node dist/scripts/replay.js --resume <seq>      put the live-stream position back afterwards
// Trip count (SELECT count() FROM trips FINAL) stays the same after a replay, because every
// re-sent row has the same trip_id and ReplacingMergeTree keeps one copy.
import { appClient } from '../lib/clickhouse.js';
import { config } from '../lib/config.js';
import { readControl, writeControl } from '../lib/stream.js';

const args = process.argv.slice(2);
if (args[0] === '--resume') {
  // Put the stream position back (after a replay, so the live stream carries on with new rows).
  const ch0 = appClient();
  const { progress: p0 } = await readControl(ch0);
  await writeControl(ch0, { name: 'progress', running: 0, rows_per_sec: p0?.rows_per_sec ?? config.stream.rowsPerSec, next_seq: Number(args[1]), stop_at_seq: 0 });
  console.log(`[replay] stream position set to ${args[1]}`);
  await ch0.close();
  process.exit(0);
}
const [fromArg, toArg, rateArg] = args;
const from = Number(fromArg);
const to = Number(toArg);
const rate = Number(rateArg ?? config.stream.rowsPerSec);
if (!from || !to || to < from) {
  console.error('usage: replay <from_seq> <to_seq> [rows_per_sec]');
  process.exit(1);
}

const ch = appClient();
const { progress } = await readControl(ch);
if (progress?.running) {
  console.error('the stream is running; stop it first (POST /api/stream/stop)');
  process.exit(1);
}
const resumeAt = progress?.next_seq ?? 0;
await writeControl(ch, { name: 'progress', running: 0, rows_per_sec: rate, next_seq: from, stop_at_seq: to });
await writeControl(ch, { name: 'command', running: 1, rows_per_sec: rate, next_seq: 0, stop_at_seq: to });
console.log(`[replay] requested rows ${from}-${to} at ${rate} rows/s; the producer picks this up within 2s.`);
console.log(`[replay] when it finishes, the stream position goes back to ${resumeAt} with:`);
console.log(`  node dist/scripts/replay.js --resume ${resumeAt}`);
await ch.close();
