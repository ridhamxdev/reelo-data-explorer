// One-shot setup, run by the `init` service before anything else starts.
// Safe to run again: every step checks whether it already happened.
//   1. create tables, views and the rollup
//   2. copy the Parquet file into staging (in pickup-time order) and load zone names
//   3. initial load: the first INITIAL_ROWS rows go through the same validateRow() as the stream
//   4. point the stream at the first row after the initial load
import { readFile } from 'node:fs/promises';
import { appClient, queryRows, waitForClickHouse } from '../lib/clickhouse.js';
import { config } from '../lib/config.js';
import { splitRows, insertRejected, insertTrips } from '../lib/ingest.js';
import { readControl, writeControl } from '../lib/stream.js';
import type { RawRow } from '../lib/rules.js';

const SCHEMA_PATH = process.env.SCHEMA_PATH ?? new URL('../../../clickhouse/sql/schema.sql', import.meta.url).pathname;
const CHUNK = 100_000;

const STAGING_COLUMNS = [
  'VendorID', 'tpep_pickup_datetime', 'tpep_dropoff_datetime', 'passenger_count', 'trip_distance', 'RatecodeID',
  'PULocationID', 'DOLocationID', 'payment_type', 'fare_amount', 'tip_amount', 'tolls_amount', 'total_amount',
  'congestion_surcharge', 'Airport_fee', 'cbd_congestion_fee',
];

async function main() {
  // Admin client without a default database, so it can create `rde` itself.
  const admin = appClient({}, null);
  await waitForClickHouse(admin, 'init');
  await admin.command({ query: 'CREATE DATABASE IF NOT EXISTS rde' });
  await admin.close();
  const ch = appClient();

  // 1. Schema
  const sql = await readFile(SCHEMA_PATH, 'utf8');
  const statements = sql
    .split(/;\s*$/m)
    .map((s: string) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
  for (const statement of statements) await ch.command({ query: statement });
  console.log(`[init] schema ready (${statements.length} statements)`);

  // 2a. Staging
  const [{ n: stagingRows }] = await queryRows<{ n: string }>(ch, 'SELECT count() AS n FROM staging_raw');
  if (Number(stagingRows) === 0) {
    const source = process.env.DATA_LOCAL_FILE
      ? `file('${process.env.DATA_LOCAL_FILE}', Parquet)`
      : `url({url:String}, Parquet)`;
    console.log(`[init] loading Parquet into staging from ${process.env.DATA_LOCAL_FILE ?? config.data.parquetUrl}`);
    const t = Date.now();
    await ch.command({
      query: `INSERT INTO staging_raw
        SELECT row_number() OVER (ORDER BY tpep_pickup_datetime, tpep_dropoff_datetime, PULocationID, DOLocationID,
                                          total_amount, trip_distance, VendorID) AS seq,
               ${STAGING_COLUMNS.join(', ')}
        FROM ${source}`,
      query_params: { url: config.data.parquetUrl },
      clickhouse_settings: { max_memory_usage: '2500000000' } as never,
    });
    console.log(`[init] staging loaded in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }
  const [{ n: total }] = await queryRows<{ n: string }>(ch, 'SELECT count() AS n FROM staging_raw');
  console.log(`[init] staging has ${Number(total).toLocaleString()} rows`);

  // 2b. Zones
  const [{ n: zoneRows }] = await queryRows<{ n: string }>(ch, 'SELECT count() AS n FROM zones');
  if (Number(zoneRows) === 0) {
    const source = process.env.ZONES_LOCAL_FILE ? `file('${process.env.ZONES_LOCAL_FILE}', CSVWithNames)` : `url({url:String}, CSVWithNames)`;
    await ch.command({
      query: `INSERT INTO zones SELECT toUInt16(LocationID), Borough, Zone, service_zone FROM ${source}`,
      query_params: { url: config.data.zonesUrl },
    });
    console.log('[init] zones loaded');
  }

  // 3. Initial load, guarded by a marker so a crash half-way simply re-runs it.
  // Re-inserting rows that already made it in is harmless: trips de-duplicates on trip_id.
  const control = await readControl(ch);
  const initialRows = Math.min(config.data.initialRows, Number(total));
  if (!control.progress) {
    console.log(`[init] initial load of the first ${initialRows.toLocaleString()} rows`);
    const t = Date.now();
    let ok = 0;
    let bad = 0;
    for (let from = 1; from <= initialRows; from += CHUNK) {
      const to = Math.min(from + CHUNK - 1, initialRows);
      const rows = await queryRows<RawRow>(
        ch,
        `SELECT ${STAGING_COLUMNS.join(', ')} FROM staging_raw WHERE seq BETWEEN {from:UInt64} AND {to:UInt64} ORDER BY seq
         SETTINGS output_format_json_quote_64bit_integers = 0`,
        { from, to },
      );
      const { good, bad: rejected } = splitRows(rows, config.data.month, 'initial', `initial:${from}-${to}`);
      await insertTrips(ch, good);
      await insertRejected(ch, rejected);
      ok += good.length;
      bad += rejected.length;
      console.log(`[init]   rows ${from.toLocaleString()}-${to.toLocaleString()}: ${good.length} ok, ${rejected.length} rejected`);
    }
    await writeControl(ch, { name: 'progress', running: 0, rows_per_sec: config.stream.rowsPerSec, next_seq: initialRows + 1, stop_at_seq: 0 });
    await writeControl(ch, { name: 'command', running: 0, rows_per_sec: config.stream.rowsPerSec, next_seq: 0, stop_at_seq: 0 });
    console.log(`[init] initial load done in ${((Date.now() - t) / 1000).toFixed(1)}s: ${ok.toLocaleString()} trips, ${bad.toLocaleString()} rejected`);
  } else {
    console.log('[init] initial load already done, skipping');
  }

  // 4. Make sure the rollup has data before anyone benchmarks it.
  await ch.command({ query: 'SYSTEM REFRESH VIEW zone_daily_mv' }).catch(() => undefined);
  await ch.close();
  console.log('[init] done');
}

main().catch((err) => {
  console.error('[init] failed:', err);
  process.exit(1);
});
