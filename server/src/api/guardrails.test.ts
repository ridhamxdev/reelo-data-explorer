import { describe, expect, it } from 'vitest';
import { checkSql } from './guardrails.js';

const ok = (sql: string) => expect(checkSql(sql)).toMatchObject({ ok: true });
const blocked = (sql: string, reason: RegExp) => {
  const r = checkSql(sql);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.reason).toMatch(reason);
};

describe('guardrails', () => {
  it('allows plain selects on the exposed view', () => {
    ok('SELECT pickup_hour, avg(fare_amount) FROM trips_clean GROUP BY pickup_hour ORDER BY pickup_hour');
    ok('SELECT pickup_zone, count() AS trips FROM rde.trips_clean GROUP BY pickup_zone ORDER BY trips DESC LIMIT 10');
    ok('WITH daily AS (SELECT pickup_date, count() c FROM trips_clean GROUP BY pickup_date) SELECT * FROM daily ORDER BY pickup_date');
    ok('SELECT * FROM (SELECT pickup_zone FROM trips_clean) AS sub LIMIT 5');
  });

  it('keeps a small LIMIT and wraps everything else', () => {
    const r = checkSql('SELECT pickup_zone FROM trips_clean LIMIT 10');
    expect(r).toMatchObject({ ok: true, sql: 'SELECT pickup_zone FROM trips_clean LIMIT 10' });
    const w = checkSql('SELECT pickup_zone FROM trips_clean');
    expect(w.ok && w.sql.endsWith('LIMIT 1000')).toBe(true);
    const big = checkSql('SELECT pickup_zone FROM trips_clean LIMIT 50000');
    expect(big.ok && big.sql.startsWith('SELECT * FROM (')).toBe(true);
  });

  it('blocks anything that is not a single SELECT', () => {
    blocked('DROP TABLE trips_clean', /only SELECT/);
    blocked('INSERT INTO trips_clean SELECT 1', /only SELECT/);
    blocked('SELECT 1 FROM trips_clean; DROP TABLE trips', /one statement/);
    blocked('SELECT 1 FROM trips_clean -- comment', /comments/);
    blocked('SELECT count() FROM trips_clean SETTINGS max_execution_time=0', /SETTINGS/);
    blocked('SELECT * FROM trips_clean INTO OUTFILE \'/tmp/x\'', /INTO/);
    blocked('SELECT * FROM trips_clean FORMAT CSV', /FORMAT/);
  });

  it('blocks other tables, schemas and table functions', () => {
    blocked('SELECT * FROM trips', /not available/);
    blocked('SELECT * FROM rde.staging_raw', /not available/);
    blocked('SELECT name FROM system.users', /SYSTEM/);
    blocked('SELECT * FROM information_schema.tables', /information_schema/);
    blocked('SELECT * FROM trips_clean t JOIN zones z ON 1=1', /not available/);
    blocked('SELECT * FROM url(\'http://x\', CSV)', /url\(\)/);
    blocked('SELECT * FROM numbers(10)', /numbers\(\)/);
    blocked('SELECT 1', /must read from/);
  });

  it('does not false-positive on ORDER BY ... DESC or OFFSET', () => {
    ok('SELECT pickup_zone, count() c FROM trips_clean GROUP BY 1 ORDER BY c DESC LIMIT 5');
    ok('SELECT pickup_zone FROM trips_clean ORDER BY pickup_zone LIMIT 10 OFFSET 5');
  });
});
