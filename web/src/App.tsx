import { useEffect, useRef, useState } from 'react';
import { ask, getExamples } from './api';
import { Answer, applyEvent, emptyAnswer, type AnswerState } from './components/Answer';
import { StatsBar } from './components/StatsBar';

interface Turn { id: number; question: string; answer: AnswerState }

export default function App() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [examples, setExamples] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => { getExamples().then(setExamples).catch(() => {}); }, []);
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth' }); }, [turns]);

  const submit = async (question: string) => {
    const q = question.trim();
    if (!q || busy) return;
    setInput('');
    setBusy(true);
    const id = Date.now();
    setTurns((t) => [...t, { id, question: q, answer: emptyAnswer() }]);
    const update = (fn: (a: AnswerState) => AnswerState) => setTurns((t) => t.map((x) => (x.id === id ? { ...x, answer: fn(x.answer) } : x)));
    abort.current = new AbortController();
    try {
      await ask(q, (e) => update((a) => applyEvent(a, e)), abort.current.signal);
      update((a) => (a.stage ? { ...a, stage: null } : a));
    } catch (err) {
      update((a) => ({ ...a, stage: null, error: (err as Error).name === 'AbortError' ? 'Cancelled.' : `Could not reach the API: ${(err as Error).message}` }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <header>
        <div className="brand">
          <div className="logo" aria-hidden>
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18" /><path d="M7 15l4-4 3 3 5-6" /></svg>
          </div>
          <div>
            <h1>Data Explorer</h1>
            <p className="muted">Ask about 2.4M+ NYC yellow-taxi trips (January 2026) in plain English. An LLM writes a read-only SQL query, ClickHouse runs it, and the answer streams back with a chart.</p>
          </div>
        </div>
        <div className="tags" aria-label="Built with">
          <span>ClickHouse</span><span>SQS queue + DLQ</span><span>LLM → SQL with guardrails</span><span>Streaming answers</span>
        </div>
        <StatsBar />
      </header>

      <main>
        {turns.length === 0 && (
          <div className="welcome">
            <h2>What would you like to know?</h2>
            <p className="muted">Pick an example or type your own question below.</p>
            <div className="chips">
              {examples.map((e) => (
                <button key={e} className="chip" onClick={() => submit(e)}>
                  <span>{e}</span><span className="arrow" aria-hidden>→</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t) => (
          <section key={t.id} className="turn">
            <div className="question">{t.question}</div>
            <Answer a={t.answer} />
          </section>
        ))}
        <div ref={bottom} />
      </main>

      <div className="composer-wrap">
        <form className="composer" onSubmit={(e) => { e.preventDefault(); submit(input); }}>
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask a question, e.g. Which pickup zones made the most revenue?" aria-label="Your question" maxLength={500} disabled={busy} autoFocus />
          {busy ? (
            <button type="button" className="btn stop" onClick={() => abort.current?.abort()}>Stop</button>
          ) : (
            <button type="submit" className="btn" disabled={!input.trim()}>Ask</button>
          )}
        </form>
        <p className="hint">Read-only: the database user can only SELECT from one view, with time and row limits.</p>
      </div>
    </div>
  );
}
