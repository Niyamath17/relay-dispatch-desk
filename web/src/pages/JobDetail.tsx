import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Assignment, type JobDetail, type JobEvent, type JobStatus } from '../api';
import {
  Empty,
  ErrorBox,
  PriorityBadge,
  REASON_LABEL,
  Spinner,
  STATUS_LABEL,
  StatusBadge,
  errorText,
  fmtRelative,
  fmtTime,
  useServerNow,
  useToast,
} from '../ui';

const ASSIGNABLE: JobStatus[] = ['READY_FOR_ASSIGNMENT', 'MANUAL_QUEUE', 'AWAITING_CONFIRMATION'];

export function JobDetailPage() {
  const { id = '' } = useParams();
  const job = useQuery({ queryKey: ['job', id], queryFn: () => api.job(id) });

  if (job.isLoading) return <Spinner label="Loading job…" />;
  if (job.isError) {
    if (job.error instanceof ApiError && job.error.status === 404) {
      return (
        <Empty title="Job not found">
          <Link to="/">Back to dashboard</Link>
        </Empty>
      );
    }
    return <ErrorBox error={job.error} onRetry={() => job.refetch()} />;
  }
  return <JobView job={job.data!} />;
}

/** Shared mutation wrapper: toast on result, refresh everything, explain conflicts. */
function useJobAction<T>(fn: (arg: T) => Promise<unknown>, success: string, onDone?: () => void) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      toast('ok', success);
      onDone?.();
      qc.invalidateQueries();
    },
    onError: (e) => {
      const conflict = e instanceof ApiError && e.status === 409;
      toast('error', conflict ? `${errorText(e)} The page has been refreshed.` : errorText(e));
      if (conflict) qc.invalidateQueries();
    },
  });
}

function JobView({ job }: { job: JobDetail }) {
  const now = useServerNow();
  const current = job.assignments.find((a) => a.id === job.currentAssignmentId);
  const late = job.deadlineAt && job.deadlineAt < now && !['DELIVERED', 'CANCELLED'].includes(job.status);

  return (
    <div className="stack">
      <div className="crumbs">
        <Link to="/">Dashboard</Link> / <span className="mono">{job.reference}</span>
      </div>

      <section className="card job-head">
        <div className="job-title">
          <h1 className="mono">{job.reference}</h1>
          <StatusBadge status={job.status} />
          <PriorityBadge priority={job.priority} />
        </div>
        <dl className="facts">
          <div>
            <dt>Route</dt>
            <dd>
              {job.pickupZone} → {job.deliveryZone}
            </dd>
          </div>
          <div>
            <dt>Load</dt>
            <dd>{job.load} unit(s)</dd>
          </div>
          <div>
            <dt>Deadline</dt>
            <dd className={late ? 'danger' : ''}>
              {job.deadlineAt ? `${fmtTime(job.deadlineAt)} (${fmtRelative(job.deadlineAt, now)})` : 'None'}
            </dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{fmtTime(job.createdAt)}</dd>
          </div>
          <div>
            <dt>Rider</dt>
            <dd>{job.rider ? `${job.rider.name} (${job.rider.id})` : '—'}</dd>
          </div>
          <div>
            <dt>Version</dt>
            <dd className="muted">v{job.version}</dd>
          </div>
        </dl>
        {job.notes && <p className="notes">📝 {job.notes}</p>}
        {job.status === 'MANUAL_QUEUE' && (
          <div className="banner banner-danger">
            <strong>Needs a dispatcher:</strong> {REASON_LABEL[job.manualQueueReason ?? ''] ?? job.manualQueueReason}. Review the
            recommendations below and reassign, or cancel the job.
          </div>
        )}
        <Lifecycle job={job} />
      </section>

      <div className="two-col wide-left">
        <div className="stack">
          {current && current.status === 'PENDING' && <PendingPanel job={job} assignment={current} now={now} />}
          <ProgressPanel job={job} />
          {ASSIGNABLE.includes(job.status) && <RecommendationsPanel job={job} />}
          <AttemptsPanel assignments={job.assignments} />
        </div>
        <div className="stack">
          <Timeline events={job.events} />
          <CancelPanel job={job} />
        </div>
      </div>
    </div>
  );
}

