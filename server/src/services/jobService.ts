import type { Actor, Job, Priority } from '../domain/types.js';
import { MANUAL_QUEUE_REASONS } from '../domain/types.js';
import { DomainError } from '../domain/errors.js';
import { changeJobStatus, getJob, newId, recordEvent, type ServiceContext } from './repo.js';
import { rankForJob } from './recommendationService.js';

export interface CreateJobInput {
  reference: string;
  pickupZone: string;
  deliveryZone: string;
  load: number;
  priority: Priority;
  deadlineAt: number | null;
  notes?: string | null;
  idempotencyKey?: string | null;
}

export interface CreateJobResult {
  job: Job;
  /** false = this was a repeat of an earlier request; nothing new was created. */
  created: boolean;
}

/** Fields that define "the same job" when a request is repeated. */
function samePayload(job: Job, input: CreateJobInput): boolean {
  return (
    job.reference === input.reference &&
    job.pickup_zone === input.pickupZone &&
    job.delivery_zone === input.deliveryZone &&
    job.load === input.load &&
    job.priority === input.priority &&
    job.deadline_at === input.deadlineAt
  );
}

/**
 * Duplicate protection, two layers:
 *  - Idempotency-Key (client retry of the same HTTP request) and
 *  - order reference (the business identity; UNIQUE in the DB).
 * A repeat with identical data returns the original job (created=false).
 * A repeat with DIFFERENT data is a real conflict and is refused.
 * The UNIQUE constraints back this up if two inserts race.
 */
export function createJob(ctx: ServiceContext, input: CreateJobInput, actor: Actor): CreateJobResult {
  return ctx.db.transaction((): CreateJobResult => {
    const existing =
      (input.idempotencyKey
        ? (ctx.db.prepare('SELECT * FROM jobs WHERE idempotency_key = ?').get(input.idempotencyKey) as
            | Job
            | undefined)
        : undefined) ??
      (ctx.db.prepare('SELECT * FROM jobs WHERE reference = ?').get(input.reference) as
        | Job
        | undefined);

    if (existing) {
      if (samePayload(existing, input)) return { job: existing, created: false };
      throw new DomainError(
        'CONFLICT',
        existing.reference === input.reference
          ? `Order ${input.reference} already exists with different details`
          : `Idempotency key was already used for order ${existing.reference}`,
        { existingJobId: existing.id },
      );
    }

    const zones = ctx.db
      .prepare('SELECT id FROM zones WHERE id IN (?, ?)')
      .all(input.pickupZone, input.deliveryZone) as { id: string }[];
    const known = new Set(zones.map((z) => z.id));
    for (const z of [input.pickupZone, input.deliveryZone]) {
      if (!known.has(z)) throw new DomainError('VALIDATION_ERROR', `Unknown zone ${z}`, { zone: z });
    }
    const now = ctx.clock.now();
    if (input.deadlineAt !== null && input.deadlineAt <= now) {
      throw new DomainError('VALIDATION_ERROR', 'Deadline must be in the future');
    }

    const id = newId('job');
    ctx.db
      .prepare(
        `INSERT INTO jobs (id, reference, idempotency_key, pickup_zone, delivery_zone, load, priority,
                           deadline_at, status, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?, ?)`,
      )
      .run(
        id,
        input.reference,
        input.idempotencyKey ?? null,
        input.pickupZone,
        input.deliveryZone,
        input.load,
        input.priority,
        input.deadlineAt,
        input.notes ?? null,
        now,
        now,
      );
    recordEvent(ctx, {
      jobId: id,
      type: 'JOB_CREATED',
      actor,
      to: 'NEW',
      details: {
        reference: input.reference,
        pickupZone: input.pickupZone,
        deliveryZone: input.deliveryZone,
        load: input.load,
        priority: input.priority,
        deadlineAt: input.deadlineAt,
      },
    });

    // Intake check: can anyone take this right now? If not, flag it for a
    // human immediately instead of letting it sit in READY unnoticed.
    let job = getJob(ctx, id);
    const ranking = rankForJob(ctx, job);
    if (ranking.eligible.length > 0) {
      job = changeJobStatus(ctx, job, 'READY_FOR_ASSIGNMENT', {
        type: 'JOB_READY',
        actor: 'system:intake',
        details: { eligibleRiders: ranking.eligible.length },
      });
    } else {
      job = changeJobStatus(
        ctx,
        job,
        'MANUAL_QUEUE',
        {
          type: 'MOVED_TO_MANUAL_QUEUE',
          actor: 'system:intake',
          details: {
            reason: MANUAL_QUEUE_REASONS.NO_ELIGIBLE_RIDER,
            excluded: ranking.excluded,
          },
        },
        { manual_queue_reason: MANUAL_QUEUE_REASONS.NO_ELIGIBLE_RIDER },
      );
    }
    return { job, created: true };
  })();
}
