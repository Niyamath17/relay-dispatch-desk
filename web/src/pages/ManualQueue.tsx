import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { Empty, ErrorBox, PriorityBadge, REASON_LABEL, Spinner, fmtRelative, useServerNow } from '../ui';

export function ManualQueuePage() {
  const now = useServerNow();
  const q = useQuery({ queryKey: ['manual-queue'], queryFn: api.manualQueue });

  return (
    <section className="card">
      <div className="card-head">
        <h2>Manual queue</h2>
        <span className="muted">Jobs the system could not dispatch on its own. Oldest first.</span>
      </div>
      {q.isLoading && <Spinner />}
      {q.isError && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {q.data && q.data.items.length === 0 && <Empty title="Queue is empty">No jobs need manual intervention right now.</Empty>}
      {q.data && q.data.items.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Order</th>
                <th>Why it's here</th>
                <th>Last attempt</th>
                <th>Priority</th>
                <th>Route / load</th>
                <th>Waiting</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((j) => (
                <tr key={j.id}>
                  <td>
                    <Link to={`/jobs/${j.id}`} className="mono strong">
                      {j.reference}
                    </Link>
                  </td>
                  <td className="danger">{REASON_LABEL[j.manualQueueReason ?? ''] ?? j.manualQueueReason}</td>
                  <td>
                    {j.lastAttempt ? (
                      <>
                        {j.lastAttempt.riderName} <span className={`badge att-${j.lastAttempt.status}`}>{j.lastAttempt.status}</span>
                        {j.lastAttempt.endReason && j.lastAttempt.status === 'REJECTED' && (
                          <div className="sub muted">"{j.lastAttempt.endReason}"</div>
                        )}
                      </>
                    ) : (
                      <span className="muted">Never assigned</span>
                    )}
                  </td>
                  <td>
                    <PriorityBadge priority={j.priority} />
                  </td>
                  <td>
                    {j.pickupZone} → {j.deliveryZone} · {j.load}
                  </td>
                  <td className="muted">{fmtRelative(j.inQueueSince, now).replace(' ago', '')}</td>
                  <td>
                    <Link to={`/jobs/${j.id}`} className="btn btn-sm btn-primary">
                      Investigate & reassign
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
