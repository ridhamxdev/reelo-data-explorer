# Query optimization: Q2, top pickup zones by revenue

Measured on 2026-12-04 18:17 UTC against 2,455,804 de-duplicated trips.
Each query ran 5 times after dropping the mark and uncompressed caches; the median is shown.
Numbers come from `system.query_log` (`query_duration_ms`, `read_rows`, `read_bytes`, `memory_usage`).

## A. Table design: sort key + partitioning (one-week range, 2026-01-01 to 2026-01-07)

| Table | Time | Rows read | Bytes read | Peak memory |
|---|---|---|---|---|
| Before: ORDER BY trip_id, no partitions | 115 ms | 2,480,645 | 54.6 MB | 33.5 MB |
| After: PARTITION BY day, ORDER BY (pickup_date, pu_location_id, trip_id) | 66 ms | 817,822 | 19.6 MB | 29.2 MB |

Result: **1.7x faster, 3x fewer rows read.**
What helped: with the date in the partition key and first in the sort key, ClickHouse skips every
part and granule outside the week instead of scanning the whole month. The naive table has no way
to know where the week's rows are, so it reads everything.

## B. Pre-aggregation: refreshable materialized view (whole month)

| Source | Time | Rows read | Bytes read | Peak memory |
|---|---|---|---|---|
| Before: trips FINAL (full scan + dedup merge) | 259 ms | 2,865,335 | 57.3 MB | 310.0 MB |
| After: zone_daily_mv (daily totals per zone, refreshed every minute) | 6 ms | 5,581 | 103 KB | 6.5 MB |

Result: **43.2x faster, 513x fewer rows read.**
What helped: the rollup has one row per (day, pickup zone), about 31 x 265 rows instead of millions.
It is a *refreshable* materialized view rebuilt from `trips FINAL`, not an insert-triggered one: an
insert-triggered view would add replayed duplicate rows to the totals before ReplacingMergeTree
removes them. The trade-off is that the rollup is up to one minute behind the live data, which the
API states next to any answer that uses it.

## Honest notes

- `FINAL` costs a merge-at-read on every query. At this size it is affordable; at 100x it is not,
  which is why pre-aggregation and periodic `OPTIMIZE ... FINAL` matter more as data grows.
- The one-week query is the common shape for dashboards ("last 7 days"); the whole-month query is
  the worst case for the raw table.
