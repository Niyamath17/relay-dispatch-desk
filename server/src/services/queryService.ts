/**
 * Read-side queries for the dashboard, lists and detail pages.
 * Rows are mapped to camelCase DTOs here so the API never leaks column names.
 */
import type { Assignment, Job, JobEvent, JobStatus, Rider } from '../domain/types.js';
import { TRANSITIONS } from '../domain/stateMachine.js';
import { getJob, getRider, type ServiceContext } from './repo.js';

type AssignmentRow = Assignment & { rider_name: string };
type JobRow = Job & { rider_id: string | null; rider_name: string | null; assignment_status: string | null; expires_at: number | null };

export function toAssignmentDto(a: AssignmentRow | Assignment) {
  return {
    id: a.id,
    jobId: a.job_id,
    riderId: a.rider_id,
    riderName: 'rider_name' in a ? a.rider_name : undefined,
    status: a.status,
    reservedLoad: a.reserved_load,
    assignedBy: a.assigned_by,
    recommendedRiderId: a.recommended_rider_id,
    isOverride: a.is_override === 1,
    overrideReason: a.override_reason,
    assignedAt: a.assigned_at,
    expiresAt: a.expires_at,
    respondedAt: a.responded_at,
    endedAt: a.ended_at,
    endReason: a.end_reason,
  };
}

export function toJobDto(j: Job | JobRow) {
  const row = j as JobRow;
  return {
    id: j.id,
    reference: j.reference,
    pickupZone: j.pickup_zone,
    deliveryZone: j.delivery_zone,
    load: j.load,
    priority: j.priority,
    deadlineAt: j.deadline_at,
    status: j.status,
    manualQueueReason: j.manual_queue_reason,
    notes: j.notes,
    currentAssignmentId: j.current_assignment_id,
    rider: row.rider_id ? { id: row.rider_id, name: row.rider_name } : null,
    confirmationExpiresAt: row.assignment_status === 'PENDING' ? row.expires_at : null,
    version: j.version,
    createdAt: j.created_at,
    updatedAt: j.updated_at,
  };
}

export function toEventDto(e: JobEvent) {
  return {
    id: e.id,
    jobId: e.job_id,
    type: e.type,
    fromStatus: e.from_status,
    toStatus: e.to_status,
    actor: e.actor,
    details: JSON.parse(e.details),
    createdAt: e.created_at,
  };
}

const JOB_SELECT = `
  SELECT j.*, a.rider_id, r.name AS rider_name, a.status AS assignment_status, a.expires_at
  FROM jobs j
  LEFT JOIN assignments a ON a.id = j.current_assignment_id
  LEFT JOIN riders r ON r.id = a.rider_id`;

export interface ListJobsFilter {
  status?: JobStatus[];
  zone?: string;
  q?: string;
  page: number;
  pageSize: number;
}

