import { openDatabase } from '../src/db/connection.js';
import { seedReferenceData } from '../src/db/seedData.js';
import { FixedClock } from '../src/clock.js';
import type { ServiceContext } from '../src/services/repo.js';
import { createJob, type CreateJobInput } from '../src/services/jobService.js';

export const T0 = Date.UTC(2026, 0, 1, 9, 0);
export const DISPATCHER = 'dispatcher:test';

export function makeCtx(timeoutMinutes = 120): ServiceContext & { clock: FixedClock } {
  const db = openDatabase(':memory:');
  seedReferenceData(db, T0);
  return { db, clock: new FixedClock(T0), confirmationTimeoutMinutes: timeoutMinutes };
}

let seq = 0;
export function jobInput(overrides: Partial<CreateJobInput> = {}): CreateJobInput {
  seq += 1;
  return {
    reference: `ORD-${seq}`,
    pickupZone: 'CENTRAL',
    deliveryZone: 'NORTH',
    load: 1,
    priority: 'NORMAL',
    deadlineAt: null,
    ...overrides,
  };
}

export function newJob(ctx: ServiceContext, overrides: Partial<CreateJobInput> = {}) {
  return createJob(ctx, jobInput(overrides), DISPATCHER).job;
}

export function rider(ctx: ServiceContext, id: string) {
  return ctx.db.prepare('SELECT * FROM riders WHERE id = ?').get(id) as {
    reserved_load: number;
    capacity: number;
    current_zone: string;
  };
}

export function eventTypes(ctx: ServiceContext, jobId: string): string[] {
  return (ctx.db.prepare('SELECT type FROM job_events WHERE job_id = ? ORDER BY id').all(jobId) as { type: string }[]).map(
    (e) => e.type,
  );
}
