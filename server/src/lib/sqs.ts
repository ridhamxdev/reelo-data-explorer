import { SQSClient, GetQueueUrlCommand, GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { config } from './config.js';

// Standard AWS SDK v3 client. Locally SQS_ENDPOINT points at ElasticMQ; on AWS leave it unset
// and the SDK uses the normal endpoint and credential chain. No other code changes.
export const sqs = new SQSClient({
  region: config.sqs.region,
  ...(config.sqs.endpoint ? { endpoint: config.sqs.endpoint } : {}),
  maxAttempts: 5, // the SDK's own retry with backoff for network-level errors
});

const urlCache = new Map<string, string>();

export async function queueUrl(name: string): Promise<string> {
  const cached = urlCache.get(name);
  if (cached) return cached;
  for (let attempt = 1; ; attempt++) {
    try {
      const out = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
      if (!out.QueueUrl) throw new Error(`No URL for queue ${name}`);
      urlCache.set(name, out.QueueUrl);
      return out.QueueUrl;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`[sqs] waiting for queue ${name} (attempt ${attempt}): ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

export async function queueDepth(name: string): Promise<{ visible: number; inFlight: number; delayed: number }> {
  const url = await queueUrl(name);
  const out = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed'],
    }),
  );
  const a = out.Attributes ?? {};
  return {
    visible: Number(a.ApproximateNumberOfMessages ?? 0),
    inFlight: Number(a.ApproximateNumberOfMessagesNotVisible ?? 0),
    delayed: Number(a.ApproximateNumberOfMessagesDelayed ?? 0),
  };
}

// Body of every message on the ingest queue.
export interface StreamMessage {
  batch_id: string;
  seq_from: number;
  seq_to: number;
  rows: Record<string, unknown>[];
  // Set by the producer on a tiny share of messages to prove the retry + dead-letter path.
  // The worker treats it as a downstream failure that never recovers.
  simulate_failure?: boolean;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
