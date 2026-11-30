/**
 * HTTP layer. Handlers are deliberately thin: parse + validate input,
 * call ONE service function, shape the response. No business rules here.
 */
import express, { type Request } from 'express';
import type { SimulatedClock } from './clock.js';
import type { ServiceContext } from './services/repo.js';
import * as v from './api/validation.js';
import { errorHandler, notFoundHandler } from './api/errorHandler.js';
import { createJob } from './services/jobService.js';
import { recommend } from './services/recommendationService.js';
import { assign, confirm, reject } from './services/assignmentService.js';
import { pickup, deliver, cancel } from './services/deliveryService.js';
import { sweepExpiredAssignments } from './services/timeoutService.js';
import * as q from './services/queryService.js';
import { toAssignmentDto } from './services/queryService.js';

export interface AppOptions {
  ctx: ServiceContext;
  /** Present only when dev tools are on. */
  dev?: { clock: SimulatedClock; reset: () => void };
}

/** Who is acting. No auth in this exercise: the UI sends a chosen dispatcher name. */
function actor(req: Request): string {
  const raw = (req.header('X-Actor') ?? '').trim();
  if (!raw) return 'dispatcher:anonymous';
  const safe = raw.replace(/[^\w:.@-]/g, '').slice(0, 60);
  return safe.includes(':') ? safe : `dispatcher:${safe}`;
}

export function createApp({ ctx, dev }: AppOptions) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));

  const api = express.Router();

  api.get('/health', (_req, res) => {
    res.json({ ok: true, now: ctx.clock.now(), confirmationTimeoutMinutes: ctx.confirmationTimeoutMinutes, devTools: !!dev });
  });

  /* ------------------------------ Jobs ------------------------------ */

  api.post('/jobs', (req, res) => {
    const body = v.createJobBody.parse(req.body);
    const idempotencyKey = req.header('Idempotency-Key')?.trim() || null;
    const { job, created } = createJob(ctx, { ...body, idempotencyKey }, actor(req));
    res.status(created ? 201 : 200).json({ created, job: q.jobDetail(ctx, job.id) });
  });

  api.get('/jobs', (req, res) => {
    res.json(q.listJobs(ctx, v.listJobsQuery.parse(req.query)));
  });

  api.get('/jobs/:id', (req, res) => {
    res.json(q.jobDetail(ctx, req.params.id));
  });

  api.get('/jobs/:id/events', (req, res) => {
    res.json({ items: q.jobEvents(ctx, req.params.id) });
  });

  api.get('/jobs/:id/recommendations', (req, res) => {
    res.json(recommend(ctx, req.params.id));
  });

  /** Assign or reassign. Works from READY_FOR_ASSIGNMENT, MANUAL_QUEUE, and AWAITING_CONFIRMATION. */
  api.post('/jobs/:id/assignments', (req, res) => {
    const body = v.assignBody.parse(req.body);
    const result = assign(ctx, req.params.id, body, actor(req));
    res.status(result.alreadyApplied ? 200 : 201).json({
      alreadyApplied: result.alreadyApplied,
      assignment: toAssignmentDto(result.assignment),
      job: q.jobDetail(ctx, result.job.id),
    });
  });

  api.post('/jobs/:id/pickup', (req, res) => {
    const { expectedVersion } = v.expectedVersion.parse(req.body ?? {});
    const r = pickup(ctx, req.params.id, actor(req), expectedVersion);
    res.json({ alreadyApplied: r.alreadyApplied, job: q.jobDetail(ctx, r.job.id) });
  });

  api.post('/jobs/:id/deliver', (req, res) => {
    const { expectedVersion } = v.expectedVersion.parse(req.body ?? {});
    const r = deliver(ctx, req.params.id, actor(req), expectedVersion);
    res.json({ alreadyApplied: r.alreadyApplied, job: q.jobDetail(ctx, r.job.id) });
  });

  api.post('/jobs/:id/cancel', (req, res) => {
    const body = v.cancelBody.parse(req.body);
    const r = cancel(ctx, req.params.id, body.reason, actor(req), body.expectedVersion);
    res.json({ alreadyApplied: r.alreadyApplied, job: q.jobDetail(ctx, r.job.id) });
  });

  /* --------------------------- Assignments --------------------------- */

  // Simulates the rider's app. Actor defaults to rider:<riderId>.
  api.post('/assignments/:id/confirm', (req, res) => {
    const r = confirm(ctx, req.params.id, req.header('X-Actor') ? actor(req) : undefined);
    res.json({ alreadyApplied: r.alreadyApplied, assignment: toAssignmentDto(r.assignment), job: q.jobDetail(ctx, r.job.id) });
  });

  api.post('/assignments/:id/reject', (req, res) => {
    const body = v.rejectBody.parse(req.body ?? {});
    const r = reject(ctx, req.params.id, body.reason, req.header('X-Actor') ? actor(req) : undefined);
    res.json({ alreadyApplied: r.alreadyApplied, assignment: toAssignmentDto(r.assignment), job: q.jobDetail(ctx, r.job.id) });
  });

  /* --------------------------- Queues & riders --------------------------- */

  api.get('/manual-queue', (_req, res) => {
    res.json({ items: q.manualQueue(ctx) });
  });

  api.get('/dashboard/summary', (_req, res) => {
    res.json(q.dashboardSummary(ctx));
  });

  api.get('/riders', (_req, res) => {
    res.json({ items: q.listRiders(ctx) });
  });

  api.get('/riders/:id', (req, res) => {
    res.json(q.riderDetail(ctx, req.params.id));
  });

  api.patch('/riders/:id/availability', (req, res) => {
    const { available } = v.availabilityBody.parse(req.body);
    res.json(q.setRiderAvailability(ctx, req.params.id, available));
  });

  api.get('/zones', (_req, res) => {
    res.json({ items: q.listZones(ctx) });
  });

  /* ------------------------------ Dev tools ------------------------------ */

  if (dev) {
    const clockState = () => ({ now: dev.clock.now(), offsetMinutes: Math.round(dev.clock.offset / 60_000) });
    api.get('/dev/clock', (_req, res) => {
      res.json(clockState());
    });
    api.post('/dev/clock/advance', (req, res) => {
      const { minutes } = v.advanceClockBody.parse(req.body);
      dev.clock.advanceMinutes(minutes);
      // Run the sweeper straight away so the effect is visible immediately.
      res.json({ ...clockState(), sweep: sweepExpiredAssignments(ctx) });
    });
    api.post('/dev/clock/reset', (_req, res) => {
      dev.clock.reset();
      res.json(clockState());
    });
    api.post('/dev/sweep', (_req, res) => {
      res.json(sweepExpiredAssignments(ctx));
    });
    api.post('/dev/reset', (_req, res) => {
      dev.reset();
      res.json({ ok: true, ...clockState() });
    });
  }

  app.use('/api', api);
  app.use('/api', notFoundHandler);
  app.use(errorHandler);
  return app;
}
