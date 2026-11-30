import type { Assignment } from '../domain/types.js';
import { expireAssignment } from './assignmentService.js';
import type { ServiceContext } from './repo.js';

export interface SweepResult {
  checkedAt: number;
  expired: { assignmentId: string; jobId: string; riderId: string }[];
}

/**
 * Finds PENDING assignments past their expires_at and expires each one in its
 * own transaction (one bad row can't block the rest). Uses the partial index
 * ix_assignments_pending_expiry, so it stays cheap however many jobs exist.
 *
 * Idempotent: running it twice, or at the same moment as a rider confirming,
 * can't double-process an assignment (see expireAssignment / endAssignment).
 */
export function sweepExpiredAssignments(ctx: ServiceContext): SweepResult {
  const now = ctx.clock.now();
  const due = ctx.db
    .prepare(`SELECT * FROM assignments WHERE status = 'PENDING' AND expires_at <= ? ORDER BY expires_at`)
    .all(now) as Assignment[];

  const expired: SweepResult['expired'] = [];
  for (const a of due) {
    try {
      if (expireAssignment(ctx, a.id, 'system:timeout-sweeper')) {
        expired.push({ assignmentId: a.id, jobId: a.job_id, riderId: a.rider_id });
      }
    } catch (err) {
      // Log and continue; the next sweep retries it.
      console.error(`[sweeper] failed to expire ${a.id}:`, err);
    }
  }
  return { checkedAt: now, expired };
}

/** Starts the background sweeper. Returns a stop function. */
export function startSweeper(ctx: ServiceContext, intervalMs: number): () => void {
  const timer = setInterval(() => {
    const result = sweepExpiredAssignments(ctx);
    if (result.expired.length) {
      console.log(`[sweeper] moved ${result.expired.length} job(s) to the Manual Queue`);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
