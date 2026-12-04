-- Schema for Data Explorer. Run by the `init` service on every start; every statement is idempotent.

CREATE DATABASE IF NOT EXISTS rde;

-- Raw copy of the Parquet file, in pickup-time order. `seq` decides which rows are
-- part of the initial load and which ones the producer replays as a live stream.
CREATE TABLE IF NOT EXISTS rde.staging_raw
(
    seq                     UInt64,
    VendorID                Nullable(Int32),
    tpep_pickup_datetime    Nullable(DateTime64(6)),
    tpep_dropoff_datetime   Nullable(DateTime64(6)),
    passenger_count         Nullable(Int64),
    trip_distance           Nullable(Float64),
    RatecodeID              Nullable(Int64),
    PULocationID            Nullable(Int32),
    DOLocationID            Nullable(Int32),
    payment_type            Nullable(Int64),
    fare_amount             Nullable(Float64),
    tip_amount              Nullable(Float64),
    tolls_amount            Nullable(Float64),
    total_amount            Nullable(Float64),
    congestion_surcharge    Nullable(Float64),
    Airport_fee             Nullable(Float64),
    cbd_congestion_fee      Nullable(Float64)
)
ENGINE = MergeTree
ORDER BY seq;

CREATE TABLE IF NOT EXISTS rde.zones
(
    location_id  UInt16,
    borough      LowCardinality(String),
    zone         String,
    service_zone LowCardinality(String)
)
ENGINE = MergeTree
ORDER BY location_id;

-- Clean trips. Idempotency: trip_id is a hash of the fields that identify a trip
-- (no two source rows share them), and it is the last column of the sorting key.
-- ReplacingMergeTree keeps one row per sorting key; queries read with FINAL so a
-- duplicate is never counted, even before the background merge removes it.
CREATE TABLE IF NOT EXISTS rde.trips
(
    trip_id               UInt64 DEFAULT cityHash64(vendor_id, pickup_at, dropoff_at, pu_location_id, do_location_id, trip_distance, fare_amount, total_amount, payment_type),
    vendor_id             UInt8,
    pickup_at             DateTime,
    dropoff_at            DateTime,
    pickup_date           Date MATERIALIZED toDate(pickup_at),
    passenger_count       Nullable(UInt8),
    trip_distance         Float64,
    ratecode_id           Nullable(UInt8),
    pu_location_id        UInt16,
    do_location_id        UInt16,
    payment_type          UInt8,
    fare_amount           Float64,
    tip_amount            Float64,
    tolls_amount          Float64,
    total_amount          Float64,
    congestion_surcharge  Nullable(Float64),
    airport_fee           Nullable(Float64),
    cbd_congestion_fee    Nullable(Float64),
    source                LowCardinality(String),
    ingested_at           DateTime64(3) DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMMDD(pickup_at)
ORDER BY (pickup_date, pu_location_id, trip_id)
SETTINGS non_replicated_deduplication_window = 1000;

-- Rows the worker or the initial load refused, with the reason. The stream never stops for them.
CREATE TABLE IF NOT EXISTS rde.rejected_rows
(
    rejected_at  DateTime64(3) DEFAULT now64(3),
    source       LowCardinality(String),
    message_id   String,
    reason       LowCardinality(String),
    raw          String
)
ENGINE = MergeTree
ORDER BY rejected_at
TTL toDateTime(rejected_at) + INTERVAL 30 DAY;

-- One row per queue message the worker handled (success or failed attempt).
CREATE TABLE IF NOT EXISTS rde.ingest_log
(
    at          DateTime64(3) DEFAULT now64(3),
    message_id  String,
    batch_id    String,
    attempt     UInt16,
    status      LowCardinality(String),   -- ok | retry | rejected_message
    rows_ok     UInt32,
    rows_bad    UInt32,
    error       String
)
ENGINE = MergeTree
ORDER BY at
TTL toDateTime(at) + INTERVAL 30 DAY;

-- Stream on/off switch and progress, shared by the API (writes) and the producer (reads).
CREATE TABLE IF NOT EXISTS rde.stream_control
(
    name        LowCardinality(String),
    running     UInt8,
    rows_per_sec UInt32,
    next_seq    UInt64,
    stop_at_seq UInt64,
    updated_at  DateTime64(3) DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY name;

-- Token usage per LLM call, used for the cost notes.
CREATE TABLE IF NOT EXISTS rde.llm_usage
(
    at                 DateTime64(3) DEFAULT now64(3),
    request_id         String,
    provider           LowCardinality(String),
    model              LowCardinality(String),
    step               LowCardinality(String),  -- generate_sql | repair_sql | summary
    prompt_tokens      UInt32,
    completion_tokens  UInt32,
    cache_hit          UInt8,
    latency_ms         UInt32,
    outcome            LowCardinality(String)
)
ENGINE = MergeTree
ORDER BY at;

-- The only object the LLM's database user can read: friendly column names, zone names
-- already joined, duplicates removed (FINAL). SQL SECURITY DEFINER means llm_reader
-- needs SELECT on this view only, not on the tables behind it.
CREATE OR REPLACE VIEW rde.trips_clean
DEFINER = app SQL SECURITY DEFINER
AS
SELECT
    t.pickup_at                                   AS pickup_at,
    t.dropoff_at                                  AS dropoff_at,
    t.pickup_date                                 AS pickup_date,
    toHour(t.pickup_at)                           AS pickup_hour,
    toDayOfWeek(t.pickup_at)                      AS pickup_weekday,
    pz.borough                                    AS pickup_borough,
    pz.zone                                       AS pickup_zone,
    dz.borough                                    AS dropoff_borough,
    dz.zone                                       AS dropoff_zone,
    t.passenger_count                             AS passenger_count,
    t.trip_distance                               AS trip_distance_miles,
    round(dateDiff('second', t.pickup_at, t.dropoff_at) / 60, 1) AS duration_minutes,
    t.fare_amount                                 AS fare_amount,
    t.tip_amount                                  AS tip_amount,
    t.total_amount                                AS total_amount,
    multiIf(t.payment_type = 1, 'Credit card', t.payment_type = 2, 'Cash',
            t.payment_type = 3, 'No charge',   t.payment_type = 4, 'Dispute',
            'Unknown')                            AS payment_type,
    t.ingested_at                                 AS ingested_at
FROM rde.trips AS t FINAL
LEFT JOIN rde.zones AS pz ON pz.location_id = t.pu_location_id
LEFT JOIN rde.zones AS dz ON dz.location_id = t.do_location_id;

-- Pre-aggregated daily totals per pickup zone, rebuilt every minute from the
-- de-duplicated data. A normal materialized view would count replayed duplicates
-- twice, because it fires on every insert before ReplacingMergeTree removes them.
CREATE MATERIALIZED VIEW IF NOT EXISTS rde.zone_daily_mv
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (pickup_date, pu_location_id)
AS
SELECT
    pickup_date,
    pu_location_id,
    count()              AS trips,
    sum(total_amount)    AS revenue,
    sum(trip_distance)   AS distance,
    sum(fare_amount)     AS fare
FROM rde.trips FINAL
GROUP BY pickup_date, pu_location_id;
