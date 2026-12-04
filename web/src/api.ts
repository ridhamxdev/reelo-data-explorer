// Talks to the API. /api/ask is a Server-Sent Events stream over a POST request, read with fetch.
export const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3001';

export interface Chart { type: 'bar' | 'line' | 'table'; x: string; y: string[] }
export interface Stats {
  trips: number;
  rejectedRows: number;
  stream: { running: boolean; requested: boolean; rowsPerSec: number; nextSeq: number; remaining: number; rowsLastMinute: number };
  ingest: { messagesOk: number; rowsOk: number; rowsBad: number; retries: number; poisonMessages: number };
  queue: { visible: number; inFlight: number } | null;
  dlq: { visible: number; inFlight: number } | null;
}

export type AskEvent =
  | { event: 'status'; data: { stage: string } }
  | { event: 'sql'; data: { sql: string; title: string; chart: Chart } }
  | { event: 'rows'; data: { columns: string[]; rows: unknown[][]; rowCount: number; ms: number; truncated: boolean } }
  | { event: 'token'; data: { text: string } }
  | { event: 'cannot_answer'; data: { reason: string; suggestion?: string } }
  | { event: 'blocked'; data: { reason: string; sql: string } }
  | { event: 'empty'; data: Record<string, never> }
  | { event: 'error'; data: { message: string } }
  | { event: 'done'; data: { usage: Record<string, { prompt_tokens: number; completion_tokens: number }>; cache: boolean } };

export async function getStats(): Promise<Stats> {
  const r = await fetch(`${API_URL}/api/stats`);
  if (!r.ok) throw new Error(`stats ${r.status}`);
  return r.json();
}

export async function getExamples(): Promise<string[]> {
  const r = await fetch(`${API_URL}/api/examples`);
  return r.ok ? r.json() : [];
}

export async function streamControl(action: 'start' | 'stop', body?: { rowsPerSec?: number; maxRows?: number }) {
  const r = await fetch(`${API_URL}/api/stream/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  if (!r.ok) throw new Error(`stream ${action} ${r.status}`);
}

// Reads the SSE stream and calls onEvent for each event, in order.
export async function ask(question: string, onEvent: (e: AskEvent) => void, signal?: AbortSignal): Promise<void> {
  const r = await fetch(`${API_URL}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question }),
    signal,
  });
  if (r.status === 429) {
    onEvent({ event: 'error', data: { message: 'Too many questions in a minute. Please wait a moment and try again.' } });
    return;
  }
  if (!r.ok || !r.body) {
    onEvent({ event: 'error', data: { message: `The server answered with status ${r.status}.` } });
    return;
  }
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (data) onEvent({ event, data: JSON.parse(data) } as AskEvent);
    }
  }
}
