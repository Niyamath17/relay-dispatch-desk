import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api, JOB_STATUSES, type Job } from '../api';
import { Empty, ErrorBox, PriorityBadge, Spinner, STATUS_LABEL, StatusBadge, fmtRelative, useServerNow, REASON_LABEL } from '../ui';

/** KPI tiles. Clicking one filters the job table to that bucket. */
const TILES = [
  { key: 'total', label: 'Total jobs', status: '' },
  { key: 'awaitingAssignment', label: 'Awaiting assignment', status: 'NEW,READY_FOR_ASSIGNMENT' },
  { key: 'awaitingConfirmation', label: 'Awaiting confirmation', status: 'AWAITING_CONFIRMATION' },
  { key: 'inProgress', label: 'In progress', status: 'ACCEPTED,PICKED_UP' },
  { key: 'manualQueue', label: 'Manual queue', status: 'MANUAL_QUEUE', tone: 'danger' },
  { key: 'delivered', label: 'Delivered', status: 'DELIVERED' },
  { key: 'cancelled', label: 'Cancelled', status: 'CANCELLED' },
] as const;

const PAGE_SIZE = 20;

export function Dashboard() {
  const now = useServerNow();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const zone = params.get('zone') ?? '';
  const q = params.get('q') ?? '';
  const page = Number(params.get('page') ?? 1);

  const summary = useQuery({ queryKey: ['summary'], queryFn: api.summary });
  const zones = useQuery({ queryKey: ['zones'], queryFn: api.zones, refetchInterval: false });
  const jobs = useQuery({
    queryKey: ['jobs', { status, zone, q, page }],
    queryFn: () => api.jobs({ status, zone, q, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });

  const update = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    if (!('page' in patch)) next.delete('page');
    setParams(next, { replace: true });
  };

  return (
    <div className="stack">
      <section className="tiles">
        {TILES.map((t) => {
          const value = summary.data?.counts[t.key];
          const active = status === t.status && (t.status !== '' || !status);
          return (
            <button
              key={t.key}
              className={`tile ${'tone' in t && value ? 'tile-' + t.tone : ''} ${active ? 'tile-active' : ''}`}
              onClick={() => update({ status: t.status })}
            >
              <div className="tile-value">{summary.isLoading ? '…' : (value ?? '—')}</div>
              <div className="tile-label">{t.label}</div>
            </button>
          );
        })}
      </section>

      <div className="two-col">
        <section className="card attention">
          <div className="card-head">
            <h2>Needs attention</h2>
            {summary.data && <span className="muted">{summary.data.needsAttention.length} job(s)</span>}
          </div>
          {summary.isLoading && <Spinner />}
          {summary.isError && <ErrorBox error={summary.error} onRetry={() => summary.refetch()} />}
          {summary.data && summary.data.needsAttention.length === 0 && (
            <Empty title="All clear">Nothing is stuck, overdue or close to a deadline.</Empty>
          )}
          <ul className="attention-list">
            {summary.data?.needsAttention.map((a) => (
              <li key={a.job.id}>
                <Link to={`/jobs/${a.job.id}`} className={`attention-item sev-${a.severity}`}>
                  <span className="sev-dot" />
                  <span className="attention-main">
                    <span className="mono strong">{a.job.reference}</span>
                    <span>{a.reason.replace(/In Manual Queue: (\w+)/, (_, r) => `Manual queue: ${REASON_LABEL[r] ?? r}`)}</span>
                  </span>
                  <span className="attention-meta">
                    <PriorityBadge priority={a.job.priority} />
                    <span className="muted">
                      {a.job.pickupZone} → {a.job.deliveryZone}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <section className="card fleet">
          <div className="card-head">
            <h2>Fleet</h2>
            <Link to="/riders" className="muted">
              Riders →
            </Link>
          </div>
          {summary.data && (
            <div className="fleet-stats">
              <div>
                <div className="tile-value">{summary.data.riders.available}</div>
                <div className="tile-label">on shift / {summary.data.riders.total}</div>
              </div>
              <div>
                <div className="tile-value">{summary.data.riders.withFreeCapacity}</div>
                <div className="tile-label">with free capacity</div>
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <h2>Delivery jobs</h2>
          <div className="filters">
            <input
              type="search"
              placeholder="Search order ID…"
              defaultValue={q}
              onChange={(e) => update({ q: e.target.value.trim() })}
              aria-label="Search by order ID"
            />
            <select value={status} onChange={(e) => update({ status: e.target.value })} aria-label="Filter by status">
              <option value="">All statuses</option>
              {TILES.filter((t) => t.status.includes(',')).map((t) => (
                <option key={t.status} value={t.status}>
                  {t.label}
                </option>
              ))}
              {JOB_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
            <select value={zone} onChange={(e) => update({ zone: e.target.value })} aria-label="Filter by zone">
              <option value="">All zones</option>
              {zones.data?.items.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {jobs.isLoading && <Spinner />}
        {jobs.isError && <ErrorBox error={jobs.error} onRetry={() => jobs.refetch()} />}
        {jobs.data && jobs.data.items.length === 0 && (
          <Empty title="No jobs match">Try clearing the filters, or create a new job.</Empty>
        )}
        {jobs.data && jobs.data.items.length > 0 && (
          <>
            <JobTable jobs={jobs.data.items} now={now} />
            <Pager total={jobs.data.total} page={page} onPage={(p) => update({ page: String(p) })} />
          </>
        )}
      </section>
    </div>
  );
}

function JobTable({ jobs, now }: { jobs: Job[]; now: number }) {
  const navigate = useNavigate();
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Order</th>
            <th>Status</th>
            <th>Priority</th>
            <th>Route</th>
            <th>Load</th>
            <th>Rider</th>
            <th>Deadline</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((j) => {
            const late = j.deadlineAt && j.deadlineAt < now && !['DELIVERED', 'CANCELLED'].includes(j.status);
            return (
              <tr key={j.id} onClick={() => navigate(`/jobs/${j.id}`)} className="row-link">
                <td>
                  <Link to={`/jobs/${j.id}`} className="mono strong" onClick={(e) => e.stopPropagation()}>
                    {j.reference}
                  </Link>
                </td>
                <td>
                  <StatusBadge status={j.status} />
                  {j.confirmationExpiresAt && (
                    <div className={`sub ${j.confirmationExpiresAt < now + 30 * 60_000 ? 'warn' : 'muted'}`}>
                      expires {fmtRelative(j.confirmationExpiresAt, now)}
                    </div>
                  )}
                  {j.manualQueueReason && <div className="sub danger">{REASON_LABEL[j.manualQueueReason]}</div>}
                </td>
                <td>
                  <PriorityBadge priority={j.priority} />
                </td>
                <td>
                  {j.pickupZone} → {j.deliveryZone}
                </td>
                <td>{j.load}</td>
                <td>{j.rider?.name ?? <span className="muted">—</span>}</td>
                <td className={late ? 'danger' : ''}>{j.deadlineAt ? fmtRelative(j.deadlineAt, now) : <span className="muted">—</span>}</td>
                <td className="muted">{fmtRelative(j.createdAt, now)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Pager({ total, page, onPage }: { total: number; page: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return (
    <div className="pager">
      <span className="muted">
        {total} job{total === 1 ? '' : 's'}
      </span>
      {pages > 1 && (
        <span>
          <button className="btn btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            ← Prev
          </button>
          <span className="muted"> Page {page} of {pages} </span>
          <button className="btn btn-sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            Next →
          </button>
        </span>
      )}
    </div>
  );
}
