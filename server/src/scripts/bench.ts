// Measures the "optimize one query" part of the assignment and writes docs/benchmark.md.
//
// Two optimizations are measured, both on Q2 (top pickup zones by revenue):
//   A. Table design: the same query on a copy of trips sorted only by trip_id with no
//      partitioning ("naive"), versus the real table (partitioned by day, sorted by
//      pickup_date, pu_location_id, trip_id), for a one-week date range.
//   B. Pre-aggregation: the whole-month query on trips FINAL versus the refreshable
//      materialized view zone_daily_mv that is rebuilt every minute from de-duplicated data.
//
// Numbers come from system.query_log (query_duration_ms, read_rows, read_bytes, memory),
// each query run 5 times after a cache drop, median reported.
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { appClient, queryRows, waitForClickHouse } from '../lib/clickhouse.js';

const ch = appClient();
const RUNS = 5;

interface Stat { ms: number; rows: number; bytes: number; memory: number }

async function measure(sql: string): Promise<Stat> {
  const stats: Stat[] = [];
  for (let i = 0; i < RUNS; i++) {
    await ch.command({ query: 'SYSTEM DROP MARK CACHE' }).catch(() => undefined);
    await ch.command({ query: 'SYSTEM DROP UNCOMPRESSED CACHE' }).catch(() => undefined);
    const id = randomUUID();
    const rs = await ch.query({ query: sql, format: 'JSONEachRow', query_id: id });
    await rs.json();
    await ch.command({ query: 'SYSTEM FLUSH LOGS' });
    const [row] = await queryRows<{ ms: string; rows: string; bytes: string; memory: string }>(
      ch,
      `SELECT query_duration_ms AS ms, read_rows AS rows, read_bytes AS bytes, memory_usage AS memory
       FROM system.query_log WHERE query_id = {id:String} AND type = 'QueryFinish' ORDER BY event_time_microseconds DESC LIMIT 1`,
      { id },
    );
    stats.push({ ms: +row.ms, rows: +row.rows, bytes: +row.bytes, memory: +row.memory });
  }
  const med = (k: keyof Stat) => [...stats].sort((a, b) => a[k] - b[k])[Math.floor(RUNS / 2)][k];
  return { ms: med('ms'), rows: med('rows'), bytes: med('bytes'), memory: med('memory') };
}

const fmtBytes = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e3).toFixed(0)} KB`);
const row = (label: string, s: Stat) => `| ${label} | ${s.ms} ms | ${s.rows.toLocaleString()} | ${fmtBytes(s.bytes)} | ${fmtBytes(s.memory)} |`;

async function main() {
  await waitForClickHouse(ch, 'bench');

  // A copy with a deliberately poor table design for the before/after comparison.
  await ch.command({ query: 'DROP TABLE IF EXISTS trips_naive' });
  await ch.command({
    query: `CREATE TABLE trips_naive ENGINE = ReplacingMergeTree ORDER BY trip_id
            AS SELECT * EXCEPT pickup_date FROM trips`,
  });
  await ch.command({ query: 'SYSTEM REFRESH VIEW zone_daily_mv' });
  await ch.command({ query: 'SYSTEM WAIT VIEW zone_daily_mv' }).catch(() => undefined);
  const [{ n }] = await queryRows<{ n: string }>(ch, 'SELECT count() AS n FROM trips FINAL');
  const [{ d }] = await queryRows<{ d: string }>(ch, 'SELECT min(pickup_date) AS d FROM trips');
  const weekStart = d;
  const weekEnd = new Date(new Date(d).getTime() + 6 * 86400_000).toISOString().slice(0, 10);

  const weekSql = (table: string) => `
    SELECT z.zone AS pickup_zone, count() AS trips, round(sum(t.total_amount)) AS revenue_usd
    FROM ${table} AS t FINAL LEFT JOIN zones AS z ON z.location_id = t.pu_location_id
    WHERE t.pickup_at >= toDateTime('${weekStart} 00:00:00') AND t.pickup_at < toDateTime('${weekEnd} 00:00:00') + INTERVAL 1 DAY
    GROUP BY pickup_zone ORDER BY revenue_usd DESC LIMIT 10`;
  const monthSql = `
    SELECT z.zone AS pickup_zone, count() AS trips, round(sum(t.total_amount)) AS revenue_usd
    FROM trips AS t FINAL LEFT JOIN zones AS z ON z.location_id = t.pu_location_id
    GROUP BY pickup_zone ORDER BY revenue_usd DESC LIMIT 10`;
  const rollupSql = `
    SELECT z.zone AS pickup_zone, sum(m.trips) AS trips, round(sum(m.revenue)) AS revenue_usd
    FROM zone_daily_mv AS m LEFT JOIN zones AS z ON z.location_id = m.pu_location_id
    GROUP BY pickup_zone ORDER BY revenue_usd DESC LIMIT 10`;

  console.log('measuring A: table design (one-week range)');
  const naiveWeek = await measure(weekSql('trips_naive'));
  const realWeek = await measure(weekSql('trips'));
  console.log('measuring B: pre-aggregation (whole month)');
  const monthFull = await measure(monthSql);
  const monthRollup = await measure(rollupSql);
  await ch.command({ query: 'DROP TABLE IF EXISTS trips_naive' });

  const speed = (a: Stat, b: Stat) => (a.ms / Math.max(b.ms, 1)).toFixed(1);
  const rowsCut = (a: Stat, b: Stat) => (a.rows / Math.max(b.rows, 1)).toFixed(0);

  const md = `# Query optimization: Q2, top pickup zones by revenue

