import { config } from '../lib/config.js';
import { EXPOSED_TABLE, MAX_ROWS } from './guardrails.js';

// Only the columns we expose. Kept short on purpose: the schema is sent with every question,
// so every line here costs tokens on every request (see the cost notes in the README).
export const SCHEMA_DOC = `Table ${EXPOSED_TABLE} (ClickHouse). One row per NYC yellow-taxi trip in ${config.data.month}. New rows keep arriving.
pickup_at DateTime, dropoff_at DateTime
pickup_date Date, pickup_hour UInt8 (0-23), pickup_weekday UInt8 (1=Monday..7=Sunday)
pickup_borough String, pickup_zone String, dropoff_borough String, dropoff_zone String
passenger_count Nullable(UInt8)
trip_distance_miles Float64, duration_minutes Float64
fare_amount Float64 (meter fare, USD), tip_amount Float64, total_amount Float64 (everything the rider paid)
payment_type String: 'Credit card' | 'Cash' | 'No charge' | 'Dispute' | 'Unknown'
ingested_at DateTime (when the row arrived in the database)`;

export const SQL_SYSTEM_PROMPT = `You turn a question about NYC taxi trips into ONE ClickHouse SELECT query, using the run_sql tool. If the question cannot be answered from the table, call cannot_answer instead.

${SCHEMA_DOC}

Rules:
- Read only from ${EXPOSED_TABLE}. No other tables, no table functions, no settings, no comments, one statement.
- ClickHouse syntax. Use count(), avg(), sum(), round(x, 2), toStartOfDay(pickup_at), toStartOfWeek(pickup_date), lagInFrame() OVER (ORDER BY ...) for day-over-day, groupArray(), quantile(0.5)(x). Use the ready-made columns pickup_hour / pickup_date / pickup_weekday instead of recomputing them.
- "Revenue" means sum(total_amount). "Fare" means fare_amount. Tips are only recorded for card payments; say so in cannot_answer if someone asks about cash tips.
- Always GROUP BY when aggregating, always ORDER BY, and always add LIMIT (at most ${MAX_ROWS}; use 10-50 for charts).
- Give readable column aliases (snake_case), e.g. avg_fare_usd, trips.
- Pick the chart: "line" for time series (hours, days), "bar" for categories (zones, boroughs, payment types), "table" when there are more than 3 numeric columns or the result is a single number.
- Questions about drivers, weather, individual people, other cities, other months, or the future cannot be answered: call cannot_answer with a one-sentence reason and, if possible, a related question that can be answered.`;

export const REPAIR_PROMPT = (sql: string, error: string) =>
  `The query failed in ClickHouse. Fix it and call run_sql again with the corrected query. Keep the same intent.\n\nQuery:\n${sql}\n\nError:\n${error.slice(0, 800)}`;

export const SUMMARY_SYSTEM_PROMPT = `You write a short, plain-English answer to a data question, using ONLY the numbers in the result rows you are given. Two to four sentences. Mention the most important figures with units (USD, miles, minutes, trips). If the rows were cut off at a limit, say the answer covers the top rows only. Never invent numbers that are not in the rows. Do not mention SQL. Write plain sentences only: no markdown, no bullet or numbered lists, no headings; name only the top few items, the chart shows the rest.`;

export const SUMMARY_USER_PROMPT = (question: string, columns: string[], rows: unknown[][], total: number, truncated: boolean) =>
  `Question: ${question}\n\nColumns: ${columns.join(', ')}\nRows (${rows.length} of ${total}${truncated ? ', truncated' : ''}):\n${rows.map((r) => JSON.stringify(r)).join('\n')}`;

export const EXAMPLE_QUESTIONS = [
  'What is the average fare and distance by hour of the day?',
  'Which 10 pickup zones make the most revenue?',
  'How did the daily number of trips change day over day?',
  'Which borough has the longest average trip duration?',
  'What share of trips are paid by cash versus card?',
  'When are the busiest hours at JFK Airport?',
  'How many trips arrived in the database in the last 10 minutes?',
];

export const TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'run_sql',
      description: `Run one read-only ClickHouse SELECT against ${EXPOSED_TABLE} and chart the result.`,
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'The SELECT query.' },
          title: { type: 'string', description: 'Short chart title, e.g. "Average fare by hour".' },
          chart: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['bar', 'line', 'table'] },
              x: { type: 'string', description: 'Column alias for the x axis / category.' },
              y: { type: 'array', items: { type: 'string' }, description: 'Numeric column aliases to plot.' },
            },
            required: ['type', 'x', 'y'],
          },
        },
        required: ['sql', 'title', 'chart'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'cannot_answer',
      description: 'Use when the question cannot be answered from the taxi trip table.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'One sentence saying what is missing.' },
          suggestion: { type: 'string', description: 'A related question that can be answered, if any.' },
        },
        required: ['reason'],
      },
    },
  },
];
