/**
 * Small data-access helpers shared by the services. Plain SQL, no ORM:
 * the queries are few, and seeing the exact SQL makes the locking and
 * conditional-update tricks obvious to a reviewer.
 */
import { randomUUID } from 'node:crypto';
import type { DB } from '../db/connection.js';
import type { Clock } from '../clock.js';
import type { Actor, Assignment, EventType, Job, JobStatus, Rider } from '../domain/types.js';
import { DomainError, notFound } from '../domain/errors.js';
import { assertTransition } from '../domain/stateMachine.js';

export interface ServiceContext {
  db: DB;
  clock: Clock;
  confirmationTimeoutMinutes: number;
}

export const newId = (prefix: string) => `${prefix}_${randomUUID().slice(0, 8)}`;

export function getJob(ctx: ServiceContext, id: string): Job {
  const job = ctx.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Job | undefined;
  if (!job) throw notFound('Job', id);
  return job;
}

export function findJob(ctx: ServiceContext, id: string): Job | undefined {
  return ctx.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Job | undefined;
}

export function getRider(ctx: ServiceContext, id: string): Rider {
  const rider = ctx.db.prepare('SELECT * FROM riders WHERE id = ?').get(id) as Rider | undefined;
  if (!rider) throw notFound('Rider', id);
  return rider;
}

export function getAssignment(ctx: ServiceContext, id: string): Assignment {
  const a = ctx.db.prepare('SELECT * FROM assignments WHERE id = ?').get(id) as
    | Assignment
    | undefined;
  if (!a) throw notFound('Assignment', id);
  return a;
}

export function liveAssignmentFor(ctx: ServiceContext, jobId: string): Assignment | undefined {
  return ctx.db
    .prepare(`SELECT * FROM assignments WHERE job_id = ? AND status IN ('PENDING','ACCEPTED')`)
    .get(jobId) as Assignment | undefined;
}

export function assertVersion(job: Job, expectedVersion: number | undefined): void {
  if (expectedVersion !== undefined && expectedVersion !== job.version) {
    throw new DomainError(
      'VERSION_CONFLICT',
      `Job ${job.reference} was changed by someone else (version ${job.version}, you had ${expectedVersion}). Refresh and try again.`,
      { currentVersion: job.version, expectedVersion },
    );
  }
}

export function recordEvent(
  ctx: ServiceContext,
  e: {
    jobId: string;
    type: EventType;
    actor: Actor;
    from?: JobStatus | null;
    to?: JobStatus | null;
    details?: Record<string, unknown>;
  },
): void {
  ctx.db
    .prepare(
      `INSERT INTO job_events (job_id, type, from_status, to_status, actor, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      e.jobId,
      e.type,
      e.from ?? null,
      e.to ?? null,
      e.actor,
      JSON.stringify(e.details ?? {}),
      ctx.clock.now(),
    );
}

/**
 * The single way a job's status changes:
 *  1. validate against the state machine,
 *  2. conditional UPDATE guarded by the version we read (optimistic lock),
 *  3. append the audit event — all inside the caller's transaction.
 * If another writer got there first, the UPDATE matches 0 rows and we abort.
 */
export function changeJobStatus(
  ctx: ServiceContext,
  job: Job,
  to: JobStatus,
  event: { type: EventType; actor: Actor; details?: Record<string, unknown> },
  fields: Partial<Pick<Job, 'current_assignment_id' | 'manual_queue_reason'>> = {},
): Job {
  assertTransition(job.status, to);
  const now = ctx.clock.now();
  const next: Job = { ...job, ...fields, status: to, version: job.version + 1, updated_at: now };
  const res = ctx.db
    .prepare(
      `UPDATE jobs SET status = ?, current_assignment_id = ?, manual_queue_reason = ?,
              version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(next.status, next.current_assignment_id, next.manual_queue_reason, now, job.id, job.version);
  if (res.changes === 0) {
    throw new DomainError('VERSION_CONFLICT', `Job ${job.reference} changed concurrently`, {
      jobId: job.id,
    });
  }
  recordEvent(ctx, { jobId: job.id, from: job.status, to, ...event });
  return next;
}

/** Reserve load on a rider. The WHERE clause re-checks availability and free capacity atomically. */
export function reserveCapacity(ctx: ServiceContext, riderId: string, load: number): void {
  const res = ctx.db
    .prepare(
      `UPDATE riders SET reserved_load = reserved_load + ?
       WHERE id = ? AND available = 1 AND capacity - reserved_load >= ?`,
    )
    .run(load, riderId, load);
  if (res.changes === 0) {
    throw new DomainError('RIDER_NOT_ELIGIBLE', `Rider ${riderId} no longer has capacity`, {
      riderId,
    });
  }
}

export function releaseCapacity(ctx: ServiceContext, riderId: string, load: number): void {
  // MAX(0, ..) is belt-and-braces; the CHECK constraint would also reject a negative value.
  ctx.db
    .prepare(`UPDATE riders SET reserved_load = MAX(0, reserved_load - ?) WHERE id = ?`)
    .run(load, riderId);
}

/**
 * End a live assignment (PENDING or ACCEPTED) and give back its capacity.
 * Guarded by the expected status, so two callers can't both end it.
 * Returns false if it was already ended by someone else.
 */
export function endAssignment(
  ctx: ServiceContext,
  a: Assignment,
  status: 'REJECTED' | 'EXPIRED' | 'CANCELLED' | 'COMPLETED',
  reason: string,
): boolean {
  const now = ctx.clock.now();
  const res = ctx.db
    .prepare(
      `UPDATE assignments SET status = ?, ended_at = ?, end_reason = ?,
              responded_at = COALESCE(responded_at, CASE WHEN ? = 'REJECTED' THEN ? END)
       WHERE id = ? AND status = ?`,
    )
    .run(status, now, reason, status, now, a.id, a.status);
  if (res.changes === 0) return false;
  releaseCapacity(ctx, a.rider_id, a.reserved_load);
  return true;
}
