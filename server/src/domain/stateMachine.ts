import type { JobStatus } from './types.js';
import { DomainError } from './errors.js';

/**
 * The job lifecycle as data. This is the ONLY place that decides which
 * status changes are legal; every service goes through assertTransition().
 *
 *   NEW ──► READY_FOR_ASSIGNMENT ──► AWAITING_CONFIRMATION ──► ACCEPTED ──► PICKED_UP ──► DELIVERED
 *                 │                       │   ▲    │
 *                 ▼                       ▼   │    │ (reassign while pending)
 *            MANUAL_QUEUE ◄───────────────┘   └────┘
 *                 │  (timeout / reject / no eligible rider)
 *                 └──────► AWAITING_CONFIRMATION (dispatcher reassigns)
 *
 *   Any state before PICKED_UP ──► CANCELLED.
 *   Cancelling after pickup is blocked: the parcel is with the rider and
 *   needs a return flow, which is out of scope (see ENGINEERING_NOTES.md).
 */
export const TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  NEW: ['READY_FOR_ASSIGNMENT', 'MANUAL_QUEUE', 'CANCELLED'],
  READY_FOR_ASSIGNMENT: ['AWAITING_CONFIRMATION', 'MANUAL_QUEUE', 'CANCELLED'],
  AWAITING_CONFIRMATION: ['ACCEPTED', 'MANUAL_QUEUE', 'AWAITING_CONFIRMATION', 'CANCELLED'],
  ACCEPTED: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  MANUAL_QUEUE: ['AWAITING_CONFIRMATION', 'CANCELLED'],
  CANCELLED: [],
};

export const TERMINAL_STATUSES: readonly JobStatus[] = ['DELIVERED', 'CANCELLED'];

/** Statuses from which a dispatcher may (re)assign a rider. */
export const ASSIGNABLE_STATUSES: readonly JobStatus[] = [
  'READY_FOR_ASSIGNMENT',
  'MANUAL_QUEUE',
  'AWAITING_CONFIRMATION', // = reassign: the pending attempt is cancelled first
];

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: JobStatus, to: JobStatus): void {
  if (!canTransition(from, to)) {
    throw new DomainError('INVALID_TRANSITION', `Cannot move job from ${from} to ${to}`, {
      from,
      to,
      allowed: TRANSITIONS[from],
    });
  }
}
