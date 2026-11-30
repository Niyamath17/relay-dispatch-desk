/**
 * Business-rule tests against the service layer (no HTTP), using an
 * in-memory database and a clock the test controls.
 *
 * Seed riders relevant to a CENTRAL → NORTH job:
 *   R1 Arjun   serves NORTH+CENTRAL, at NORTH,   capacity 3  → eligible
 *   R3 Karthik serves all zones,     at CENTRAL, capacity 2  → eligible, closest (top pick)
 *   R5 Ravi    serves NORTH+CENTRAL, OFF SHIFT               → excluded
 *   R6 Divya   serves CENTRAL only,  capacity 1              → excluded (zone)
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { makeCtx, newJob, jobInput, rider, eventTypes, DISPATCHER } from './helpers.js';
import { createJob } from '../src/services/jobService.js';
import { recommend } from '../src/services/recommendationService.js';
import { assign, confirm, reject } from '../src/services/assignmentService.js';
import { pickup, deliver, cancel } from '../src/services/deliveryService.js';
import { sweepExpiredAssignments } from '../src/services/timeoutService.js';
import { getAssignment, getJob } from '../src/services/repo.js';
import { DomainError } from '../src/domain/errors.js';

type Ctx = ReturnType<typeof makeCtx>;

function expectDomainError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe(code);
    return e as DomainError;
  }
  throw new Error(`expected DomainError ${code}, nothing was thrown`);
}

describe('job intake', () => {
  let ctx: Ctx;
  beforeEach(() => (ctx = makeCtx()));

  it('moves a new job to READY_FOR_ASSIGNMENT when riders can take it', () => {
    const job = newJob(ctx);
    expect(job.status).toBe('READY_FOR_ASSIGNMENT');
    expect(eventTypes(ctx, job.id)).toEqual(['JOB_CREATED', 'JOB_READY']);
  });

  it('a duplicate submission (same reference + data) returns the original job', () => {
    const input = jobInput();
    const first = createJob(ctx, input, DISPATCHER);
    const second = createJob(ctx, input, DISPATCHER);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.id).toBe(first.job.id);
    expect((ctx.db.prepare('SELECT count(*) n FROM jobs').get() as { n: number }).n).toBe(1);
  });

  it('a retried request with the same Idempotency-Key does not create a second job', () => {
    const input = jobInput({ idempotencyKey: 'key-1' });
    createJob(ctx, input, DISPATCHER);
    const again = createJob(ctx, input, DISPATCHER);
    expect(again.created).toBe(false);
    expect((ctx.db.prepare('SELECT count(*) n FROM jobs').get() as { n: number }).n).toBe(1);
  });

  it('refuses a reused reference with different details', () => {
    const input = jobInput();
    createJob(ctx, input, DISPATCHER);
    expectDomainError(() => createJob(ctx, { ...input, load: 2 }, DISPATCHER), 'CONFLICT');
  });

  it('rejects unknown zones and past deadlines', () => {
    expectDomainError(() => newJob(ctx, { pickupZone: 'MARS' }), 'VALIDATION_ERROR');
    expectDomainError(() => newJob(ctx, { deadlineAt: ctx.clock.now() - 1 }), 'VALIDATION_ERROR');
  });

  it('a job with no eligible rider stays unassigned in the Manual Queue', () => {
    // Load 6 is more than any rider can carry.
    const job = newJob(ctx, { load: 6 });
    expect(job.status).toBe('MANUAL_QUEUE');
    expect(job.manual_queue_reason).toBe('NO_ELIGIBLE_RIDER');
    expect(job.current_assignment_id).toBeNull();
    expect(recommend(ctx, job.id).eligible).toHaveLength(0);
  });
});

describe('recommendations', () => {
  let ctx: Ctx;
  beforeEach(() => (ctx = makeCtx()));

  it('ranks eligible riders and explains exclusions', () => {
    const job = newJob(ctx);
    const rec = recommend(ctx, job.id);
    expect(rec.eligible.map((c) => c.riderId)).toEqual(['R3', 'R1']);
    expect(rec.recommended).toBe('R3');
    expect(rec.eligible[0]!.reasons.join(' ')).toMatch(/min to pickup/);
    const r5 = rec.excluded.find((e) => e.riderId === 'R5')!;
    expect(r5.reasons.join()).toMatch(/unavailable/);
    const r6 = rec.excluded.find((e) => e.riderId === 'R6')!;
    expect(r6.reasons.join()).toMatch(/zone NORTH/);
  });

  it('does not recommend an unavailable rider', () => {
    const job = newJob(ctx);
    expect(recommend(ctx, job.id).eligible.map((c) => c.riderId)).not.toContain('R5');
  });

  it('does not recommend a rider without enough free capacity', () => {
    // R3 has capacity 2; a load-2 job fills it, so a second load-2 job must skip R3.
    const first = newJob(ctx, { load: 2 });
    assign(ctx, first.id, { riderId: 'R3' }, DISPATCHER);
    const second = newJob(ctx, { load: 2 });
    const rec = recommend(ctx, second.id);
    expect(rec.eligible.map((c) => c.riderId)).not.toContain('R3');
    expect(rec.excluded.find((e) => e.riderId === 'R3')!.reasons.join()).toMatch(/Insufficient capacity/);
  });

  it('prefers an idle rider over a busy one when otherwise similar', () => {
    const a = newJob(ctx);
    assign(ctx, a.id, { riderId: 'R3' }, DISPATCHER);
    const b = newJob(ctx);
    // R3 now has 1 active job and 0 headroom → R1 should win.
    expect(recommend(ctx, b.id).recommended).toBe('R1');
  });
});

describe('assignment', () => {
  let ctx: Ctx;
  beforeEach(() => (ctx = makeCtx()));

  it('assigns a job to an eligible rider and reserves capacity', () => {
    const job = newJob(ctx);
    const { job: after, assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    expect(after.status).toBe('AWAITING_CONFIRMATION');
    expect(assignment.status).toBe('PENDING');
    expect(assignment.expires_at).toBe(ctx.clock.now() + 120 * 60_000);
    expect(rider(ctx, 'R3').reserved_load).toBe(1);
    expect(eventTypes(ctx, job.id)).toContain('RIDER_ASSIGNED');
  });

  it('refuses an ineligible rider with the reason', () => {
    const job = newJob(ctx);
    const err = expectDomainError(() => assign(ctx, job.id, { riderId: 'R5' }, DISPATCHER), 'RIDER_NOT_ELIGIBLE');
    expect(err.message).toMatch(/unavailable/);
    expect(getJob(ctx, job.id).status).toBe('READY_FOR_ASSIGNMENT');
  });

  it('requires a reason to override the recommendation, and records it', () => {
    const job = newJob(ctx);
    expectDomainError(() => assign(ctx, job.id, { riderId: 'R1' }, DISPATCHER), 'OVERRIDE_REASON_REQUIRED');
    const { assignment } = assign(ctx, job.id, { riderId: 'R1', overrideReason: 'Customer asked for Arjun' }, DISPATCHER);
    expect(assignment.is_override).toBe(1);
    expect(assignment.override_reason).toBe('Customer asked for Arjun');
    expect(assignment.recommended_rider_id).toBe('R3');
  });

  it('two dispatchers assigning the same job: exactly one wins', () => {
    const job = newJob(ctx);
    // Both read version 2 (READY) and submit with it.
    const v = job.version;
    assign(ctx, job.id, { riderId: 'R3', expectedVersion: v }, 'dispatcher:alice');
    expectDomainError(
      () => assign(ctx, job.id, { riderId: 'R1', overrideReason: 'closer', expectedVersion: v }, 'dispatcher:bob'),
      'VERSION_CONFLICT',
    );
    const live = ctx.db
      .prepare(`SELECT count(*) n FROM assignments WHERE job_id = ? AND status IN ('PENDING','ACCEPTED')`)
      .get(job.id) as { n: number };
    expect(live.n).toBe(1);
    expect(rider(ctx, 'R1').reserved_load).toBe(0);
  });

  it('a repeated identical assign request is a no-op', () => {
    const job = newJob(ctx);
    const first = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    const again = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    expect(again.alreadyApplied).toBe(true);
    expect(again.assignment.id).toBe(first.assignment.id);
    expect(rider(ctx, 'R3').reserved_load).toBe(1);
  });

  it('reassigning a pending job cancels the old attempt and moves capacity', () => {
    const job = newJob(ctx);
    const first = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    // R3's capacity is freed first, so R3 is top again → choosing R1 is an override.
    const second = assign(ctx, job.id, { riderId: 'R1', overrideReason: 'R3 not answering phone' }, DISPATCHER);
    expect(getAssignment(ctx, first.assignment.id).status).toBe('CANCELLED');
    expect(second.assignment.status).toBe('PENDING');
    expect(rider(ctx, 'R3').reserved_load).toBe(0);
    expect(rider(ctx, 'R1').reserved_load).toBe(1);
  });
});

describe('delivery lifecycle', () => {
  let ctx: Ctx;
  beforeEach(() => (ctx = makeCtx()));

  it('a confirmed rider takes the job through pickup and delivery', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    expect(confirm(ctx, assignment.id).job.status).toBe('ACCEPTED');
    expect(pickup(ctx, job.id, 'rider:R3').job.status).toBe('PICKED_UP');
    expect(deliver(ctx, job.id, 'rider:R3').job.status).toBe('DELIVERED');
    expect(getAssignment(ctx, assignment.id).status).toBe('COMPLETED');
    expect(rider(ctx, 'R3').reserved_load).toBe(0);
    expect(rider(ctx, 'R3').current_zone).toBe('NORTH');
    expect(eventTypes(ctx, job.id)).toEqual([
      'JOB_CREATED',
      'JOB_READY',
      'RIDER_ASSIGNED',
      'RIDER_CONFIRMED',
      'PICKED_UP',
      'DELIVERED',
    ]);
  });

  it('cannot deliver before pickup', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    confirm(ctx, assignment.id);
    expectDomainError(() => deliver(ctx, job.id, DISPATCHER), 'INVALID_TRANSITION');
  });

  it('cannot pick up an unconfirmed job', () => {
    const job = newJob(ctx);
    assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    expectDomainError(() => pickup(ctx, job.id, DISPATCHER), 'INVALID_TRANSITION');
  });

  it('a cancelled job cannot continue, and cancelling releases capacity', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    cancel(ctx, job.id, 'Customer cancelled', DISPATCHER);
    expect(rider(ctx, 'R3').reserved_load).toBe(0);
    expect(getAssignment(ctx, assignment.id).status).toBe('CANCELLED');
    expectDomainError(() => confirm(ctx, assignment.id), 'INVALID_TRANSITION');
    expectDomainError(() => pickup(ctx, job.id, DISPATCHER), 'INVALID_TRANSITION');
    expectDomainError(() => assign(ctx, job.id, { riderId: 'R1' }, DISPATCHER), 'INVALID_TRANSITION');
  });

  it('cannot cancel after pickup', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    confirm(ctx, assignment.id);
    pickup(ctx, job.id, DISPATCHER);
    expectDomainError(() => cancel(ctx, job.id, 'oops', DISPATCHER), 'INVALID_TRANSITION');
  });

  it('pickup and deliver retries are harmless', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    confirm(ctx, assignment.id);
    pickup(ctx, job.id, DISPATCHER);
    expect(pickup(ctx, job.id, DISPATCHER).alreadyApplied).toBe(true);
    expect(eventTypes(ctx, job.id).filter((t) => t === 'PICKED_UP')).toHaveLength(1);
  });
});

describe('confirmation timeout and Manual Queue', () => {
  let ctx: Ctx;
  beforeEach(() => (ctx = makeCtx()));

  it('does nothing before the threshold', () => {
    const job = newJob(ctx);
    assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(119);
    expect(sweepExpiredAssignments(ctx).expired).toHaveLength(0);
    expect(getJob(ctx, job.id).status).toBe('AWAITING_CONFIRMATION');
  });

  it('moves an unconfirmed assignment to the Manual Queue after the threshold', () => {
    const job = newJob(ctx);
    assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(120);
    expect(sweepExpiredAssignments(ctx).expired).toHaveLength(1);
    const after = getJob(ctx, job.id);
    expect(after.status).toBe('MANUAL_QUEUE');
    expect(after.manual_queue_reason).toBe('CONFIRMATION_TIMEOUT');
    expect(after.current_assignment_id).toBeNull();
  });

  it('a timed-out assignment releases capacity and keeps its history', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    expect(rider(ctx, 'R3').reserved_load).toBe(1);
    ctx.clock.advanceMinutes(121);
    sweepExpiredAssignments(ctx);
    expect(rider(ctx, 'R3').reserved_load).toBe(0);
    const expired = getAssignment(ctx, assignment.id);
    expect(expired.status).toBe('EXPIRED');
    expect(expired.end_reason).toBe('CONFIRMATION_TIMEOUT');
    expect(eventTypes(ctx, job.id)).toEqual([
      'JOB_CREATED',
      'JOB_READY',
      'RIDER_ASSIGNED',
      'ASSIGNMENT_EXPIRED',
      'MOVED_TO_MANUAL_QUEUE',
    ]);
  });

  it('respects a configurable threshold', () => {
    ctx = makeCtx(5);
    const job = newJob(ctx);
    assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(5);
    sweepExpiredAssignments(ctx);
    expect(getJob(ctx, job.id).status).toBe('MANUAL_QUEUE');
  });

  it('sweeping twice does not double-process', () => {
    const job = newJob(ctx);
    assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(130);
    sweepExpiredAssignments(ctx);
    expect(sweepExpiredAssignments(ctx).expired).toHaveLength(0);
    expect(eventTypes(ctx, job.id).filter((t) => t === 'MOVED_TO_MANUAL_QUEUE')).toHaveLength(1);
  });

  it('a late confirmation (after the threshold, before the sweeper runs) is refused and the job goes to the queue', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(125);
    expectDomainError(() => confirm(ctx, assignment.id), 'INVALID_TRANSITION');
    expect(getJob(ctx, job.id).status).toBe('MANUAL_QUEUE');
    expect(rider(ctx, 'R3').reserved_load).toBe(0);
    // The sweeper arriving afterwards finds nothing to do.
    expect(sweepExpiredAssignments(ctx).expired).toHaveLength(0);
  });

  it('a confirmation that wins the race is not undone by a later sweep', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(119);
    confirm(ctx, assignment.id);
    ctx.clock.advanceMinutes(10);
    expect(sweepExpiredAssignments(ctx).expired).toHaveLength(0);
    expect(getJob(ctx, job.id).status).toBe('ACCEPTED');
  });

  it('a job in the Manual Queue can be reassigned and delivered', () => {
    const job = newJob(ctx);
    assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    ctx.clock.advanceMinutes(121);
    sweepExpiredAssignments(ctx);

    // R3 ignored it → penalised; R1 is now the top pick.
    const rec = recommend(ctx, job.id);
    expect(rec.recommended).toBe('R1');
    const { assignment } = assign(ctx, job.id, { riderId: 'R1' }, DISPATCHER);
    confirm(ctx, assignment.id);
    pickup(ctx, job.id, 'rider:R1');
    deliver(ctx, job.id, 'rider:R1');

    expect(getJob(ctx, job.id).status).toBe('DELIVERED');
    expect(eventTypes(ctx, job.id)).toContain('RIDER_REASSIGNED');
    const attempts = ctx.db.prepare('SELECT status FROM assignments WHERE job_id = ? ORDER BY assigned_at').all(job.id);
    expect(attempts).toEqual([{ status: 'EXPIRED' }, { status: 'COMPLETED' }]);
  });
});

describe('rider rejection', () => {
  let ctx: Ctx;
  beforeEach(() => (ctx = makeCtx()));

  it('moves the job to the Manual Queue, releases capacity, and excludes that rider next time', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    const res = reject(ctx, assignment.id, 'Bike puncture');
    expect(res.job.status).toBe('MANUAL_QUEUE');
    expect(res.job.manual_queue_reason).toBe('RIDER_REJECTED');
    expect(rider(ctx, 'R3').reserved_load).toBe(0);
    expect(getAssignment(ctx, assignment.id).end_reason).toBe('Bike puncture');
    const rec = recommend(ctx, job.id);
    expect(rec.eligible.map((c) => c.riderId)).not.toContain('R3');
    expect(rec.excluded.find((e) => e.riderId === 'R3')!.reasons).toContain('Already rejected this job');
  });

  it('cannot confirm after rejecting', () => {
    const job = newJob(ctx);
    const { assignment } = assign(ctx, job.id, { riderId: 'R3' }, DISPATCHER);
    reject(ctx, assignment.id, undefined);
    expectDomainError(() => confirm(ctx, assignment.id), 'INVALID_TRANSITION');
  });
});
