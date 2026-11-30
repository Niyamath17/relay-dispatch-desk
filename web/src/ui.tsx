import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type JobStatus, type Priority } from './api';

/* ----------------------------- Server time ----------------------------- */

/**
 * The server may run a simulated clock (dev tools). All "x min ago" labels
 * use server time, so we track the offset between server and browser.
 */
export function useServerNow(): number {
  const { data } = useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 5000 });
  const [offset, setOffset] = useState(0);
  const [, tick] = useState(0);
  useEffect(() => {
    if (data) setOffset(data.now - Date.now());
  }, [data]);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);
  return Date.now() + offset;
}

/* ------------------------------ Formatting ------------------------------ */

export const STATUS_LABEL: Record<JobStatus, string> = {
  NEW: 'New',
  READY_FOR_ASSIGNMENT: 'Ready',
  AWAITING_CONFIRMATION: 'Awaiting confirmation',
  ACCEPTED: 'Accepted',
  PICKED_UP: 'Picked up',
  DELIVERED: 'Delivered',
  MANUAL_QUEUE: 'Manual queue',
  CANCELLED: 'Cancelled',
};

export const REASON_LABEL: Record<string, string> = {
  NO_ELIGIBLE_RIDER: 'No eligible rider',
  CONFIRMATION_TIMEOUT: 'Rider did not confirm in time',
  RIDER_REJECTED: 'Rider rejected',
};

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function fmtRelative(ms: number, now: number): string {
  const diff = Math.round((ms - now) / 60_000);
  const abs = Math.abs(diff);
  const text = abs < 1 ? 'now' : abs < 60 ? `${abs} min` : `${Math.floor(abs / 60)} h ${abs % 60} min`;
  if (text === 'now') return 'just now';
  return diff < 0 ? `${text} ago` : `in ${text}`;
}

/* ------------------------------- Badges ------------------------------- */

export function StatusBadge({ status }: { status: JobStatus }) {
  return <span className={`badge status-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function PriorityBadge({ priority }: { priority: Priority }) {
  return <span className={`prio prio-${priority}`}>{priority}</span>;
}

/* --------------------------- Loading / errors --------------------------- */

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="spinner" role="status">
      <span className="spinner-dot" /> {label}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const msg = error instanceof Error ? error.message : 'Something went wrong';
  return (
    <div className="error-box" role="alert">
      <strong>Couldn't load this.</strong> {msg}
      {onRetry && (
        <button className="btn btn-sm" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-title">{title}</div>
      {children && <div className="muted">{children}</div>}
    </div>
  );
}

/* -------------------------------- Toasts -------------------------------- */

type Toast = { id: number; kind: 'ok' | 'error'; text: string };
const ToastCtx = createContext<(kind: Toast['kind'], text: string) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);

/** Human message for an API error, with a hint for conflicts. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'VERSION_CONFLICT' || e.code === 'CONFLICT') return `${e.message}`;
    return e.message;
  }
  return e instanceof Error ? e.message : 'Unexpected error';
}