export function listJobs(ctx: ServiceContext, f: ListJobsFilter) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.status?.length) {
    where.push(`j.status IN (${f.status.map(() => '?').join(',')})`);
    params.push(...f.status);
  }
  if (f.zone) {
    where.push('(j.pickup_zone = ? OR j.delivery_zone = ?)');
    params.push(f.zone, f.zone);
  }
  if (f.q) {
    where.push('(j.reference LIKE ? OR j.id = ?)');
    params.push(`%${f.q}%`, f.q);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (
    ctx.db.prepare(`SELECT count(*) AS n FROM jobs j ${clause}`).get(...params) as { n: number }
  ).n;
  // Urgent work first, then oldest first within a priority.
  const rows = ctx.db
    .prepare(
      `${JOB_SELECT} ${clause}
       ORDER BY CASE j.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END,
                j.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, f.pageSize, (f.page - 1) * f.pageSize) as JobRow[];
  return { items: rows.map(toJobDto), total, page: f.page, pageSize: f.pageSize };
}

export function jobDetail(ctx: ServiceContext, id: string) {
  getJob(ctx, id); // 404 if missing
  const row = ctx.db.prepare(`${JOB_SELECT} WHERE j.id = ?`).get(id) as JobRow;
  const assignments = ctx.db
    .prepare(
      `SELECT a.*, r.name AS rider_name FROM assignments a JOIN riders r ON r.id = a.rider_id
       WHERE a.job_id = ? ORDER BY a.assigned_at, a.rowid`,
    )
    .all(id) as AssignmentRow[];
  return {
    ...toJobDto(row),
    allowedTransitions: TRANSITIONS[row.status],
    assignments: assignments.map(toAssignmentDto),
    events: jobEvents(ctx, id),
  };
}

export function jobEvents(ctx: ServiceContext, id: string) {
  getJob(ctx, id);
  const rows = ctx.db.prepare('SELECT * FROM job_events WHERE job_id = ? ORDER BY id').all(id) as JobEvent[];
  return rows.map(toEventDto);
}

export function manualQueue(ctx: ServiceContext) {
  const rows = ctx.db
    .prepare(`${JOB_SELECT} WHERE j.status = 'MANUAL_QUEUE' ORDER BY j.updated_at`)
    .all() as JobRow[];
  // Attach the last attempt so the dispatcher sees who failed and why without opening each job.
  const lastAttempt = ctx.db.prepare(
    `SELECT a.*, r.name AS rider_name FROM assignments a JOIN riders r ON r.id = a.rider_id
     WHERE a.job_id = ? ORDER BY a.assigned_at DESC, a.rowid DESC LIMIT 1`,
  );
  return rows.map((r) => {
    const last = lastAttempt.get(r.id) as AssignmentRow | undefined;
    return {
      ...toJobDto(r),
      inQueueSince: r.updated_at,
      lastAttempt: last ? toAssignmentDto(last) : null,
    };
  });
}

/* ------------------------------ Riders ------------------------------ */

type RiderRow = Rider & { zones: string | null; active_jobs: number };

function toRiderDto(r: RiderRow) {
  return {
    id: r.id,
    name: r.name,
    available: r.available === 1,
    capacity: r.capacity,
    reservedLoad: r.reserved_load,
    freeCapacity: r.capacity - r.reserved_load,
    activeJobs: r.active_jobs,
    currentZone: r.current_zone,
    zones: r.zones ? r.zones.split(',').sort() : [],
  };
}

const RIDER_SELECT = `
  SELECT r.*,
    (SELECT group_concat(zone_id) FROM rider_zones rz WHERE rz.rider_id = r.id) AS zones,
    (SELECT count(*) FROM assignments a WHERE a.rider_id = r.id AND a.status IN ('PENDING','ACCEPTED')) AS active_jobs
  FROM riders r`;

export function listRiders(ctx: ServiceContext) {
  return (ctx.db.prepare(`${RIDER_SELECT} ORDER BY r.id`).all() as RiderRow[]).map(toRiderDto);
}

export function riderDetail(ctx: ServiceContext, id: string) {
  getRider(ctx, id);
  const row = ctx.db.prepare(`${RIDER_SELECT} WHERE r.id = ?`).get(id) as RiderRow;
  const active = ctx.db
    .prepare(
      `SELECT a.*, j.reference, j.status AS job_status FROM assignments a JOIN jobs j ON j.id = a.job_id
       WHERE a.rider_id = ? AND a.status IN ('PENDING','ACCEPTED') ORDER BY a.assigned_at`,
    )
    .all(id) as (Assignment & { reference: string; job_status: string })[];
  return {
    ...toRiderDto(row),
    activeAssignments: active.map((a) => ({
      ...toAssignmentDto(a),
      jobReference: a.reference,
      jobStatus: a.job_status,
    })),
  };
}

/**
 * Toggling availability does not touch existing assignments: a rider going
 * off shift still finishes what they accepted, and anything pending simply
 * times out into the Manual Queue. New work is blocked via eligibility.
 */
export function setRiderAvailability(ctx: ServiceContext, id: string, available: boolean) {
  getRider(ctx, id);
  ctx.db.prepare('UPDATE riders SET available = ? WHERE id = ?').run(available ? 1 : 0, id);
  return riderDetail(ctx, id);
}

export function listZones(ctx: ServiceContext) {
  return ctx.db.prepare('SELECT id, name FROM zones ORDER BY name').all() as { id: string; name: string }[];
}

/* ----------------------------- Dashboard ---------------------------- */

const SOON_MS = 30 * 60_000;
const STALE_READY_MS = 15 * 60_000;

export function dashboardSummary(ctx: ServiceContext) {
  const now = ctx.clock.now();
  const counts = Object.fromEntries(
    (ctx.db.prepare('SELECT status, count(*) AS n FROM jobs GROUP BY status').all() as {
      status: JobStatus;
      n: number;
    }[]).map((r) => [r.status, r.n]),
  ) as Partial<Record<JobStatus, number>>;
  const c = (s: JobStatus) => counts[s] ?? 0;

  type Attention = {
    job: ReturnType<typeof toJobDto>;
    severity: 'critical' | 'warning';
    reason: string;
  };
  const attention: Attention[] = [];

  for (const r of ctx.db.prepare(`${JOB_SELECT} WHERE j.status = 'MANUAL_QUEUE' ORDER BY j.updated_at`).all() as JobRow[]) {
    attention.push({ job: toJobDto(r), severity: 'critical', reason: `In Manual Queue: ${r.manual_queue_reason}` });
  }
  for (const r of ctx.db
    .prepare(`${JOB_SELECT} WHERE j.status = 'AWAITING_CONFIRMATION' AND a.expires_at <= ? ORDER BY a.expires_at`)
    .all(now + SOON_MS) as JobRow[]) {
    const mins = Math.round(((r.expires_at ?? now) - now) / 60_000);
    attention.push({
      job: toJobDto(r),
      severity: mins <= 0 ? 'critical' : 'warning',
      reason: mins <= 0 ? 'Confirmation overdue (will move to Manual Queue)' : `Confirmation expires in ${mins} min`,
    });
  }
  for (const r of ctx.db
    .prepare(
      `${JOB_SELECT} WHERE j.status NOT IN ('DELIVERED','CANCELLED','MANUAL_QUEUE')
       AND j.deadline_at IS NOT NULL AND j.deadline_at <= ? ORDER BY j.deadline_at`,
    )
    .all(now + SOON_MS) as JobRow[]) {
    const mins = Math.round(((r.deadline_at ?? now) - now) / 60_000);
    attention.push({
      job: toJobDto(r),
      severity: mins <= 0 ? 'critical' : 'warning',
      reason: mins <= 0 ? `Deadline passed ${-mins} min ago` : `Deadline in ${mins} min`,
    });
  }
  for (const r of ctx.db
    .prepare(`${JOB_SELECT} WHERE j.status = 'READY_FOR_ASSIGNMENT' AND j.updated_at <= ? ORDER BY j.updated_at`)
    .all(now - STALE_READY_MS) as JobRow[]) {
    const mins = Math.round((now - r.updated_at) / 60_000);
    attention.push({ job: toJobDto(r), severity: 'warning', reason: `Waiting for a rider for ${mins} min` });
  }

  // One entry per job: keep the most severe reason.
  const byJob = new Map<string, Attention>();
  for (const a of attention) {
    const prev = byJob.get(a.job.id);
    if (!prev || (prev.severity === 'warning' && a.severity === 'critical')) byJob.set(a.job.id, a);
  }

  const riders = listRiders(ctx);
  return {
    now,
    counts: {
      total: Object.values(counts).reduce((s, n) => s + (n ?? 0), 0),
      awaitingAssignment: c('NEW') + c('READY_FOR_ASSIGNMENT'),
      awaitingConfirmation: c('AWAITING_CONFIRMATION'),
      inProgress: c('ACCEPTED') + c('PICKED_UP'),
      manualQueue: c('MANUAL_QUEUE'),
      delivered: c('DELIVERED'),
      cancelled: c('CANCELLED'),
      byStatus: counts,
    },
    riders: {
      total: riders.length,
      available: riders.filter((r) => r.available).length,
      withFreeCapacity: riders.filter((r) => r.available && r.freeCapacity > 0).length,
    },
    needsAttention: [...byJob.values()].sort((a, b) =>
      a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1,
    ),
  };
}