/* ------------------------------- Lifecycle ------------------------------- */

const HAPPY_PATH: JobStatus[] = ['NEW', 'READY_FOR_ASSIGNMENT', 'AWAITING_CONFIRMATION', 'ACCEPTED', 'PICKED_UP', 'DELIVERED'];

function Lifecycle({ job }: { job: JobDetail }) {
  const reached = new Set(job.events.flatMap((e) => (e.toStatus ? [e.toStatus] : [])));
  const offPath = job.status === 'MANUAL_QUEUE' || job.status === 'CANCELLED';
  return (
    <ol className="lifecycle">
      {HAPPY_PATH.map((s) => (
        <li key={s} className={`${reached.has(s) ? 'done' : ''} ${job.status === s ? 'current' : ''}`}>
          {STATUS_LABEL[s]}
        </li>
      ))}
      {offPath && <li className="current off">{STATUS_LABEL[job.status]}</li>}
    </ol>
  );
}

/* ------------------------- Pending confirmation ------------------------- */

function PendingPanel({ job, assignment, now }: { job: JobDetail; assignment: Assignment; now: number }) {
  const [reason, setReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const confirmM = useJobAction(() => api.confirm(assignment), `${assignment.riderName} confirmed ${job.reference}`);
  const rejectM = useJobAction(() => api.reject(assignment, reason), `${assignment.riderName} rejected ${job.reference}`, () =>
    setRejecting(false),
  );
  const busy = confirmM.isPending || rejectM.isPending;
  const remaining = assignment.expiresAt - now;

  return (
    <section className="card card-accent">
      <div className="card-head">
        <h2>Waiting for {assignment.riderName} to confirm</h2>
        <span className={remaining < 30 * 60_000 ? 'warn strong' : 'muted'}>
          {remaining > 0 ? `expires ${fmtRelative(assignment.expiresAt, now)}` : 'overdue: moving to Manual Queue'}
        </span>
      </div>
      <p className="muted">
        Assigned by {assignment.assignedBy} {fmtRelative(assignment.assignedAt, now)}. If the rider does not respond by{' '}
        {fmtTime(assignment.expiresAt)}, the job moves to the Manual Queue automatically.
      </p>
      <div className="sim">
        <span className="sim-label">Simulate rider app</span>
        {!rejecting ? (
          <div className="btn-row">
            <button className="btn btn-primary" disabled={busy} onClick={() => confirmM.mutate(undefined)}>
              ✓ Rider confirms
            </button>
            <button className="btn btn-danger-outline" disabled={busy} onClick={() => setRejecting(true)}>
              ✕ Rider rejects…
            </button>
          </div>
        ) : (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              rejectM.mutate(undefined);
            }}
          >
            <input autoFocus placeholder="Reason (e.g. vehicle breakdown)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <button className="btn btn-danger" disabled={busy}>
              Reject
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setRejecting(false)}>
              Back
            </button>
          </form>
        )}
      </div>
    </section>
  );
}

/* ------------------------------- Progress ------------------------------- */

function ProgressPanel({ job }: { job: JobDetail }) {
  const pickupM = useJobAction(() => api.pickup(job.id, job.version), `${job.reference} picked up`);
  const deliverM = useJobAction(() => api.deliver(job.id, job.version), `${job.reference} delivered`);
  if (job.status !== 'ACCEPTED' && job.status !== 'PICKED_UP') return null;
  return (
    <section className="card">
      <div className="card-head">
        <h2>Delivery in progress</h2>
        <span className="muted">Rider: {job.rider?.name}</span>
      </div>
      <div className="btn-row">
        {job.status === 'ACCEPTED' && (
          <button className="btn btn-primary" disabled={pickupM.isPending} onClick={() => pickupM.mutate(undefined)}>
            Mark picked up
          </button>
        )}
        {job.status === 'PICKED_UP' && (
          <button className="btn btn-primary" disabled={deliverM.isPending} onClick={() => deliverM.mutate(undefined)}>
            Mark delivered
          </button>
        )}
      </div>
    </section>
  );
}

/* ---------------------------- Recommendations ---------------------------- */