Measured on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC against ${Number(n).toLocaleString()} de-duplicated trips.
Each query ran ${RUNS} times after dropping the mark and uncompressed caches; the median is shown.
Numbers come from \`system.query_log\` (\`query_duration_ms\`, \`read_rows\`, \`read_bytes\`, \`memory_usage\`).

## A. Table design: sort key + partitioning (one-week range, ${weekStart} to ${weekEnd})

| Table | Time | Rows read | Bytes read | Peak memory |
|---|---|---|---|---|
${row('Before: ORDER BY trip_id, no partitions', naiveWeek)}
${row('After: PARTITION BY day, ORDER BY (pickup_date, pu_location_id, trip_id)', realWeek)}

Result: **${speed(naiveWeek, realWeek)}x faster, ${rowsCut(naiveWeek, realWeek)}x fewer rows read.**
What helped: with the date in the partition key and first in the sort key, ClickHouse skips every
part and granule outside the week instead of scanning the whole month. The naive table has no way
to know where the week's rows are, so it reads everything.

## B. Pre-aggregation: refreshable materialized view (whole month)

| Source | Time | Rows read | Bytes read | Peak memory |
|---|---|---|---|---|
${row('Before: trips FINAL (full scan + dedup merge)', monthFull)}
${row('After: zone_daily_mv (daily totals per zone, refreshed every minute)', monthRollup)}

Result: **${speed(monthFull, monthRollup)}x faster, ${rowsCut(monthFull, monthRollup)}x fewer rows read.**
What helped: the rollup has one row per (day, pickup zone), about 31 x 265 rows instead of millions.
It is a *refreshable* materialized view rebuilt from \`trips FINAL\`, not an insert-triggered one: an
insert-triggered view would add replayed duplicate rows to the totals before ReplacingMergeTree
removes them. The trade-off is that the rollup is up to one minute behind the live data, which the
API states next to any answer that uses it.

## Honest notes

- \`FINAL\` costs a merge-at-read on every query. At this size it is affordable; at 100x it is not,
  which is why pre-aggregation and periodic \`OPTIMIZE ... FINAL\` matter more as data grows.
- The one-week query is the common shape for dashboards ("last 7 days"); the whole-month query is
  the worst case for the raw table.
`;
  const out = new URL('../../../docs/benchmark.md', import.meta.url).pathname;
  await writeFile(process.env.BENCH_OUT ?? out, md);
  console.log(md);
  await ch.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
