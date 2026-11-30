/**
 * Shared domain vocabulary. Every status the system can hold is listed here,
 * and the database CHECK constraints use exactly the same values.
 */

export const JOB_STATUSES = [
  'NEW',
  'READY_FOR_ASSIGNMENT',
  'AWAITING_CONFIRMATION',
  'ACCEPTED',
  'PICKED_UP',
  'DELIVERED',
  'MANUAL_QUEUE',
  'CANCELLED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type Priority = (typeof PRIORITIES)[number];

/**
 * An assignment is ONE attempt to give a job to a rider.
 * A job can have many attempts over its life (rejected, expired, then accepted).
 *  PENDING   - waiting for the rider to confirm (capacity reserved)
 *  ACCEPTED  - rider confirmed; delivery in progress (capacity still reserved)
 *  REJECTED  - rider said no (capacity released)
 *  EXPIRED   - rider did not answer in time (capacity released)
 *  CANCELLED - job was cancelled or dispatcher pulled the assignment (capacity released)
 *  COMPLETED - delivery finished (capacity released)
 */
export const ASSIGNMENT_STATUSES = [
  'PENDING',
  'ACCEPTED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
  'COMPLETED',
] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

export interface Job {
  id: string;
  reference: string;
  idempotency_key: string | null;
  pickup_zone: string;
  delivery_zone: string;
  load: number;
  priority: Priority;
  deadline_at: number | null;
  status: JobStatus;
  current_assignment_id: string | null;
  manual_queue_reason: string | null;
  notes: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface Rider {
  id: string;
  name: string;
  available: 0 | 1;
  capacity: number;
  reserved_load: number;
  current_zone: string;
  created_at: number;
}

export interface Assignment {
  id: string;
  job_id: string;
  rider_id: string;
  status: AssignmentStatus;
  reserved_load: number;
  assigned_by: string;
  recommended_rider_id: string | null;
  is_override: 0 | 1;
  override_reason: string | null;
  assigned_at: number;
  expires_at: number;
  responded_at: number | null;
  ended_at: number | null;
  end_reason: string | null;
}

export interface JobEvent {
  id: number;
  job_id: string;
  type: string;
  from_status: JobStatus | null;
  to_status: JobStatus | null;
  actor: string;
  details: string; // JSON
  created_at: number;
}

/** Who performed an action: 'dispatcher:alice', 'rider:R1', 'system:timeout-sweeper'. */
export type Actor = string;

export const EVENT_TYPES = [
  'JOB_CREATED',
  'JOB_READY',
  'MOVED_TO_MANUAL_QUEUE',
  'RIDER_ASSIGNED',
  'RIDER_REASSIGNED',
  'ASSIGNMENT_CANCELLED',
  'RIDER_CONFIRMED',
  'RIDER_REJECTED',
  'ASSIGNMENT_EXPIRED',
  'PICKED_UP',
  'DELIVERED',
  'JOB_CANCELLED',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Reasons a job sits in the Manual Queue. */
export const MANUAL_QUEUE_REASONS = {
  NO_ELIGIBLE_RIDER: 'NO_ELIGIBLE_RIDER',
  CONFIRMATION_TIMEOUT: 'CONFIRMATION_TIMEOUT',
  RIDER_REJECTED: 'RIDER_REJECTED',
} as const;