function RecommendationsPanel({ job }: { job: JobDetail }) {
  const rec = useQuery({ queryKey: ['rec', job.id, job.version], queryFn: () => api.recommendations(job.id) });
  const [overrideFor, setOverrideFor] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [showExcluded, setShowExcluded] = useState(false);
  const assignM = useJobAction(
    (v: { riderId: string; overrideReason?: string }) => api.assign(job.id, { ...v, expectedVersion: job.version }),
    'Rider assigned. Waiting for confirmation.',
    () => {
      setOverrideFor(null);
      setReason('');
    },
  );
  const reassigning = job.status === 'AWAITING_CONFIRMATION';

  return (
    <section className="card">
      <div className="card-head">
        <h2>{reassigning ? 'Reassign to another rider' : 'Recommended riders'}</h2>
        {rec.data && (
          <span className="muted" title="Score weights">
            {rec.data.urgent ? 'Urgent weighting' : 'Standard weighting'} · proximity {rec.data.weights.proximity * 100}% · workload{' '}
            {rec.data.weights.workload * 100}% · headroom {rec.data.weights.headroom * 100}%
          </span>
        )}
      </div>
      {reassigning && <p className="muted">Reassigning withdraws the pending offer and releases its capacity.</p>}
      {rec.isLoading && <Spinner label="Ranking riders…" />}
      {rec.isError && <ErrorBox error={rec.error} onRetry={() => rec.refetch()} />}
      {rec.data && rec.data.eligible.length === 0 && (
        <div className="banner banner-danger">
          No eligible rider right now. Free up capacity, put a rider on shift, or cancel the job. See the reasons below.
        </div>
      )}
      <ul className="candidates">
        {rec.data?.eligible.map((c) => {
          const isTop = c.riderId === rec.data!.recommended;
          const isCurrent = job.rider?.id === c.riderId && reassigning;
          return (
            <li key={c.riderId} className={`candidate ${isTop ? 'top' : ''}`}>
              <div className="cand-rank">#{c.rank}</div>
              <div className="cand-main">
                <div className="cand-name">
                  {c.riderName} <span className="muted mono">{c.riderId}</span>
                  {isTop && <span className="tag tag-good">Recommended</span>}
                  {!c.meetsDeadline && <span className="tag tag-warn">May miss deadline</span>}
                </div>
                <div className="cand-reasons">{c.reasons.join(' · ')}</div>
                {overrideFor === c.riderId && (
                  <form
                    className="inline-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      assignM.mutate({ riderId: c.riderId, overrideReason: reason });
                    }}
                  >
                    <input
                      autoFocus
                      required
                      minLength={3}
                      placeholder={`Why ${c.riderName} instead of ${rec.data!.eligible[0]!.riderName}?`}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                    <button className="btn btn-primary" disabled={assignM.isPending || reason.trim().length < 3}>
                      Assign with override
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => setOverrideFor(null)}>
                      Cancel
                    </button>
                  </form>
                )}
              </div>
              <div className="cand-score">
                <div className="score">{c.score}</div>
                <div className="muted small">score</div>
              </div>
              <div>
                {isCurrent ? (
                  <span className="muted small">current</span>
                ) : (
                  <button
                    className={`btn ${isTop ? 'btn-primary' : ''}`}
                    disabled={assignM.isPending}
                    onClick={() => {
                      if (isTop) assignM.mutate({ riderId: c.riderId });
                      else {
                        setReason('');
                        setOverrideFor(c.riderId);
                      }
                    }}
                  >
                    {reassigning ? 'Reassign' : 'Assign'}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {rec.data && rec.data.excluded.length > 0 && (
        <div className="excluded">
          <button className="link-btn" onClick={() => setShowExcluded((s) => !s)}>
            {showExcluded ? '▾' : '▸'} {rec.data.excluded.length} rider(s) not eligible
          </button>
          {showExcluded && (
            <ul>
              {rec.data.excluded.map((e) => (
                <li key={e.riderId}>
                  <strong>{e.riderName}</strong> <span className="muted">{e.reasons.join(' · ')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/* ------------------------------- Attempts ------------------------------- */

function AttemptsPanel({ assignments }: { assignments: Assignment[] }) {
  if (assignments.length === 0) return null;
  return (
    <section className="card">
      <div className="card-head">
        <h2>Assignment attempts</h2>
        <span className="muted">{assignments.length}</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Rider</th>
              <th>Outcome</th>
              <th>Assigned</th>
              <th>By</th>
              <th>Ended / reason</th>
            </tr>
          </thead>
          <tbody>
            {assignments.map((a) => (
              <tr key={a.id}>
                <td>
                  {a.riderName} <span className="muted mono">{a.riderId}</span>
                  {a.isOverride && <div className="sub warn">Override: {a.overrideReason}</div>}
                </td>
                <td>
                  <span className={`badge att-${a.status}`}>{a.status}</span>
                </td>
                <td>{fmtTime(a.assignedAt)}</td>
                <td className="muted">{a.assignedBy}</td>
                <td className="muted">{a.endedAt ? `${fmtTime(a.endedAt)} · ${a.endReason}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ------------------------------- Timeline ------------------------------- */

const EVENT_LABEL: Record<string, string> = {
  JOB_CREATED: 'Job created',
  JOB_READY: 'Ready for assignment',
  MOVED_TO_MANUAL_QUEUE: 'Moved to Manual Queue',
  RIDER_ASSIGNED: 'Rider assigned',
  RIDER_REASSIGNED: 'Rider reassigned',
  ASSIGNMENT_CANCELLED: 'Assignment withdrawn',
  RIDER_CONFIRMED: 'Rider confirmed',
  RIDER_REJECTED: 'Rider rejected',
  ASSIGNMENT_EXPIRED: 'Assignment timed out',
  PICKED_UP: 'Picked up',
  DELIVERED: 'Delivered',
  JOB_CANCELLED: 'Job cancelled',
};

function describe(e: JobEvent): string | null {
  const d = e.details as Record<string, unknown>;
  switch (e.type) {
    case 'RIDER_ASSIGNED':
    case 'RIDER_REASSIGNED':
      return `${d.riderName} (rank #${d.rank}, score ${d.score})${d.override ? ` — override: "${d.overrideReason}"` : ''}`;
    case 'RIDER_REJECTED':
      return `${d.riderId}: "${d.reason}"`;
    case 'ASSIGNMENT_EXPIRED':
      return `${d.riderId} did not respond in ${d.waitedMinutes} min; ${d.releasedLoad} unit(s) capacity released`;
    case 'MOVED_TO_MANUAL_QUEUE':
      return (d.message as string) ?? REASON_LABEL[d.reason as string] ?? String(d.reason);
    case 'JOB_CANCELLED':
      return `"${d.reason}"`;
    case 'ASSIGNMENT_CANCELLED':
      return `${d.riderId}: ${d.reason}`;
    case 'JOB_READY':
      return `${d.eligibleRiders} eligible rider(s)`;
    default:
      return null;
  }
}

function Timeline({ events }: { events: JobEvent[] }) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>History</h2>
        <span className="muted">{events.length} events</span>
      </div>
      <ol className="timeline">
        {events.map((e) => (
          <li key={e.id} className={`ev ev-${e.type}`}>
            <div className="ev-head">
              <strong>{EVENT_LABEL[e.type] ?? e.type}</strong>
              <span className="muted small">{fmtTime(e.createdAt)}</span>
            </div>
            {describe(e) && <div className="ev-desc">{describe(e)}</div>}
            <div className="ev-meta muted small">
              {e.actor}
              {e.fromStatus !== e.toStatus && e.toStatus && (
                <>
                  {' · '}
                  {e.fromStatus ? STATUS_LABEL[e.fromStatus] : '∅'} → {STATUS_LABEL[e.toStatus]}
                </>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/* -------------------------------- Cancel -------------------------------- */

function CancelPanel({ job }: { job: JobDetail }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const cancelM = useJobAction(() => api.cancel(job.id, reason, job.version), `${job.reference} cancelled`);
  if (!job.allowedTransitions.includes('CANCELLED')) return null;
  return (
    <section className="card">
      {!open ? (
        <button className="btn btn-danger-outline" onClick={() => setOpen(true)}>
          Cancel job…
        </button>
      ) : (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            cancelM.mutate(undefined);
          }}
        >
          <input autoFocus required minLength={3} placeholder="Cancellation reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="btn btn-danger" disabled={cancelM.isPending || reason.trim().length < 3}>
            Cancel job
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
            Back
          </button>
        </form>
      )}
    </section>
  );
}
