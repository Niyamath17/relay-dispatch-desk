import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Rider } from '../api';
import { Empty, ErrorBox, Spinner, StatusBadge, errorText, useToast } from '../ui';

export function RidersPage() {
  const q = useQuery({ queryKey: ['riders'], queryFn: api.riders });
  const [open, setOpen] = useState<string | null>(null);

  return (
    <section className="card">
      <div className="card-head">
        <h2>Riders</h2>
        <span className="muted">A rider can take a job if on shift, serves both zones, and has free capacity ≥ the job's load.</span>
      </div>
      {q.isLoading && <Spinner />}
      {q.isError && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {q.data && q.data.items.length === 0 && <Empty title="No riders" />}
      {q.data && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Rider</th>
                <th>Availability</th>
                <th>Capacity used</th>
                <th>Active jobs</th>
                <th>Current zone</th>
                <th>Serves zones</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((r) => (
                <RiderRow key={r.id} rider={r} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function RiderRow({ rider: r, open, onToggle }: { rider: Rider; open: boolean; onToggle: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const toggle = useMutation({
    mutationFn: () => api.setAvailability(r.id, !r.available),
    onSuccess: (res) => {
      toast('ok', `${res.name} is now ${res.available ? 'on shift' : 'off shift'}`);
      qc.invalidateQueries();
    },
    onError: (e) => toast('error', errorText(e)),
  });
  const pct = Math.round((r.reservedLoad / r.capacity) * 100);
  return (
    <>
      <tr className="row-link" onClick={onToggle}>
        <td>
          <strong>{r.name}</strong> <span className="muted mono">{r.id}</span>
        </td>
        <td onClick={(e) => e.stopPropagation()}>
          <button className={`switch ${r.available ? 'on' : ''}`} disabled={toggle.isPending} onClick={() => toggle.mutate()}>
            <span className="knob" /> {r.available ? 'On shift' : 'Off shift'}
          </button>
        </td>
        <td>
          <div className="meter" title={`${r.reservedLoad} of ${r.capacity} reserved`}>
            <div className={`meter-fill ${pct >= 100 ? 'full' : ''}`} style={{ width: `${pct}%` }} />
          </div>
          <span className="small muted">
            {r.reservedLoad}/{r.capacity} · {r.freeCapacity} free
          </span>
        </td>
        <td>{r.activeJobs}</td>
        <td>{r.currentZone}</td>
        <td>{r.zones.join(', ')}</td>
      </tr>
      {open && (
        <tr className="subrow">
          <td colSpan={6}>
            <RiderJobs id={r.id} />
          </td>
        </tr>
      )}
    </>
  );
}

function RiderJobs({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['rider', id], queryFn: () => api.rider(id) });
  if (q.isLoading) return <Spinner />;
  if (q.isError) return <ErrorBox error={q.error} />;
  if (!q.data!.activeAssignments.length) return <span className="muted">No active jobs.</span>;
  return (
    <ul className="plain">
      {q.data!.activeAssignments.map((a) => (
        <li key={a.id}>
          <Link to={`/jobs/${a.jobId}`} className="mono">
            {a.jobReference}
          </Link>{' '}
          <StatusBadge status={a.jobStatus} /> <span className="muted">reserves {a.reservedLoad} unit(s)</span>
        </li>
      ))}
    </ul>
  );
}
