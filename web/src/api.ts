/** Typed client for the RELAY API. All requests go through request(). */

export type JobStatus =
  | 'NEW'
  | 'READY_FOR_ASSIGNMENT'
  | 'AWAITING_CONFIRMATION'
  | 'ACCEPTED'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'MANUAL_QUEUE'
  | 'CANCELLED';
export type Priority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';

export const JOB_STATUSES: JobStatus[] = [
  'NEW',
  'READY_FOR_ASSIGNMENT',
  'AWAITING_CONFIRMATION',
  'ACCEPTED',
  'PICKED_UP',
  'DELIVERED',
  'MANUAL_QUEUE',
  'CANCELLED',
];

export interface Job {
  id: string;
  reference: string;
  pickupZone: string;
  deliveryZone: string;
  load: number;
  priority: Priority;
  deadlineAt: number | null;
  status: JobStatus;
  manualQueueReason: string | null;
  notes: string | null;
  currentAssignmentId: string | null;
  rider: { id: string; name: string } | null;
  confirmationExpiresAt: number | null;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface Assignment {
  id: string;
  jobId: string;
  riderId: string;
  riderName?: string;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED' | 'COMPLETED';
  reservedLoad: number;
  assignedBy: string;
  recommendedRiderId: string | null;
  isOverride: boolean;
  overrideReason: string | null;
  assignedAt: number;
  expiresAt: number;
  respondedAt: number | null;
  endedAt: number | null;
  endReason: string | null;
}

export interface JobEvent {
  id: number;
  type: string;
  fromStatus: JobStatus | null;
  toStatus: JobStatus | null;
  actor: string;
  details: Record<string, unknown>;
  createdAt: number;
}

export interface JobDetail extends Job {
  allowedTransitions: JobStatus[];
  assignments: Assignment[];
  events: JobEvent[];
}

export interface Candidate {
  riderId: string;
  riderName: string;
  rank: number;
  score: number;
  travelMinutes: number;
  estimatedDeliveryAt: number;
  meetsDeadline: boolean;
  freeCapacity: number;
  activeJobs: number;
  reasons: string[];
  breakdown: Record<string, number>;
}

export interface Recommendations {
  jobId: string;
  jobVersion: number;
  recommended: string | null;
  eligible: Candidate[];
  excluded: { riderId: string; riderName: string; reasons: string[] }[];
  weights: { proximity: number; workload: number; headroom: number };
  urgent: boolean;
}

export interface Rider {
  id: string;
  name: string;
  available: boolean;
  capacity: number;
  reservedLoad: number;
  freeCapacity: number;
  activeJobs: number;
  currentZone: string;
  zones: string[];
}

export interface RiderDetail extends Rider {
  activeAssignments: (Assignment & { jobReference: string; jobStatus: JobStatus })[];
}

export interface Summary {
  now: number;
  counts: {
    total: number;
    awaitingAssignment: number;
    awaitingConfirmation: number;
    inProgress: number;
    manualQueue: number;
    delivered: number;
    cancelled: number;
    byStatus: Partial<Record<JobStatus, number>>;
  };
  riders: { total: number; available: number; withFreeCapacity: number };
  needsAttention: { job: Job; severity: 'critical' | 'warning'; reason: string }[];
}

export interface ManualQueueItem extends Job {
  inQueueSince: number;
  lastAttempt: Assignment | null;
}

export interface Health {
  ok: boolean;
  now: number;
  confirmationTimeoutMinutes: number;
  devTools: boolean;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The acting dispatcher, chosen in the header. Sent as X-Actor on every request. */
let currentActor = localStorageGet('relay.actor') ?? 'alice';
export const getActor = () => currentActor;
export function setActor(a: string) {
  currentActor = a;
  try {
    localStorage.setItem('relay.actor', a);
  } catch {
    /* storage unavailable: keep in memory only */
  }
}
function localStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

async function request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'X-Actor': `dispatcher:${currentActor}`,
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the RELAY server. Is it running?');
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON (e.g. proxy error page) */
  }
  if (!res.ok) {
    const err = (data as { error?: { code: string; message: string; details?: Record<string, unknown> } })?.error;
    throw new ApiError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `Request failed (${res.status})`, err?.details);
  }
  return data as T;
}

/** Rider actions are performed "as the rider", like a rider app would. */
const asRider = (riderId: string) => ({ 'X-Actor': `rider:${riderId}` });

export const api = {
  health: () => request<Health>('GET', '/health'),
  summary: () => request<Summary>('GET', '/dashboard/summary'),
  jobs: (params: { status?: string; zone?: string; q?: string; page?: number; pageSize?: number }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return request<{ items: Job[]; total: number; page: number; pageSize: number }>('GET', `/jobs?${qs}`);
  },
  job: (id: string) => request<JobDetail>('GET', `/jobs/${id}`),
  createJob: (body: unknown, idempotencyKey: string) =>
    request<{ created: boolean; job: JobDetail }>('POST', '/jobs', body, { 'Idempotency-Key': idempotencyKey }),
  recommendations: (id: string) => request<Recommendations>('GET', `/jobs/${id}/recommendations`),
  assign: (id: string, body: { riderId: string; overrideReason?: string; expectedVersion?: number }) =>
    request<{ job: JobDetail; assignment: Assignment }>('POST', `/jobs/${id}/assignments`, body),
  confirm: (a: Assignment) => request<{ job: JobDetail }>('POST', `/assignments/${a.id}/confirm`, {}, asRider(a.riderId)),
  reject: (a: Assignment, reason: string) =>
    request<{ job: JobDetail }>('POST', `/assignments/${a.id}/reject`, { reason }, asRider(a.riderId)),
  pickup: (id: string, version: number) => request<{ job: JobDetail }>('POST', `/jobs/${id}/pickup`, { expectedVersion: version }),
  deliver: (id: string, version: number) => request<{ job: JobDetail }>('POST', `/jobs/${id}/deliver`, { expectedVersion: version }),
  cancel: (id: string, reason: string, version: number) =>
    request<{ job: JobDetail }>('POST', `/jobs/${id}/cancel`, { reason, expectedVersion: version }),
  manualQueue: () => request<{ items: ManualQueueItem[] }>('GET', '/manual-queue'),
  riders: () => request<{ items: Rider[] }>('GET', '/riders'),
  rider: (id: string) => request<RiderDetail>('GET', `/riders/${id}`),
  setAvailability: (id: string, available: boolean) => request<RiderDetail>('PATCH', `/riders/${id}/availability`, { available }),
  zones: () => request<{ items: { id: string; name: string }[] }>('GET', '/zones'),
  dev: {
    advance: (minutes: number) =>
      request<{ now: number; offsetMinutes: number; sweep: { expired: unknown[] } }>('POST', '/dev/clock/advance', { minutes }),
    resetClock: () => request('POST', '/dev/clock/reset'),
    sweep: () => request<{ expired: unknown[] }>('POST', '/dev/sweep'),
    reset: () => request('POST', '/dev/reset'),
    clock: () => request<{ now: number; offsetMinutes: number }>('GET', '/dev/clock'),
  },
};
