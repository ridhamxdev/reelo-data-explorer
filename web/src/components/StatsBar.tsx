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
  if (!stats) return <div className="stats muted">Loading stats…</div>;
  const s = stats.stream;
  return (
    <div className="stats">
      <div className="stat"><span className="label">Trips in database</span><strong>{stats.trips.toLocaleString()}</strong></div>
      <div className="stat"><span className="label">Live stream</span>
        <strong className={s.running ? 'live' : ''}>{s.running ? `● ${s.rowsPerSec} rows/s` : s.requested ? 'starting…' : 'stopped'}</strong>
        <span className="small muted">{s.remaining.toLocaleString()} rows left to replay · {s.rowsLastMinute.toLocaleString()} arrived in last minute</span>
      </div>
      <div className="stat"><span className="label">Queue / DLQ</span>
        <strong>{stats.queue ? stats.queue.visible + stats.queue.inFlight : '?'} / {stats.dlq ? stats.dlq.visible + stats.dlq.inFlight : '?'}</strong>
        <span className="small muted">{stats.ingest.retries} retries · {stats.ingest.poisonMessages} poison msgs</span>
      </div>
      <div className="stat"><span className="label">Rejected rows</span><strong>{stats.rejectedRows.toLocaleString()}</strong><span className="small muted">bad data, kept with reason</span></div>
      <button className={s.requested ? 'btn stop' : 'btn'} onClick={toggle} disabled={busy || (s.remaining === 0 && !s.requested)}>
        {s.requested ? 'Stop stream' : s.remaining === 0 ? 'All data replayed' : 'Start live stream'}
      </button>
    </div>
  );
}
