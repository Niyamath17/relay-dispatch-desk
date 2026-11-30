/**
 * End-to-end through HTTP: validation, status codes, error shape,
 * and the full reviewer scenario from section 9 of the brief.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { SimulatedClock } from '../src/clock.js';
import { makeCtx } from './helpers.js';
import { resetAndSeed } from '../src/db/bootstrap.js';

function setup() {
  const ctx = makeCtx();
  let offset = 0;
  const sim = new SimulatedClock(() => offset, (ms) => (offset = ms));
  // Drive the services from the same simulated clock the dev endpoints move.
  ctx.clock = { now: () => sim.now() } as never;
  const app = createApp({ ctx, dev: { clock: sim, reset: () => resetAndSeed(ctx.db, sim.now(), 120) } });
  return { app, ctx };
}

const job = (ref: string, extra: Record<string, unknown> = {}) => ({
  reference: ref,
  pickupZone: 'CENTRAL',
  deliveryZone: 'NORTH',
  load: 1,
  priority: 'NORMAL',
  ...extra,
});

describe('API', () => {
  let app: ReturnType<typeof setup>['app'];
  beforeEach(() => ({ app } = setup()));

  it('creates a job (201) and returns the same job for a duplicate (200)', async () => {
    const a = await request(app).post('/api/jobs').set('Idempotency-Key', 'k1').send(job('ORD-A'));
    expect(a.status).toBe(201);
    expect(a.body.created).toBe(true);
    expect(a.body.job.status).toBe('READY_FOR_ASSIGNMENT');
    const b = await request(app).post('/api/jobs').set('Idempotency-Key', 'k1').send(job('ORD-A'));
    expect(b.status).toBe(200);
    expect(b.body.created).toBe(false);
    expect(b.body.job.id).toBe(a.body.job.id);
    const list = await request(app).get('/api/jobs');
    expect(list.body.total).toBe(1);
  });

  it('returns 409 when a reference is reused with different data', async () => {
    await request(app).post('/api/jobs').send(job('ORD-A'));
    const r = await request(app).post('/api/jobs').send(job('ORD-A', { load: 3 }));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CONFLICT');
  });

  it('validates input with a field-level message (400)', async () => {
    const r = await request(app).post('/api/jobs').send({ reference: 'x', load: 0 });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.body.error.details.issues.map((i: { path: string }) => i.path)).toEqual(
      expect.arrayContaining(['reference', 'load', 'pickupZone']),
    );
  });

  it('rejects malformed JSON (400) and unknown routes / records (404)', async () => {
    const bad = await request(app).post('/api/jobs').set('Content-Type', 'application/json').send('{oops');
    expect(bad.status).toBe(400);
    expect((await request(app).get('/api/jobs/nope')).status).toBe(404);
    expect((await request(app).get('/api/nothing-here')).status).toBe(404);
    expect((await request(app).post('/api/assignments/nope/confirm')).status).toBe(404);
  });

  it('filters and searches jobs', async () => {
    await request(app).post('/api/jobs').send(job('ORD-111'));
    await request(app).post('/api/jobs').send(job('ORD-222', { pickupZone: 'SOUTH', deliveryZone: 'SOUTH' }));
    expect((await request(app).get('/api/jobs?q=222')).body.items.map((j: { reference: string }) => j.reference)).toEqual(['ORD-222']);
    expect((await request(app).get('/api/jobs?zone=NORTH')).body.total).toBe(1);
    expect((await request(app).get('/api/jobs?status=READY_FOR_ASSIGNMENT,MANUAL_QUEUE')).body.total).toBe(2);
    expect((await request(app).get('/api/jobs?status=BOGUS')).status).toBe(400);
  });

  it('returns 422 for an ineligible rider and for a missing override reason', async () => {
    const { body } = await request(app).post('/api/jobs').send(job('ORD-A'));
    const id = body.job.id;
    const r1 = await request(app).post(`/api/jobs/${id}/assignments`).send({ riderId: 'R5' });
    expect(r1.status).toBe(422);
    expect(r1.body.error.code).toBe('RIDER_NOT_ELIGIBLE');
    const r2 = await request(app).post(`/api/jobs/${id}/assignments`).send({ riderId: 'R1' });
    expect(r2.status).toBe(422);
    expect(r2.body.error.code).toBe('OVERRIDE_REASON_REQUIRED');
  });

  it('returns 409 for a stale expectedVersion and an invalid transition', async () => {
    const { body } = await request(app).post('/api/jobs').send(job('ORD-A'));
    const id = body.job.id;
    const v = body.job.version;
    expect((await request(app).post(`/api/jobs/${id}/assignments`).send({ riderId: 'R3', expectedVersion: v })).status).toBe(201);
    const stale = await request(app)
      .post(`/api/jobs/${id}/assignments`)
      .send({ riderId: 'R1', overrideReason: 'x', expectedVersion: v });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const early = await request(app).post(`/api/jobs/${id}/deliver`).send({});
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('INVALID_TRANSITION');
  });

  it('runs the full reviewer scenario: assign → timeout → manual queue → reassign → deliver', async () => {
    const created = await request(app).post('/api/jobs').set('X-Actor', 'alice').send(job('ORD-DEMO'));
    const id = created.body.job.id;

    const rec = await request(app).get(`/api/jobs/${id}/recommendations`);
    expect(rec.body.recommended).toBe('R3');
    expect(rec.body.excluded.length).toBeGreaterThan(0);

    await request(app).post(`/api/jobs/${id}/assignments`).set('X-Actor', 'alice').send({ riderId: 'R3' });

    // Jump the simulated clock past the 2-hour threshold.
    const adv = await request(app).post('/api/dev/clock/advance').send({ minutes: 121 });
    expect(adv.body.sweep.expired).toHaveLength(1);

    const mq = await request(app).get('/api/manual-queue');
    expect(mq.body.items).toHaveLength(1);
    expect(mq.body.items[0].manualQueueReason).toBe('CONFIRMATION_TIMEOUT');
    expect(mq.body.items[0].lastAttempt.status).toBe('EXPIRED');
    expect((await request(app).get('/api/riders/R3')).body.reservedLoad).toBe(0);

    const re = await request(app).post(`/api/jobs/${id}/assignments`).set('X-Actor', 'bob').send({ riderId: 'R1' });
    expect(re.status).toBe(201);
    await request(app).post(`/api/assignments/${re.body.assignment.id}/confirm`);
    await request(app).post(`/api/jobs/${id}/pickup`).send({});
    const done = await request(app).post(`/api/jobs/${id}/deliver`).send({});
    expect(done.body.job.status).toBe('DELIVERED');

    const events = (await request(app).get(`/api/jobs/${id}/events`)).body.items;
    expect(events.map((e: { type: string }) => e.type)).toEqual([
      'JOB_CREATED',
      'JOB_READY',
      'RIDER_ASSIGNED',
      'ASSIGNMENT_EXPIRED',
      'MOVED_TO_MANUAL_QUEUE',
      'RIDER_REASSIGNED',
      'RIDER_CONFIRMED',
      'PICKED_UP',
      'DELIVERED',
    ]);
    expect(events[0].actor).toBe('dispatcher:alice');
    expect(events[3].actor).toBe('system:timeout-sweeper');
    expect(events[5].actor).toBe('dispatcher:bob');
    expect(events[6].actor).toBe('rider:R1');

    const detail = (await request(app).get(`/api/jobs/${id}`)).body;
    expect(detail.assignments.map((a: { status: string }) => a.status)).toEqual(['EXPIRED', 'COMPLETED']);
  });

  it('dashboard summary counts buckets and flags jobs needing attention', async () => {
    await request(app).post('/api/jobs').send(job('ORD-1'));
    await request(app).post('/api/jobs').send(job('ORD-2', { load: 9 })); // → manual queue
    const s = (await request(app).get('/api/dashboard/summary')).body;
    expect(s.counts.total).toBe(2);
    expect(s.counts.awaitingAssignment).toBe(1);
    expect(s.counts.manualQueue).toBe(1);
    expect(s.needsAttention[0].job.reference).toBe('ORD-2');
    expect(s.needsAttention[0].severity).toBe('critical');
  });

  it('rider availability can be toggled and affects eligibility', async () => {
    await request(app).patch('/api/riders/R3/availability').send({ available: false });
    const { body } = await request(app).post('/api/jobs').send(job('ORD-A'));
    const rec = (await request(app).get(`/api/jobs/${body.job.id}/recommendations`)).body;
    expect(rec.recommended).toBe('R1');
    expect((await request(app).patch('/api/riders/R3/availability').send({ available: 'yes' })).status).toBe(400);
  });

  it('dev reset loads a demo scenario covering every status', async () => {
    await request(app).post('/api/dev/reset');
    const s = (await request(app).get('/api/dashboard/summary')).body;
    expect(s.counts.total).toBe(15);
    for (const st of ['READY_FOR_ASSIGNMENT', 'AWAITING_CONFIRMATION', 'ACCEPTED', 'PICKED_UP', 'DELIVERED', 'MANUAL_QUEUE', 'CANCELLED']) {
      expect(s.counts.byStatus[st], st).toBeGreaterThan(0);
    }
    // The overdue assignment is picked up by the next sweep.
    const sweep = (await request(app).post('/api/dev/sweep')).body;
    expect(sweep.expired).toHaveLength(1);
  });
});
