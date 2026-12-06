import { useState } from 'react';
import type { AskEvent, Chart } from '../api';
import { ResultChart } from './ResultChart';

// Everything the API streamed for one question, folded into one object.
export interface AnswerState {
  stage: string | null;
  sql?: string;
  title?: string;
  chart?: Chart;
  columns?: string[];
  rows?: unknown[][];
  rowCount?: number;
  ms?: number;
  truncated?: boolean;
  summary: string;
  cannot?: { reason: string; suggestion?: string };
  blocked?: { reason: string; sql: string };
  empty?: boolean;
  error?: string;
  done?: { cache: boolean; tokens: number };
}

export const emptyAnswer = (): AnswerState => ({ stage: 'thinking', summary: '' });

export function applyEvent(a: AnswerState, e: AskEvent): AnswerState {
  switch (e.event) {
    case 'status': return { ...a, stage: e.data.stage };
    case 'sql': return { ...a, sql: e.data.sql, title: e.data.title, chart: e.data.chart };
    case 'rows': return { ...a, columns: e.data.columns, rows: e.data.rows, rowCount: e.data.rowCount, ms: e.data.ms, truncated: e.data.truncated };
    case 'token': return { ...a, summary: a.summary + e.data.text };
    case 'cannot_answer': return { ...a, stage: null, cannot: e.data };
    case 'blocked': return { ...a, stage: null, blocked: e.data };
    case 'empty': return { ...a, stage: null, empty: true };
    case 'error': return { ...a, stage: null, error: e.data.message };
    case 'done': {
      const tokens = Object.values(e.data.usage).reduce((n, u) => n + u.prompt_tokens + u.completion_tokens, 0);
      return { ...a, stage: null, done: { cache: e.data.cache, tokens } };
    }
    default: return a;
  }
}

// The model often marks key numbers as **bold**; render that instead of showing the stars. Text stays text (no HTML).
function withBold(text: string) {
  return text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));
}

const STAGE_TEXT: Record<string, string> = {
  thinking: 'Writing a query…',
  running: 'Running the query…',
  repairing: 'The query failed, asking the model to fix it…',
  summarizing: 'Writing the answer…',
};

export function Answer({ a }: { a: AnswerState }) {
  const [showSql, setShowSql] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!a.sql) return;
    navigator.clipboard?.writeText(a.sql).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});
  };
  return (
    <div className="answer">
      {a.stage && <div className="stage"><span className="spinner" /> {STAGE_TEXT[a.stage] ?? a.stage}</div>}

      {a.blocked && (
        <div className="card bad">
          <strong>Blocked: this query was not run.</strong>
          <div>{a.blocked.reason}.</div>
          <pre>{a.blocked.sql}</pre>
          <div className="small muted">Only read-only SELECT queries on the trips table are allowed. The database user also cannot do anything else.</div>
        </div>
      )}
      {a.cannot && (
        <div className="card warn">
          <strong>This can't be answered from the trip data.</strong>
          <div>{a.cannot.reason}</div>
          {a.cannot.suggestion && <div className="small">Try instead: <em>{a.cannot.suggestion}</em></div>}
        </div>
      )}
      {a.error && <div className="card bad"><strong>Something went wrong.</strong><div>{a.error}</div></div>}

      {a.summary && <p className="summary">{withBold(a.summary)}{a.stage === 'summarizing' && <span className="cursor">▍</span>}</p>}

      {a.empty && (
        <div className="card warn">
          <strong>No rows matched.</strong>
          <div>The query ran fine but returned nothing. Try a broader question or a different zone or date.</div>
        </div>
      )}

      {a.rows && a.columns && a.chart && a.rows.length > 0 && (
        <div className="result">
          {a.title && <div className="title">{a.title}</div>}
          <ResultChart chart={a.chart} columns={a.columns} rows={a.rows} />
        </div>
      )}

      {a.sql && (
        <div className="sqlbox">
          <div className="meta">
            <button className="link" onClick={() => setShowSql((v) => !v)} aria-expanded={showSql}>
              {showSql ? 'Hide' : 'Show'} generated SQL
            </button>
            {a.rowCount !== undefined && <span className="pill">{a.rowCount.toLocaleString()} row{a.rowCount === 1 ? '' : 's'}{a.truncated ? ' (cut at 1,000)' : ''}</span>}
            {a.ms !== undefined && <span className="pill">{a.ms} ms in ClickHouse</span>}
            {a.done && <span className={a.done.cache ? 'pill cached' : 'pill'}>{a.done.cache ? 'cached query' : `${a.done.tokens.toLocaleString()} tokens`}</span>}
          </div>
          {showSql && (
            <div className="sql">
              <button className="copy" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
              <pre>{a.sql}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
