// All settings come from environment variables so the same image runs locally and on a server.

function str(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable ${name}`);
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${name} must be a number, got "${v}"`);
  return n;
}

export const config = {
  clickhouse: {
    url: str('CLICKHOUSE_URL', 'http://localhost:8123'),
    database: 'rde',
    appUser: str('CLICKHOUSE_APP_USER', 'app'),
    appPassword: str('CLICKHOUSE_APP_PASSWORD', 'app_password'),
    llmUser: str('CLICKHOUSE_LLM_USER', 'llm_reader'),
    llmPassword: str('CLICKHOUSE_LLM_PASSWORD', 'llm_password'),
  },
  sqs: {
    // Written as for real AWS: only the endpoint is local. Remove SQS_ENDPOINT to use AWS.
    endpoint: process.env.SQS_ENDPOINT || undefined,
    region: str('AWS_REGION', 'us-east-1'),
    queueName: str('SQS_QUEUE_NAME', 'trips-ingest'),
    dlqName: str('SQS_DLQ_NAME', 'trips-ingest-dlq'),
  },
  data: {
    parquetUrl: str('DATA_PARQUET_URL', 'https://d37ci6vzurychx.cloudfront.net/trip-data/yellow_tripdata_2026-01.parquet'),
    zonesUrl: str('DATA_ZONES_URL', 'https://d37ci6vzurychx.cloudfront.net/misc/taxi_zone_lookup.csv'),
    // Month the file covers, YYYY-MM. Trips with a pickup outside it are rejected.
    month: str('DATA_MONTH', '2026-01'),
    initialRows: num('INITIAL_ROWS', 2_500_000),
  },
  stream: {
    rowsPerSec: num('STREAM_ROWS_PER_SEC', 500),
    rowsPerMessage: num('STREAM_ROWS_PER_MESSAGE', 50),
    // How many rows one "Start stream" press replays before stopping by itself. 0 = until the data ends.
    maxRowsPerRun: num('STREAM_MAX_ROWS_PER_RUN', 0),
    duplicateRate: num('STREAM_DUPLICATE_RATE', 0.03),
    badRowRate: num('STREAM_BAD_ROW_RATE', 0.01),
    poisonMessageRate: num('STREAM_POISON_RATE', 0.002),
    failureTestRate: num('STREAM_FAILURE_TEST_RATE', 0.001),
  },
  worker: {
    visibilityTimeoutSec: num('WORKER_VISIBILITY_TIMEOUT_SEC', 30),
    maxBackoffSec: num('WORKER_MAX_BACKOFF_SEC', 60),
  },
  llm: {
    provider: str('LLM_PROVIDER', 'groq'),
    apiKey: process.env.LLM_API_KEY || '',
    baseUrl: process.env.LLM_BASE_URL || '',
    model: process.env.LLM_MODEL || '',
    timeoutMs: num('LLM_TIMEOUT_MS', 30_000),
  },
  api: {
    port: num('API_PORT', 3001),
    corsOrigin: str('CORS_ORIGIN', '*'),
    askRateLimitPerMin: num('ASK_RATE_LIMIT_PER_MIN', 10),
    sqlCacheTtlSec: num('SQL_CACHE_TTL_SEC', 600),
  },
};

export type Config = typeof config;
