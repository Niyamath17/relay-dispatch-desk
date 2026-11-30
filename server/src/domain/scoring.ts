import type { Priority } from './types.js';

/**
 * Pure rider-ranking logic. No database, no clock: inputs in, ranking out.
 * That keeps it trivially unit-testable and easy to explain.
 *
 * Step 1 — hard eligibility filters (a rider failing ANY is excluded):
 *   - rider is available (on shift)
 *   - rider services BOTH the pickup and the delivery zone
 *   - free capacity (capacity - reserved) >= job load
 *
 * Step 2 — score eligible riders 0..100 from three normalised factors:
 *   proximity  = 1 - min(travelToPickup, 60) / 60      (closer is better)
 *   workload   = 1 / (1 + activeJobs)                  (idle riders first)
 *   headroom   = freeCapacityAfterThisJob / capacity   (keep big riders flexible)
 *
 *   Weights shift with urgency. For URGENT/HIGH jobs, or jobs whose deadline
 *   is close, getting there fast matters more than balancing load:
 *                    proximity  workload  headroom
 *     normal            0.45      0.35      0.20
 *     urgent            0.65      0.20      0.15
 *
 * Step 3 — deadline check: if the estimated delivery time (rider→pickup +
 *   pickup→delivery) lands after the deadline, the rider stays eligible
 *   (a late delivery beats no delivery) but loses 20 points and gets a warning.
 *
 * Prior attempts on the same job: a rider who REJECTED it is excluded; a
 *   rider who let it EXPIRE stays eligible but loses 10 points.
 *
 * Ties break on shorter travel time, then rider id, so ranking is deterministic.
 */

export interface RiderCandidateInput {
  id: string;
  name: string;
  available: boolean;
  capacity: number;
  reservedLoad: number;
  activeJobs: number;
  currentZone: string;
  servesZones: string[];
  /** Rider already rejected THIS job: excluded so we don't keep asking. */
  rejectedThisJob?: boolean;
  /** Rider let an earlier attempt for THIS job expire: allowed, but penalised. */
  ignoredThisJob?: boolean;
}

export interface JobInput {
  pickupZone: string;
  deliveryZone: string;
  load: number;
  priority: Priority;
  deadlineAt: number | null;
}

export type TravelLookup = (from: string, to: string) => number;

export interface ScoredCandidate {
  riderId: string;
  riderName: string;
  rank: number;
  score: number;
  travelMinutes: number;
  estimatedDeliveryAt: number;
  meetsDeadline: boolean;
  freeCapacity: number;
  activeJobs: number;
  reasons: string[];
  breakdown: {
    proximity: number;
    workload: number;
    headroom: number;
    deadlinePenalty: number;
    noResponsePenalty: number;
  };
}

export interface ExcludedRider {
  riderId: string;
  riderName: string;
  reasons: string[];
}

export interface Ranking {
  eligible: ScoredCandidate[];
  excluded: ExcludedRider[];
  weights: { proximity: number; workload: number; headroom: number };
  urgent: boolean;
}

const NORMAL_WEIGHTS = { proximity: 0.45, workload: 0.35, headroom: 0.2 };
const URGENT_WEIGHTS = { proximity: 0.65, workload: 0.2, headroom: 0.15 };
const MAX_TRAVEL_MINUTES = 60;
const DEADLINE_PENALTY = 20;
const NO_RESPONSE_PENALTY = 10;
/** A deadline within this window counts as urgent, whatever the priority. */
const URGENT_DEADLINE_WINDOW_MS = 90 * 60_000;

export function isUrgent(job: JobInput, now: number): boolean {
  if (job.priority === 'URGENT' || job.priority === 'HIGH') return true;
  return job.deadlineAt !== null && job.deadlineAt - now <= URGENT_DEADLINE_WINDOW_MS;
}

/** Why a rider cannot take the job (empty array = eligible). */
export function exclusionReasons(rider: RiderCandidateInput, job: JobInput): string[] {
  const reasons: string[] = [];
  if (!rider.available) reasons.push('Rider is unavailable (off shift)');
  const missing = [job.pickupZone, job.deliveryZone].filter((z) => !rider.servesZones.includes(z));
  if (missing.length) reasons.push(`Does not service zone ${[...new Set(missing)].join(', ')}`);
  const free = rider.capacity - rider.reservedLoad;
  if (free < job.load) reasons.push(`Insufficient capacity: ${free} free, job needs ${job.load}`);
  if (rider.rejectedThisJob) reasons.push('Already rejected this job');
  return reasons;
}

const round = (n: number) => Math.round(n * 10) / 10;

export function rankRiders(
  riders: RiderCandidateInput[],
  job: JobInput,
  travel: TravelLookup,
  now: number,
): Ranking {
  const urgent = isUrgent(job, now);
  const weights = urgent ? URGENT_WEIGHTS : NORMAL_WEIGHTS;
  const eligible: Omit<ScoredCandidate, 'rank'>[] = [];
  const excluded: ExcludedRider[] = [];

  for (const rider of riders) {
    const why = exclusionReasons(rider, job);
    if (why.length) {
      excluded.push({ riderId: rider.id, riderName: rider.name, reasons: why });
      continue;
    }

    const toPickup = travel(rider.currentZone, job.pickupZone);
    const toDelivery = travel(job.pickupZone, job.deliveryZone);
    const estimatedDeliveryAt = now + (toPickup + toDelivery) * 60_000;
    const meetsDeadline = job.deadlineAt === null || estimatedDeliveryAt <= job.deadlineAt;
    const freeAfter = rider.capacity - rider.reservedLoad - job.load;

    const proximity = 1 - Math.min(toPickup, MAX_TRAVEL_MINUTES) / MAX_TRAVEL_MINUTES;
    const workload = 1 / (1 + rider.activeJobs);
    const headroom = freeAfter / rider.capacity;
    const deadlinePenalty = meetsDeadline ? 0 : DEADLINE_PENALTY;
    const noResponsePenalty = rider.ignoredThisJob ? NO_RESPONSE_PENALTY : 0;

    const raw =
      100 *
        (weights.proximity * proximity +
          weights.workload * workload +
          weights.headroom * headroom) -
      deadlinePenalty -
      noResponsePenalty;

    const reasons = [
      `${toPickup} min to pickup from ${rider.currentZone}`,
      rider.activeJobs === 0 ? 'No active jobs' : `${rider.activeJobs} active job(s)`,
      `${freeAfter}/${rider.capacity} capacity free after this job`,
    ];
    if (job.deadlineAt !== null) {
      reasons.push(meetsDeadline ? 'Can meet deadline' : 'Warning: likely to miss deadline');
    }
    if (urgent) reasons.push('Urgent job: proximity weighted higher');
    if (rider.ignoredThisJob) reasons.push('Did not respond to an earlier attempt on this job');

    eligible.push({
      riderId: rider.id,
      riderName: rider.name,
      score: round(Math.max(0, raw)),
      travelMinutes: toPickup,
      estimatedDeliveryAt,
      meetsDeadline,
      freeCapacity: rider.capacity - rider.reservedLoad,
      activeJobs: rider.activeJobs,
      reasons,
      breakdown: {
        proximity: round(proximity * 100),
        workload: round(workload * 100),
        headroom: round(headroom * 100),
        deadlinePenalty,
        noResponsePenalty,
      },
    });
  }

  eligible.sort(
    (a, b) =>
      b.score - a.score || a.travelMinutes - b.travelMinutes || a.riderId.localeCompare(b.riderId),
  );

  return {
    eligible: eligible.map((c, i) => ({ ...c, rank: i + 1 })),
    excluded,
    weights,
    urgent,
  };
}
