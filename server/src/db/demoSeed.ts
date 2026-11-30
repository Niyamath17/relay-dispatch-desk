/**
 * Demo scenario: realistic jobs in every state, created THROUGH the services
 * (not raw INSERTs), so every job has a genuine event history.
 *
 * We run the services on a FixedClock that starts 4 hours in the past and
 * step it forward, so timestamps and the overdue assignment look real.
 */
import type { DB } from './connection.js';
import { FixedClock } from '../clock.js';
import type { ServiceContext } from '../services/repo.js';
import { createJob, type CreateJobInput } from '../services/jobService.js';
import { recommend } from '../services/recommendationService.js';
import { assign, confirm, reject } from '../services/assignmentService.js';
import { pickup, deliver, cancel } from '../services/deliveryService.js';
import { sweepExpiredAssignments } from '../services/timeoutService.js';

const MIN = 60_000;
const OPS = 'dispatcher:seed';

export function seedDemoJobs(db: DB, now: number, timeoutMinutes: number): void {
  const clock = new FixedClock(now - 240 * MIN);
  const ctx: ServiceContext = { db, clock, confirmationTimeoutMinutes: timeoutMinutes };
  const at = (minutesAgo: number) => clock.set(now - minutesAgo * MIN);

  const make = (ref: string, o: Partial<CreateJobInput> = {}) =>
    createJob(
      ctx,
      { reference: ref, pickupZone: 'CENTRAL', deliveryZone: 'NORTH', load: 1, priority: 'NORMAL', deadlineAt: null, ...o },
      OPS,
    ).job;
  const assignTop = (jobId: string) => {
    const top = recommend(ctx, jobId).recommended;
    if (!top) throw new Error(`seed: no rider for ${jobId}`);
    return assign(ctx, jobId, { riderId: top }, OPS).assignment;
  };

  // 1. Delivered end to end.
  at(230);
  const j1 = make('ORD-1001', { pickupZone: 'SOUTH', deliveryZone: 'EAST', load: 2 });
  at(225);
  const a1 = assignTop(j1.id);
  at(215);
  confirm(ctx, a1.id);
  at(190);
  pickup(ctx, j1.id, `rider:${a1.rider_id}`);
  at(160);
  deliver(ctx, j1.id, `rider:${a1.rider_id}`);

  // 2. Old timeout → Manual Queue (history shows the expired attempt).
  at(200);
  const j2 = make('ORD-1002', { pickupZone: 'WEST', deliveryZone: 'NORTH', priority: 'HIGH' });
  at(195);
  assignTop(j2.id);
  at(195 - timeoutMinutes - 1);
  sweepExpiredAssignments(ctx);

  // 3. Cancelled after being assigned.
  at(150);
  const j3 = make('ORD-1003', { pickupZone: 'EAST', deliveryZone: 'WEST' });
  at(148);
  assignTop(j3.id);
  at(140);
  cancel(ctx, j3.id, 'Customer cancelled the order by phone', OPS);

  // 4. Overdue right now: assigned > timeout ago and never confirmed.
  //    The background sweeper moves it to the Manual Queue within seconds of startup.
  at(timeoutMinutes + 15);
  const j4 = make('ORD-1004', { pickupZone: 'CENTRAL', deliveryZone: 'SOUTH', load: 2 });
  assignTop(j4.id);

  // 5. Picked up, on the way.
  at(70);
  const j5 = make('ORD-1005', { pickupZone: 'EAST', deliveryZone: 'CENTRAL', load: 2, deadlineAt: now + 40 * MIN });
  const a5 = assignTop(j5.id);
  at(60);
  confirm(ctx, a5.id);
  at(35);
  pickup(ctx, j5.id, `rider:${a5.rider_id}`);

  // 6. Rider rejected → Manual Queue.
  at(55);
  const j6 = make('ORD-1006', { pickupZone: 'SOUTH', deliveryZone: 'SOUTH', priority: 'HIGH' });
  const a6 = assignTop(j6.id);
  at(45);
  reject(ctx, a6.id, 'Vehicle breakdown');

  // 7. Accepted, not yet picked up.
  at(40);
  const j7 = make('ORD-1007', { pickupZone: 'WEST', deliveryZone: 'WEST', load: 1 });
  const a7 = assignTop(j7.id);
  at(30);
  confirm(ctx, a7.id);

  // 8. Awaiting confirmation, expires in ~5 minutes (watch it time out live).
  at(timeoutMinutes - 5);
  const j8 = make('ORD-1008', { pickupZone: 'NORTH', deliveryZone: 'CENTRAL', priority: 'URGENT' });
  assignTop(j8.id);

  // 9. Awaiting confirmation, fresh.
  at(10);
  const j9 = make('ORD-1009', { pickupZone: 'CENTRAL', deliveryZone: 'CENTRAL' });
  assignTop(j9.id);

  // 10. Nobody can carry it (load 6 > every rider's capacity) → Manual Queue at intake.
  at(25);
  make('ORD-1010', { pickupZone: 'NORTH', deliveryZone: 'SOUTH', load: 6, notes: 'Furniture: needs a van' });

  // 11–15. Ready for assignment, varied.
  at(28);
  make('ORD-1011', { pickupZone: 'CENTRAL', deliveryZone: 'NORTH', priority: 'NORMAL' }); // waiting a while
  at(8);
  make('ORD-1012', { pickupZone: 'EAST', deliveryZone: 'WEST', priority: 'URGENT', deadlineAt: now + 25 * MIN });
  at(6);
  make('ORD-1013', { pickupZone: 'SOUTH', deliveryZone: 'EAST', load: 2, priority: 'HIGH', deadlineAt: now + 120 * MIN });
  at(4);
  make('ORD-1014', { pickupZone: 'WEST', deliveryZone: 'NORTH', priority: 'LOW' });
  at(2);
  make('ORD-1015', { pickupZone: 'CENTRAL', deliveryZone: 'SOUTH', load: 2, notes: 'Fragile: handle with care' });
}
