import type { Actor, Job } from '../domain/types.js';
import { DomainError } from '../domain/errors.js';
import {
  assertVersion,
  changeJobStatus,
  endAssignment,
  getJob,
  liveAssignmentFor,
  recordEvent,
  type ServiceContext,
} from './repo.js';

export interface DeliveryResult {
  job: Job;
  alreadyApplied: boolean;
}

/** Rider collected the parcel. ACCEPTED → PICKED_UP. */
export function pickup(ctx: ServiceContext, jobId: string, actor: Actor, expectedVersion?: number): DeliveryResult {
  return ctx.db.transaction((): DeliveryResult => {
    const job = getJob(ctx, jobId);
    if (job.status === 'PICKED_UP') return { job, alreadyApplied: true }; // retried request
    assertVersion(job, expectedVersion);
    const a = liveAssignmentFor(ctx, job.id);
    const next = changeJobStatus(ctx, job, 'PICKED_UP', {
      type: 'PICKED_UP',
      actor,
      details: { assignmentId: a?.id, riderId: a?.rider_id, zone: job.pickup_zone },
    });
    if (a) ctx.db.prepare('UPDATE riders SET current_zone = ? WHERE id = ?').run(job.pickup_zone, a.rider_id);
    return { job: next, alreadyApplied: false };
  })();
}

/** Parcel delivered. PICKED_UP → DELIVERED; assignment completed and capacity released. */
export function deliver(ctx: ServiceContext, jobId: string, actor: Actor, expectedVersion?: number): DeliveryResult {
  return ctx.db.transaction((): DeliveryResult => {
    const job = getJob(ctx, jobId);
    if (job.status === 'DELIVERED') return { job, alreadyApplied: true };
    assertVersion(job, expectedVersion);
    const a = liveAssignmentFor(ctx, job.id);
    // Validate the transition BEFORE touching the assignment.
    const next = changeJobStatus(ctx, job, 'DELIVERED', {
      type: 'DELIVERED',
      actor,
      details: { assignmentId: a?.id, riderId: a?.rider_id, zone: job.delivery_zone },
    });
    if (a) {
      endAssignment(ctx, a, 'COMPLETED', 'DELIVERED');
      ctx.db.prepare('UPDATE riders SET current_zone = ? WHERE id = ?').run(job.delivery_zone, a.rider_id);
    }
    return { job: next, alreadyApplied: false };
  })();
}

/**
 * Cancel a job before pickup. Any live assignment is cancelled and its
 * capacity released. After pickup cancellation is refused by the state machine.
 */
export function cancel(
  ctx: ServiceContext,
  jobId: string,
  reason: string,
  actor: Actor,
  expectedVersion?: number,
): DeliveryResult {
  if (!reason?.trim()) throw new DomainError('VALIDATION_ERROR', 'A cancellation reason is required');
  return ctx.db.transaction((): DeliveryResult => {
    const job = getJob(ctx, jobId);
    if (job.status === 'CANCELLED') return { job, alreadyApplied: true };
    assertVersion(job, expectedVersion);
    const a = liveAssignmentFor(ctx, job.id);
    const next = changeJobStatus(
      ctx,
      job,
      'CANCELLED',
      {
        type: 'JOB_CANCELLED',
        actor,
        details: { reason: reason.trim(), assignmentId: a?.id, riderId: a?.rider_id },
      },
      { current_assignment_id: null, manual_queue_reason: null },
    );
    if (a) {
      endAssignment(ctx, a, 'CANCELLED', 'JOB_CANCELLED');
      recordEvent(ctx, {
        jobId: job.id,
        type: 'ASSIGNMENT_CANCELLED',
        actor,
        details: { assignmentId: a.id, riderId: a.rider_id, reason: 'JOB_CANCELLED', releasedLoad: a.reserved_load },
      });
    }
    return { job: next, alreadyApplied: false };
  })();
}
