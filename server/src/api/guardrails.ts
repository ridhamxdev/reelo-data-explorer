// Application-side checks on SQL written by the model, run BEFORE the query reaches ClickHouse.
//
// These are the first layer. The second layer is the database itself: the query runs as the
// llm_reader user, whose profile is readonly=1 with SELECT only on rde.trips_clean and server-side
// limits on time, rows read, result rows and memory. Even a query that slipped past this file
// could not write, read another table, or run for more than a few seconds.

export const EXPOSED_TABLE = 'trips_clean';
export const MAX_ROWS = 1000;

export type GuardResult = { ok: true; sql: string } | { ok: false; reason: string };

const FORBIDDEN_WORDS = [
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE', 'RENAME', 'ATTACH', 'DETACH',
  'OPTIMIZE', 'SYSTEM', 'GRANT', 'REVOKE', 'KILL', 'EXCHANGE', 'MOVE', 'SET', 'USE', 'EXISTS',
  'INTO', 'OUTFILE', 'FORMAT', 'SETTINGS', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC', 'CHECK', 'WATCH', 'LIVE',
];

// Table functions and sources that reach outside the exposed view.
const FORBIDDEN_FUNCTIONS = [
  'url', 'file', 'remote', 'remoteSecure', 'cluster', 'clusterAllReplicas', 's3', 's3Cluster', 'hdfs', 'azureBlobStorage',
  'mysql', 'postgresql', 'mongodb', 'redis', 'jdbc', 'odbc', 'sqlite', 'input', 'executable', 'dictionary',
  'merge', 'view', 'format', 'generateRandom', 'numbers', 'zeros', 'values', 'loop', 'fuzzJSON', 'fuzzQuery',
  'hudi', 'iceberg', 'deltaLake', 'gcs', 'oss', 'cosn', 'fileCluster', 'urlCluster', 'hdfsCluster',
];

const FORBIDDEN_SCHEMAS = ['system', 'information_schema', 'INFORMATION_SCHEMA'];

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

// Names bound by WITH ... AS (...) and by subquery aliases: they are legal FROM targets.
function cteNames(sql: string): Set<string> {
  const names = new Set<string>();
  const re = /\b(\w+)\s+AS\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) names.add(m[1].toLowerCase());
  return names;
}

export function checkSql(input: string): GuardResult {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, reason: 'empty query' };
  const sql = normalize(input).replace(/;\s*$/, '');

  if (sql.length > 8000) return { ok: false, reason: 'query is too long' };
  if (sql.includes(';')) return { ok: false, reason: 'only one statement is allowed' };
  if (/--|\/\*|\*\/|#/.test(sql)) return { ok: false, reason: 'comments are not allowed' };
  if (!/^(SELECT|WITH)\b/i.test(sql)) return { ok: false, reason: 'only SELECT queries are allowed' };

  const upper = sql.toUpperCase();
  for (const w of FORBIDDEN_WORDS) {
    // Whole-word match; "SET" must not trip on "offset", "DESC" must still allow "ORDER BY x DESC".
    const re = new RegExp(`(^|[^A-Z_])${w}($|[^A-Z_])`);
    if (w === 'DESC') {
      if (/(^|[^A-Z_])DESC(RIBE)?\s+(TABLE\s+)?[A-Z_"`]/.test(upper) && !/ORDER BY[^()]*DESC/.test(upper)) return { ok: false, reason: 'DESCRIBE is not allowed' };
      continue;
    }
    if (re.test(upper)) return { ok: false, reason: `keyword ${w} is not allowed` };
  }

  for (const f of FORBIDDEN_FUNCTIONS) {
    if (new RegExp(`(^|[^A-Za-z0-9_.])${f}\\s*\\(`, 'i').test(sql)) return { ok: false, reason: `function ${f}() is not allowed` };
  }
  for (const s of FORBIDDEN_SCHEMAS) {
    if (new RegExp(`(^|[^A-Za-z0-9_])${s}\\.`, 'i').test(sql)) return { ok: false, reason: `schema ${s} is not allowed` };
  }

  // Every FROM / JOIN target must be the exposed view, a subquery, or a CTE defined in this query.
  const ctes = cteNames(sql);
  const targets = /\b(FROM|JOIN)\s+(\(|[A-Za-z_][\w.]*)/gi;
  let m: RegExpExecArray | null;
  let sawTable = false;
  while ((m = targets.exec(sql))) {
    const t = m[2];
    if (t === '(') continue;
    const name = t.toLowerCase().replace(/^rde\./, '');
    if (name === EXPOSED_TABLE) { sawTable = true; continue; }
    if (ctes.has(name)) continue;
    return { ok: false, reason: `table "${t}" is not available; only ${EXPOSED_TABLE} can be queried` };
  }
  if (!sawTable) return { ok: false, reason: `the query must read from ${EXPOSED_TABLE}` };

  // Row limit: keep the model's LIMIT when it is small enough, otherwise wrap the query.
  const limit = /\bLIMIT\s+(\d+)(?:\s*,\s*(\d+))?\s*$/i.exec(sql);
  if (limit) {
    const n = Number(limit[2] ?? limit[1]);
    if (n <= MAX_ROWS) return { ok: true, sql };
  }
  return { ok: true, sql: `SELECT * FROM (${sql}) AS limited LIMIT ${MAX_ROWS}` };
}
