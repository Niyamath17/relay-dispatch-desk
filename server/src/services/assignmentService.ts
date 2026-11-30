import type { Actor, Assignment, Job } from '../domain/types.js';
import { MANUAL_QUEUE_REASONS } from '../domain/types.js';
import { DomainError } from '../domain/errors.js';
import { ASSIGNABLE_STATUSES } from '../domain/stateMachine.js';
import {
  assertVersion,
  changeJobStatus,
  endAssignment,
  getAssignment,
  getJob,
  liveAssignmentFor,
  newId,
  recordEvent,
  reserveCapacity,
  type ServiceContext,
} from './repo.js';
import { rankForJob } from './recommendationService.js';

export interface AssignInput {
  riderId: string;
  overrideReason?: string | null;
  expectedVersion?: number;
}

export interface AssignResult {
  job: Job;
  assignment: Assignment;
  /** true = identical retry of an assignment that already exists; nothing changed. */
  alreadyApplied: boolean;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/**
 * Assign (or reassign) a rider. Everything happens in ONE transaction:
 * cancel any pending attempt → re-rank → check eligibility → reserve capacity
 * → insert the attempt → move the job. If any step fails, nothing is written.
 */
export function assign(ctx: ServiceContext, jobId: string, input: AssignInput, actor: Actor): AssignResult {
  try {
    return ctx.db.transaction((): AssignResult => {
      let job = getJob(ctx, jobId);

      // Retry of the exact same assignment (e.g. a double-click or network retry): no-op.
      const live = liveAssignmentFor(ctx, job.id);
      if (live && live.status === 'PENDING' && live.rider_id === input.riderId) {
        return { job, assignment: live, alreadyApplied: true };
      }

      assertVersion(job, input.expectedVersion);
      if (!ASSIGNABLE_STATUSES.includes(job.status)) {
        throw new DomainError('INVALID_TRANSITION', `Cannot assign a job that is ${job.status}`, {
          status: job.status,
        });
      }

      // Reassigning while a rider still has it pending: withdraw that offer first
      // so its capacity is released before we rank again.
      const previousAttempts = (
        ctx.db.prepare('SELECT count(*) AS n FROM assignments WHERE job_id = ?').get(job.id) as {
          n: number;
        }
      ).n;
      if (live) {
        endAssignment(ctx, live, 'CANCELLED', 'REASSIGNED_BY_DISPATCHER');
        recordEvent(ctx, {
          jobId: job.id,
          type: 'ASSIGNMENT_CANCELLED',
          actor,
          details: { assignmentId: live.id, riderId: live.rider_id, reason: 'REASSIGNED_BY_DISPATCHER' },
        });
      }

      const ranking = rankForJob(ctx, job);
      const candidate = ranking.eligible.find((c) => c.riderId === input.riderId);
      if (!candidate) {
        const excluded = ranking.excluded.find((e) => e.riderId === input.riderId);
        if (!excluded) throw new DomainError('NOT_FOUND', `Rider ${input.riderId} not found`);
        throw new DomainError(
          'RIDER_NOT_ELIGIBLE',
          `Rider ${excluded.riderName} cannot take this job: ${excluded.reasons.join('; ')}`,
          { riderId: input.riderId, reasons: excluded.reasons },
        );
      }

      const top = ranking.eligible[0]!;
      const isOverride = top.riderId !== input.riderId;
      const overrideReason = input.overrideReason?.trim() || null;
      if (isOverride && !overrideReason) {
        throw new DomainError(
          'OVERRIDE_REASON_REQUIRED',
          `${top.riderName} is the recommended rider. Give a reason to choose ${candidate.riderName} instead.`,
          { recommendedRiderId: top.riderId },
        );
      }

      reserveCapacity(ctx, input.riderId, job.load);

      const now = ctx.clock.now();
      const assignmentId = newId('asg');
      const expiresAt = now + ctx.confirmationTimeoutMinutes * 60_000;
      ctx.db
        .prepare(
          `INSERT INTO assignments (id, job_id, rider_id, status, reserved_load, assigned_by,
             recommended_rider_id, is_override, override_reason, assigned_at, expires_at)
           VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          assignmentId,
          job.id,
          input.riderId,
          job.load,
          actor,
          top.riderId,
          isOverride ? 1 : 0,
          isOverride ? overrideReason : null,
          now,
          expiresAt,
        );

      job = changeJobStatus(
        ctx,
        job,
        'AWAITING_CONFIRMATION',
        {
          type: previousAttempts > 0 ? 'RIDER_REASSIGNED' : 'RIDER_ASSIGNED',
          actor,
          details: {
            assignmentId,
            riderId: candidate.riderId,
            riderName: candidate.riderName,
            rank: candidate.rank,
            score: candidate.score,
            recommendedRiderId: top.riderId,
            override: isOverride,
            overrideReason: isOverride ? overrideReason : undefined,
            expiresAt,
            // Snapshot of what the dispatcher saw, so the decision can be audited later.
            topCandidates: ranking.eligible
              .slice(0, 3)
              .map((c) => ({ riderId: c.riderId, rank: c.rank, score: c.score })),
          },
        },
        { current_assignment_id: assignmentId, manual_queue_reason: null },
      );

      return { job, assignment: getAssignment(ctx, assignmentId), alreadyApplied: false };
    })();
  } catch (err) {
    // Last line of defence: the partial UNIQUE index caught a second live assignment.
    if (isUniqueViolation(err)) {
      throw new DomainError('CONFLICT', 'This job was just assigned by someone else. Refresh and try again.');
    }
    throw err;
  }
}

/**
 * Expire one overdue PENDING assignment and move its job to the Manual Queue.
 * Safe to call from the sweeper and from confirm/reject at the same time:
 * the status-guarded UPDATE in endAssignment() lets exactly one caller win.
 */
export function expireAssignment(ctx: ServiceContext, assignmentId: string, actor: Actor): boolean {
  return ctx.db.transaction((): boolean => {
    const a = getAssignment(ctx, assignmentId);
    if (a.status !== 'PENDING' || a.expires_at > ctx.clock.now()) return false;
    if (!endAssignment(ctx, a, 'EXPIRED', 'CONFIRMATION_TIMEOUT')) return false;

    const job = getJob(ctx, a.job_id);
    const waitedMinutes = Math.round((ctx.clock.now() - a.assigned_at) / 60_000);
    recordEvent(ctx, {
      jobId: job.id,
      type: 'ASSIGNMENT_EXPIRED',
      actor,
      details: {
        assignmentId: a.id,
        riderId: a.rider_id,
        assignedAt: a.assigned_at,
        expiresAt: a.expires_at,
        waitedMinutes,
        releasedLoad: a.reserved_load,
      },
    });
    changeJobStatus(
      ctx,
      job,
      'MANUAL_QUEUE',
      {
        type: 'MOVED_TO_MANUAL_QUEUE',
        actor,
        details: {
          reason: MANUAL_QUEUE_REASONS.CONFIRMATION_TIMEOUT,
          message: `Rider ${a.rider_id} did not confirm within ${ctx.confirmationTimeoutMinutes} minutes`,
          assignmentId: a.id,
        },
      },
      { current_assignment_id: null, manual_queue_reason: MANUAL_QUEUE_REASONS.CONFIRMATION_TIMEOUT },
    );
    return true;
  })();
}

/**
 * Common guard for rider responses. If the assignment is already past its
 * deadline we expire it first (and commit that), then report the conflict,
 * so the outcome never depends on whether the sweeper has run yet.
 */
function guardPending(ctx: ServiceContext, assignmentId: string): Assignment {
  const a = getAssignment(ctx, assignmentId);
  if (a.status === 'PENDING' && a.expires_at <= ctx.clock.now()) {
    expireAssignment(ctx, a.id, 'system:timeout-check');
    throw new DomainError(
      'INVALID_TRANSITION',
      'This assignment expired before the rider responded; the job is in the Manual Queue.',
      { assignmentId, assignmentStatus: 'EXPIRED' },
    );
  }
  return a;
}

export function confirm(ctx: ServiceContext, assignmentId: string, actor?: Actor): AssignResult {
  guardPending(ctx, assignmentId);
  return ctx.db.transaction((): AssignResult => {
    const a = getAssignment(ctx, assignmentId);
    const who = actor ?? `rider:${a.rider_id}`;
    let job = getJob(ctx, a.job_id);
    if (a.status === 'ACCEPTED') return { job, assignment: a, alreadyApplied: true };
    if (a.status !== 'PENDING') {
      throw new DomainError('INVALID_TRANSITION', `Assignment is ${a.status}; it can no longer be confirmed`, {
        assignmentStatus: a.status,
      });
    }
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare(`UPDATE assignments SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING'`)
      .run(now, a.id);
    if (res.changes === 0) throw new DomainError('CONFLICT', 'Assignment changed concurrently');
    job = changeJobStatus(ctx, job, 'ACCEPTED', {
      type: 'RIDER_CONFIRMED',
      actor: who,
      details: {
        assignmentId: a.id,
        riderId: a.rider_id,
        responseMinutes: Math.round((now - a.assigned_at) / 60_000),
      },
    });
    return { job, assignment: getAssignment(ctx, a.id), alreadyApplied: false };
  })();
}

/**
 * Rejection policy: the job goes straight to the Manual Queue (same as a
 * timeout) rather than auto-offering the next rider. A rejection usually
 * means something is off (wrong address, vehicle, zone), so a human looks
 * at it. The rejecting rider is then excluded from recommendations for this job.
 */
export function reject(
  ctx: ServiceContext,
  assignmentId: string,
  reason: string | undefined,
  actor?: Actor,
): AssignResult {
  guardPending(ctx, assignmentId);
  return ctx.db.transaction((): AssignResult => {
    const a = getAssignment(ctx, assignmentId);
    const who = actor ?? `rider:${a.rider_id}`;
    const job = getJob(ctx, a.job_id);
    if (a.status === 'REJECTED') return { job, assignment: a, alreadyApplied: true };
    if (a.status !== 'PENDING') {
      throw new DomainError('INVALID_TRANSITION', `Assignment is ${a.status}; it can no longer be rejected`, {
        assignmentStatus: a.status,
      });
    }
    const why = reason?.trim() || 'No reason given';
    if (!endAssignment(ctx, a, 'REJECTED', why)) {
      throw new DomainError('CONFLICT', 'Assignment changed concurrently');
    }
    recordEvent(ctx, {
      jobId: job.id,
      type: 'RIDER_REJECTED',
      actor: who,
      details: { assignmentId: a.id, riderId: a.rider_id, reason: why, releasedLoad: a.reserved_load },
    });
    const next = changeJobStatus(
      ctx,
      job,
      'MANUAL_QUEUE',
      {
        type: 'MOVED_TO_MANUAL_QUEUE',
        actor: 'system:dispatch',
        details: {
          reason: MANUAL_QUEUE_REASONS.RIDER_REJECTED,
          message: `Rider ${a.rider_id} rejected: ${why}`,
          assignmentId: a.id,
        },
      },
      { current_assignment_id: null, manual_queue_reason: MANUAL_QUEUE_REASONS.RIDER_REJECTED },
    );
    return { job: next, assignment: getAssignment(ctx, a.id), alreadyApplied: false };
  })();
}
