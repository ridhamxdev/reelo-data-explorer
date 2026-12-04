import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Chart } from '../api';

const COLORS = ['#2563eb', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6'];

export function ResultChart({ chart, columns, rows }: { chart: Chart; columns: string[]; rows: unknown[][] }) {
  const x = columns.includes(chart.x) ? chart.x : columns[0];
  const numericCols = columns.filter((c) => c !== x && rows.some((r) => typeof r[columns.indexOf(c)] === 'number'));
  const y = chart.y.filter((c) => numericCols.includes(c));
  const series = y.length ? y : numericCols.slice(0, 3);
  const data = rows.slice(0, 60).map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
  const tooMany = rows.length > 60;
  const longLabels = data.some((d) => String(d[x]).length > 8);
  const tilt = longLabels || data.length > 12;

  if (chart.type === 'table' || series.length === 0 || rows.length === 1) {
    return <ResultTable columns={columns} rows={rows} />;
  }
  const Comp = chart.type === 'line' ? LineChart : BarChart;
  return (
    <div className="chart">
      <ResponsiveContainer width="100%" height={tilt ? 330 : 280}>
        <Comp data={data} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
          <XAxis dataKey={x} tick={{ fontSize: 11 }} interval={data.length > 30 ? 'preserveStartEnd' : 0} angle={tilt ? -30 : 0} textAnchor={tilt ? 'end' : 'middle'} height={tilt ? 80 : 30} tickFormatter={(v) => (String(v).length > 22 ? `${String(v).slice(0, 20)}…` : String(v))} />
          <YAxis tick={{ fontSize: 11 }} width={70} tickFormatter={(v) => compact(v)} />
          <Tooltip formatter={(v) => (typeof v === 'number' ? v.toLocaleString() : String(v))} />
          {series.length > 1 && <Legend />}
          {series.map((s, i) =>
            chart.type === 'line' ? (
              <Line key={s} type="monotone" dataKey={s} stroke={COLORS[i % COLORS.length]} dot={data.length <= 31} strokeWidth={2} />
            ) : (
              <Bar key={s} dataKey={s} fill={COLORS[i % COLORS.length]} />
            ),
          )}
        </Comp>
      </ResponsiveContainer>
      {tooMany && <p className="muted small">Chart shows the first 60 of {rows.length} rows.</p>}
    </div>
  );
}

export function ResultTable({ columns, rows }: { columns: string[]; rows: unknown[][] }) {
  const shown = rows.slice(0, 50);
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{columns.map((c) => <th key={c}>{c}</th>)}</tr>
        </thead>
        <tbody>
          {shown.map((r, i) => (
            <tr key={i}>{r.map((v, j) => <td key={j}>{fmt(v)}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {rows.length > 50 && <p className="muted small">Showing 50 of {rows.length} rows.</p>}
    </div>
  );
}

function fmt(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return String(v);
}

function compact(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
}
