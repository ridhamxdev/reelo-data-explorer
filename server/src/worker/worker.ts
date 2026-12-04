// Consumes the ingest queue and writes trips into ClickHouse.
//
// Reliability rules, in order of what happens to a message:
//   - Not valid JSON / not shaped like a batch: it can never succeed, so it is recorded in
//     rejected_rows and deleted from the queue at once. It does not go to the DLQ, because
//     retrying cannot fix it. (Both choices are defensible; this one keeps the DLQ for
//     "would succeed later" failures.)
//   - Bad rows inside a valid message: recorded in rejected_rows, good rows still inserted.
//     The stream never stops for a bad row.
//   - Insert fails (database down, simulate_failure): the message is NOT deleted. Its
//     visibility timeout is extended with exponential backoff (2s, 4s, 8s ... up to
//     WORKER_MAX_BACKOFF_SEC) so it comes back later. After maxReceiveCount receives, SQS's
//     redrive policy moves it to the dead-letter queue by itself.
//   - Idempotency: a duplicate message re-inserts the same rows; trips is a ReplacingMergeTree
//     keyed on trip_id, so they collapse to one row. Nothing is counted twice.
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, type Message } from '@aws-sdk/client-sqs';
import { appClient, waitForClickHouse } from '../lib/clickhouse.js';
import { config } from '../lib/config.js';
import { insertRejected, insertTrips, splitRows } from '../lib/ingest.js';
import { queueUrl, sleep, sqs, type StreamMessage } from '../lib/sqs.js';

const ch = appClient();

function parseMessage(body: string): { ok: true; msg: StreamMessage } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'malformed_json' };
  }
  const m = parsed as Partial<StreamMessage>;
  if (!m || typeof m !== 'object' || typeof m.batch_id !== 'string' || !Array.isArray(m.rows)) {
    return { ok: false, reason: 'bad_message_shape' };
  }
  return { ok: true, msg: m as StreamMessage };
}

async function log(entry: { message_id: string; batch_id: string; attempt: number; status: string; rows_ok: number; rows_bad: number; error: string }) {
  await ch.insert({ table: 'ingest_log', values: [entry], format: 'JSONEachRow' }).catch((e) => console.warn('[worker] could not write ingest_log:', (e as Error).message));
}

async function handle(url: string, m: Message): Promise<void> {
  const messageId = m.MessageId ?? 'unknown';
  const attempt = Number(m.Attributes?.ApproximateReceiveCount ?? 1);
  const body = m.Body ?? '';

  const parsed = parseMessage(body);
  if (!parsed.ok) {
    await insertRejected(ch, [{ source: 'stream', message_id: messageId, reason: parsed.reason, raw: body.slice(0, 2000) }]);
    await log({ message_id: messageId, batch_id: '', attempt, status: 'rejected_message', rows_ok: 0, rows_bad: 1, error: parsed.reason });
    await sqs.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: m.ReceiptHandle }));
    console.warn(`[worker] rejected message ${messageId}: ${parsed.reason}`);
    return;
  }

  const { msg } = parsed;
  const { good, bad } = splitRows(msg.rows, config.data.month, 'stream', messageId);

  try {
    if (msg.simulate_failure) throw new Error('simulated downstream failure (poison batch for DLQ test)');
    await insertTrips(ch, good);
    await insertRejected(ch, bad);
    await sqs.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: m.ReceiptHandle }));
    await log({ message_id: messageId, batch_id: msg.batch_id, attempt, status: 'ok', rows_ok: good.length, rows_bad: bad.length, error: '' });
    if (bad.length) console.log(`[worker] batch ${msg.batch_id.slice(0, 8)}: ${good.length} ok, ${bad.length} rejected`);
  } catch (err) {
    // Leave the message on the queue; make it reappear after a backoff that grows with each attempt.
    const backoff = Math.min(config.worker.maxBackoffSec, 2 ** attempt);
    await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: url, ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: backoff })).catch(() => undefined);
    await log({ message_id: messageId, batch_id: msg.batch_id, attempt, status: 'retry', rows_ok: 0, rows_bad: 0, error: String((err as Error).message).slice(0, 500) });
    console.warn(`[worker] batch ${msg.batch_id.slice(0, 8)} attempt ${attempt} failed, retry in ${backoff}s: ${(err as Error).message}`);
  }
}

async function main() {
  await waitForClickHouse(ch, 'worker');
  const url = await queueUrl(config.sqs.queueName);
  console.log('[worker] consuming', config.sqs.queueName);
  for (;;) {
    let out;
    try {
      out = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: url,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 10, // long polling
          VisibilityTimeout: config.worker.visibilityTimeoutSec,
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }),
      );
    } catch (err) {
      console.warn('[worker] receive failed, retrying:', (err as Error).message);
      await sleep(2000);
      continue;
    }
    for (const m of out.Messages ?? []) {
      await handle(url, m);
    }
  }
}

main().catch((err) => {
  console.error('[worker] fatal:', err);
  process.exit(1);
});
