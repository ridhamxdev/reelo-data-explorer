// Inspect or re-drive the dead-letter queue.
//   npm run dlq            list messages in the DLQ (does not remove them)
//   npm run dlq -- redrive move every DLQ message back onto the main queue
import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { config } from '../lib/config.js';
import { queueDepth, queueUrl, sqs } from '../lib/sqs.js';

const redrive = process.argv.includes('redrive');

async function main() {
  const dlq = await queueUrl(config.sqs.dlqName);
  const main = await queueUrl(config.sqs.queueName);
  console.log('DLQ depth:', await queueDepth(config.sqs.dlqName));
  let moved = 0;
  for (;;) {
    const out = await sqs.send(new ReceiveMessageCommand({ QueueUrl: dlq, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 20, MessageSystemAttributeNames: ['ApproximateReceiveCount'] }));
    if (!out.Messages?.length) break;
    for (const m of out.Messages) {
      const preview = (m.Body ?? '').slice(0, 120).replace(/\s+/g, ' ');
      console.log(`- ${m.MessageId} receives=${m.Attributes?.ApproximateReceiveCount} ${preview}...`);
      if (redrive) {
        // Strip the simulate_failure flag so the batch can succeed this time.
        let body = m.Body ?? '';
        try { const j = JSON.parse(body); delete j.simulate_failure; body = JSON.stringify(j); } catch { /* keep as is */ }
        await sqs.send(new SendMessageCommand({ QueueUrl: main, MessageBody: body }));
        await sqs.send(new DeleteMessageCommand({ QueueUrl: dlq, ReceiptHandle: m.ReceiptHandle }));
        moved++;
      }
    }
    if (!redrive) break; // listing: one page is enough
  }
  if (redrive) console.log(`re-drove ${moved} messages`);
}

main().catch((e) => { console.error(e); process.exit(1); });
