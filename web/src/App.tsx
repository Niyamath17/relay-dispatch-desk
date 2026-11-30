import { useState } from 'react';
import { NavLink, Route, Routes } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getActor, setActor } from './api';
import { errorText, fmtTime, useServerNow, useToast } from './ui';
import { Dashboard } from './pages/Dashboard';
import { JobDetailPage } from './pages/JobDetail';
import { ManualQueuePage } from './pages/ManualQueue';
import { RidersPage } from './pages/Riders';
import { NewJobPage } from './pages/NewJob';

const DISPATCHERS = ['alice', 'bob', 'chandra'];

export function App() {
  const summary = useQuery({ queryKey: ['summary'], queryFn: api.summary });
  const mq = summary.data?.counts.manualQueue ?? 0;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="logo">R</span>
          <div>
            <div className="brand-name">RELAY</div>
            <div className="brand-sub">Dispatch Desk</div>
          </div>
        </div>
        <nav className="nav">
          <NavLink to="/" end>
            Dashboard
          </NavLink>
          <NavLink to="/manual-queue">
            Manual queue {mq > 0 && <span className="count-pill">{mq}</span>}
          </NavLink>
          <NavLink to="/riders">Riders</NavLink>
          <NavLink to="/jobs/new" className="nav-cta">
            + New job
          </NavLink>
        </nav>
        <ActorPicker />
      </header>
      <DevBar />
      <main className="main">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/jobs/new" element={<NewJobPage />} />
          <Route path="/jobs/:id" element={<JobDetailPage />} />
          <Route path="/manual-queue" element={<ManualQueuePage />} />
          <Route path="/riders" element={<RidersPage />} />
          <Route path="*" element={<div className="card">Page not found.</div>} />
        </Routes>
      </main>
    </div>
  );
}

/** No auth in this exercise; the chosen dispatcher name is recorded on every action. */
function ActorPicker() {
  const [actor, set] = useState(getActor());
  return (
    <label className="actor">
      <span className="muted">Acting as</span>
      <select
        value={actor}
        onChange={(e) => {
          setActor(e.target.value);
          set(e.target.value);
        }}
      >
        {DISPATCHERS.map((d) => (
          <option key={d} value={d}>
            {d}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Demo controls: simulated clock, run the timeout sweeper, reset demo data. */
function DevBar() {
  const qc = useQueryClient();
  const toast = useToast();
  const now = useServerNow();
  const health = useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 5000 });
  const clock = useQuery({ queryKey: ['devclock'], queryFn: api.dev.clock, enabled: !!health.data?.devTools });

  const run = useMutation({
    mutationFn: async (action: 'advance30' | 'advance120' | 'sweep' | 'resetClock' | 'reset') => {
      if (action === 'advance30') return api.dev.advance(30);
      if (action === 'advance120') return api.dev.advance(120);
      if (action === 'sweep') return api.dev.sweep();
      if (action === 'resetClock') return api.dev.resetClock();
      if (!confirm('Reset ALL data to the demo scenario?')) return null;
      return api.dev.reset();
    },
    onSuccess: (res, action) => {
      qc.invalidateQueries();
      if (res && typeof res === 'object' && 'expired' in res) {
        toast('ok', `Sweep: ${(res.expired as unknown[]).length} assignment(s) timed out`);
      } else if (res && typeof res === 'object' && 'sweep' in res) {
        const n = (res as { sweep: { expired: unknown[] } }).sweep.expired.length;
        toast('ok', `Clock advanced. ${n} assignment(s) timed out → Manual Queue`);
      } else if (action === 'reset' && res) toast('ok', 'Demo data reset');
    },
    onError: (e) => toast('error', errorText(e)),
  });

  if (health.isError) {
    return <div className="devbar devbar-error">Cannot reach the RELAY API. Start it with <code>npm run dev</code>.</div>;
  }
  if (!health.data?.devTools) return null;
  const offset = clock.data?.offsetMinutes ?? 0;

  return (
    <div className="devbar">
      <span className="devbar-label">DEMO</span>
      <span>
        Server time <strong>{fmtTime(now)}</strong>
        {offset !== 0 && <span className="muted"> (simulated +{Math.round(offset / 6) / 10} h)</span>}
      </span>
      <span className="muted">Confirmation timeout: {health.data.confirmationTimeoutMinutes} min</span>
      <span className="devbar-actions">
        <button className="btn btn-sm" disabled={run.isPending} onClick={() => run.mutate('advance30')}>
          +30 min
        </button>
        <button className="btn btn-sm" disabled={run.isPending} onClick={() => run.mutate('advance120')}>
          +2 h
        </button>
        <button className="btn btn-sm" disabled={run.isPending} onClick={() => run.mutate('sweep')}>
          Run timeout sweep
        </button>
        {offset !== 0 && (
          <button className="btn btn-sm btn-ghost" disabled={run.isPending} onClick={() => run.mutate('resetClock')}>
            Real time
          </button>
        )}
        <button className="btn btn-sm btn-ghost" disabled={run.isPending} onClick={() => run.mutate('reset')}>
          Reset demo data
        </button>
      </span>
    </div>
  );
}
