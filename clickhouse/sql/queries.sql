-- The three required queries, written against the de-duplicated data (FINAL).
-- Run with: docker compose exec clickhouse clickhouse-client --user app --password app_password --multiquery < clickhouse/sql/queries.sql

-- Q1. Average trip distance and fare by hour of day
SELECT
    toHour(pickup_at)            AS hour_of_day,
    count()                      AS trips,
    round(avg(trip_distance), 2) AS avg_distance_miles,
    round(avg(fare_amount), 2)   AS avg_fare_usd
FROM rde.trips FINAL
GROUP BY hour_of_day
ORDER BY hour_of_day;

-- Q2. Top 10 pickup zones by total revenue
SELECT
    z.zone                      AS pickup_zone,
    z.borough                   AS borough,
    count()                     AS trips,
    round(sum(t.total_amount))  AS revenue_usd
FROM rde.trips AS t FINAL
LEFT JOIN rde.zones AS z ON z.location_id = t.pu_location_id
GROUP BY pickup_zone, borough
ORDER BY revenue_usd DESC
LIMIT 10;

-- Q3. Day-over-day trip count and percentage change
SELECT
    pickup_date,
    trips,
    lagInFrame(trips) OVER (ORDER BY pickup_date ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous_day,
    if(previous_day = 0, NULL, round((trips - previous_day) / previous_day * 100, 1)) AS pct_change
FROM
(
    SELECT pickup_date, count() AS trips
    FROM rde.trips FINAL
    GROUP BY pickup_date
)
ORDER BY pickup_date;
