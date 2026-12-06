import { useEffect, useState } from 'react';
import { getStats, streamControl, type Stats } from '../api';

// Header strip: live row count, stream status, queue and dead-letter depth, Start/Stop buttons.
export function StatsBar() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const s = await getStats();
        if (alive) { setStats(s); setError(null); }
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    };
    tick();
    const id = setInterval(tick, 3000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const toggle = async () => {
    if (!stats) return;
    setBusy(true);
    try {
      await streamControl(stats.stream.requested ? 'stop' : 'start');
      setStats(await getStats());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (error && !stats) return <div className="stats error">API not reachable: {error}</div>;
  if (!stats) return <div className="stats loading muted">Loading live stats…</div>;
  const s = stats.stream;
  const queued = stats.queue ? stats.queue.visible + stats.queue.inFlight : null;
  const dead = stats.dlq ? stats.dlq.visible + stats.dlq.inFlight : null;
  return (
    <div className="stats">
      <div className="stat">
        <span className="label">Trips in database</span>
        <strong>{stats.trips.toLocaleString()}</strong>
        <span className="sub">January 2026, deduplicated</span>
      </div>
      <div className="stat">
        <span className="label">Live stream</span>
        <strong className={s.running ? 'live' : ''}>
          {s.running && <span className="pulse" aria-hidden />}
          {s.running ? `${s.rowsPerSec} rows/s` : s.requested ? 'Starting…' : 'Stopped'}
        </strong>
        <span className="sub">{s.rowsLastMinute.toLocaleString()} arrived last minute · {s.remaining.toLocaleString()} left</span>
      </div>
      <div className="stat">
        <span className="label">Queue / dead-letter</span>
        <strong>{queued ?? '?'} <span className="slash">/</span> {dead ?? '?'}</strong>
        <span className="sub">{stats.ingest.retries} retries · {stats.ingest.poisonMessages} poison messages</span>
      </div>
      <div className="stat">
        <span className="label">Rejected rows</span>
        <strong>{stats.rejectedRows.toLocaleString()}</strong>
        <span className="sub">bad data, kept with a reason</span>
      </div>
      <button className={s.requested ? 'btn stop' : 'btn'} onClick={toggle} disabled={busy || (s.remaining === 0 && !s.requested)}>
        {s.requested ? 'Stop stream' : s.remaining === 0 ? 'All data replayed' : 'Start live stream'}
      </button>
    </div>
  );
}
