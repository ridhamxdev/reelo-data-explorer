// Validation and cleaning rules for one taxi trip.
//
// This is the ONLY place the rules live. The initial load and the stream worker both
// call validateRow(), so a row is judged the same way whichever path it arrives by.

export type RawRow = Record<string, unknown>;

// A row ready to insert into rde.trips. trip_id is not set here: ClickHouse computes it
// with a DEFAULT expression, so the hash is identical for both ingestion paths.
export interface TripRow {
  vendor_id: number;
  pickup_at: string;
  dropoff_at: string;
  passenger_count: number | null;
  trip_distance: number;
  ratecode_id: number | null;
  pu_location_id: number;
  do_location_id: number;
  payment_type: number;
  fare_amount: number;
  tip_amount: number;
  tolls_amount: number;
  total_amount: number;
  congestion_surcharge: number | null;
  airport_fee: number | null;
  cbd_congestion_fee: number | null;
  source: string;
}

export type ValidationResult = { ok: true; row: TripRow } | { ok: false; reason: string };

export const LIMITS = {
  maxDistanceMiles: 200,
  maxFare: 1000,
  maxTotal: 2000,
  maxDurationHours: 24,
  minLocationId: 1,
  maxLocationId: 265,
};

const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?$/;

function parseDateTime(v: unknown): { text: string; ms: number } | null {
  if (typeof v !== 'string') return null;
  const m = DATETIME_RE.exec(v.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  if (Number.isNaN(ms)) return null;
  // Reject impossible dates such as 2026-02-31 (Date.UTC would roll them over).
  const back = new Date(ms);
  if (back.getUTCDate() !== +d || back.getUTCMonth() !== +mo - 1) return null;
  return { text: `${y}-${mo}-${d} ${h}:${mi}:${s}`, ms };
}

function finite(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function intIn(v: unknown, min: number, max: number): number | null {
  const n = finite(v);
  if (n === null || !Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function optionalNumber(v: unknown): number | null | 'bad' {
  if (v === null || v === undefined) return null;
  const n = finite(v);
  return n === null ? 'bad' : n;
}

export function monthBounds(month: string): { startMs: number; endMs: number } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new Error(`DATA_MONTH must look like 2026-01, got ${month}`);
  const y = +m[1];
  const mo = +m[2];
  return { startMs: Date.UTC(y, mo - 1, 1), endMs: Date.UTC(y, mo, 1) };
}

export function validateRow(raw: RawRow, month: string, source: string): ValidationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not_an_object' };

  const vendor = intIn(raw.VendorID, 1, 255);
  if (vendor === null) return { ok: false, reason: 'bad_vendor' };

  const pickup = parseDateTime(raw.tpep_pickup_datetime);
  const dropoff = parseDateTime(raw.tpep_dropoff_datetime);
  if (!pickup || !dropoff) return { ok: false, reason: 'bad_datetime' };

  const { startMs, endMs } = monthBounds(month);
  if (pickup.ms < startMs || pickup.ms >= endMs) return { ok: false, reason: 'pickup_outside_month' };
  if (dropoff.ms < pickup.ms) return { ok: false, reason: 'dropoff_before_pickup' };
  if (dropoff.ms - pickup.ms > LIMITS.maxDurationHours * 3600_000) return { ok: false, reason: 'trip_too_long' };

  const distance = finite(raw.trip_distance);
  if (distance === null) return { ok: false, reason: 'bad_distance' };
  if (distance <= 0) return { ok: false, reason: 'zero_or_negative_distance' };
  if (distance > LIMITS.maxDistanceMiles) return { ok: false, reason: 'distance_too_large' };

  const pu = intIn(raw.PULocationID, LIMITS.minLocationId, LIMITS.maxLocationId);
  const dol = intIn(raw.DOLocationID, LIMITS.minLocationId, LIMITS.maxLocationId);
  if (pu === null || dol === null) return { ok: false, reason: 'bad_location' };

  const fare = finite(raw.fare_amount);
  const total = finite(raw.total_amount);
  if (fare === null || total === null) return { ok: false, reason: 'missing_amount' };
  if (fare < 0 || total < 0) return { ok: false, reason: 'negative_amount' };
  if (fare > LIMITS.maxFare || total > LIMITS.maxTotal) return { ok: false, reason: 'amount_too_large' };

  const payment = raw.payment_type === null || raw.payment_type === undefined ? 0 : intIn(raw.payment_type, 0, 6);
  if (payment === null) return { ok: false, reason: 'bad_payment_type' };

  let passengers: number | null = null;
  if (raw.passenger_count !== null && raw.passenger_count !== undefined) {
    passengers = intIn(raw.passenger_count, 0, 9);
    if (passengers === null) return { ok: false, reason: 'bad_passenger_count' };
  }

  let ratecode: number | null = null;
  if (raw.RatecodeID !== null && raw.RatecodeID !== undefined) {
    ratecode = intIn(raw.RatecodeID, 1, 99);
    if (ratecode === null) return { ok: false, reason: 'bad_ratecode' };
  }

  const tip = optionalNumber(raw.tip_amount);
  const tolls = optionalNumber(raw.tolls_amount);
  const congestion = optionalNumber(raw.congestion_surcharge);
  const airport = optionalNumber(raw.Airport_fee);
  const cbd = optionalNumber(raw.cbd_congestion_fee);
  if (tip === 'bad' || tolls === 'bad' || congestion === 'bad' || airport === 'bad' || cbd === 'bad') {
    return { ok: false, reason: 'bad_extra_amount' };
  }

  return {
    ok: true,
    row: {
      vendor_id: vendor,
      pickup_at: pickup.text,
      dropoff_at: dropoff.text,
      passenger_count: passengers,
      trip_distance: distance,
      ratecode_id: ratecode,
      pu_location_id: pu,
      do_location_id: dol,
      payment_type: payment,
      fare_amount: fare,
      tip_amount: tip ?? 0,
      tolls_amount: tolls ?? 0,
      total_amount: total,
      congestion_surcharge: congestion,
      airport_fee: airport,
      cbd_congestion_fee: cbd,
      source,
    },
  };
}
