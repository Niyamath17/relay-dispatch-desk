import type { Job } from '../domain/types.js';
import { rankRiders, type Ranking, type RiderCandidateInput } from '../domain/scoring.js';
import { getJob, type ServiceContext } from './repo.js';

interface RiderRow {
  id: string;
  name: string;
  available: number;
  capacity: number;
  reserved_load: number;
  current_zone: string;
  zones: string;
  active_jobs: number;
}

/**
 * Loads the facts the pure ranking function needs (riders, zones, workload,
 * prior attempts on this job) and hands them to rankRiders().
 */
export function loadCandidates(ctx: ServiceContext, jobId: string): RiderCandidateInput[] {
  const rows = ctx.db
    .prepare(
      `SELECT r.id, r.name, r.available, r.capacity, r.reserved_load, r.current_zone,
              (SELECT group_concat(zone_id) FROM rider_zones rz WHERE rz.rider_id = r.id) AS zones,
              (SELECT count(*) FROM assignments a
                WHERE a.rider_id = r.id AND a.status IN ('PENDING','ACCEPTED')) AS active_jobs
       FROM riders r ORDER BY r.id`,
    )
    .all() as RiderRow[];

  const prior = ctx.db
    .prepare(`SELECT rider_id, status FROM assignments WHERE job_id = ? AND status IN ('REJECTED','EXPIRED')`)
    .all(jobId) as { rider_id: string; status: string }[];
  const rejected = new Set(prior.filter((p) => p.status === 'REJECTED').map((p) => p.rider_id));
  const expired = new Set(prior.filter((p) => p.status === 'EXPIRED').map((p) => p.rider_id));

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    available: r.available === 1,
    capacity: r.capacity,
    reservedLoad: r.reserved_load,
    activeJobs: r.active_jobs,
    currentZone: r.current_zone,
    servesZones: r.zones ? r.zones.split(',') : [],
    rejectedThisJob: rejected.has(r.id),
    ignoredThisJob: expired.has(r.id),
  }));
}

export function travelLookup(ctx: ServiceContext) {
  const stmt = ctx.db.prepare('SELECT minutes FROM travel_times WHERE from_zone = ? AND to_zone = ?');
  return (from: string, to: string): number => {
    const row = stmt.get(from, to) as { minutes: number } | undefined;
    return row?.minutes ?? 60; // unknown pair: assume far away rather than fail
  };
}

export function rankForJob(ctx: ServiceContext, job: Job): Ranking {
  return rankRiders(
    loadCandidates(ctx, job.id),
    {
      pickupZone: job.pickup_zone,
      deliveryZone: job.delivery_zone,
      load: job.load,
      priority: job.priority,
      deadlineAt: job.deadline_at,
    },
    travelLookup(ctx),
    ctx.clock.now(),
  );
}

export function recommend(ctx: ServiceContext, jobId: string) {
  const job = getJob(ctx, jobId);
  const ranking = rankForJob(ctx, job);
  return {
    jobId: job.id,
    reference: job.reference,
    jobStatus: job.status,
    jobVersion: job.version,
    generatedAt: ctx.clock.now(),
    recommended: ranking.eligible[0]?.riderId ?? null,
    ...ranking,
  };
}
