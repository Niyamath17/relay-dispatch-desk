import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Priority } from '../api';
import { ErrorBox, Spinner, errorText, useServerNow, useToast } from '../ui';

const PRIORITIES: Priority[] = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];

export function NewJobPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const serverNow = useServerNow();
  const zones = useQuery({ queryKey: ['zones'], queryFn: api.zones, refetchInterval: false });

  const [form, setForm] = useState({
    reference: `ORD-${Math.floor(2000 + Math.random() * 7000)}`,
    pickupZone: '',
    deliveryZone: '',
    load: 1,
    priority: 'NORMAL' as Priority,
    deadline: '',
    notes: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  // One key per form instance: a double-click or retry sends the same key,
  // so the server returns the first job instead of creating a duplicate.
  const idempotencyKey = useMemo(() => crypto.randomUUID(), []);

  const create = useMutation({
    mutationFn: () =>
      api.createJob(
        {
          reference: form.reference.trim(),
          pickupZone: form.pickupZone,
          deliveryZone: form.deliveryZone,
          load: Number(form.load),
          priority: form.priority,
          deadlineAt: form.deadline ? new Date(form.deadline).toISOString() : null,
          notes: form.notes.trim() || null,
        },
        idempotencyKey,
      ),
    onSuccess: (res) => {
      qc.invalidateQueries();
      toast('ok', res.created ? `${res.job.reference} created` : `${res.job.reference} already existed. Showing it.`);
      navigate(`/jobs/${res.job.id}`);
    },
    onError: (e) => {
      if (e instanceof ApiError && Array.isArray(e.details.issues)) {
        setErrors(Object.fromEntries((e.details.issues as { path: string; message: string }[]).map((i) => [i.path, i.message])));
      }
      toast('error', errorText(e));
    },
  });

  function validate(): boolean {
    const e: Record<string, string> = {};
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(form.reference.trim())) e.reference = '3–40 letters, digits, ".", "_" or "-"';
    if (!form.pickupZone) e.pickupZone = 'Choose a pickup zone';
    if (!form.deliveryZone) e.deliveryZone = 'Choose a delivery zone';
    if (!Number.isInteger(Number(form.load)) || form.load < 1 || form.load > 20) e.load = 'Whole number 1–20';
    if (form.deadline && new Date(form.deadline).getTime() <= serverNow) e.deadlineAt = 'Deadline must be in the future';
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  if (zones.isLoading) return <Spinner />;
  if (zones.isError) return <ErrorBox error={zones.error} onRetry={() => zones.refetch()} />;

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm({ ...form, [k]: k === 'load' ? Number(e.target.value) : e.target.value });
  const err = (k: string) => errors[k] && <span className="field-error">{errors[k]}</span>;

  return (
    <section className="card form-card">
      <div className="card-head">
        <h2>New delivery job</h2>
      </div>
      <form
        className="form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (validate()) create.mutate();
        }}
      >
        <label>
          Order reference
          <input value={form.reference} onChange={set('reference')} className="mono" />
          {err('reference')}
        </label>
        <div className="form-row">
          <label>
            Pickup zone
            <select value={form.pickupZone} onChange={set('pickupZone')}>
              <option value="">Select…</option>
              {zones.data!.items.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </select>
            {err('pickupZone')}
          </label>
          <label>
            Delivery zone
            <select value={form.deliveryZone} onChange={set('deliveryZone')}>
              <option value="">Select…</option>
              {zones.data!.items.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </select>
            {err('deliveryZone')}
          </label>
        </div>
        <div className="form-row">
          <label>
            Load (capacity units)
            <input type="number" min={1} max={20} value={form.load} onChange={set('load')} />
            {err('load')}
          </label>
          <label>
            Priority
            <select value={form.priority} onChange={set('priority')}>
              {PRIORITIES.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
        </div>
        <label>
          <span>
            Deadline <span className="muted">(optional, server time)</span>
          </span>
          <input type="datetime-local" value={form.deadline} onChange={set('deadline')} />
          {err('deadlineAt')}
        </label>
        <label>
          <span>
            Notes <span className="muted">(optional)</span>
          </span>
          <textarea rows={2} value={form.notes} onChange={set('notes')} maxLength={500} />
        </label>
        <div className="btn-row">
          <button className="btn btn-primary" disabled={create.isPending}>
            {create.isPending ? 'Creating…' : 'Create job'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => navigate(-1)}>
            Cancel
          </button>
        </div>
        <p className="muted small">
          On creation the system checks whether any rider can take the job. If none can, it goes straight to the Manual Queue.
        </p>
      </form>
    </section>
  );
}
