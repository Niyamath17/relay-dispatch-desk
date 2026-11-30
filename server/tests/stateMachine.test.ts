import { describe, it, expect } from 'vitest';
import { canTransition, TRANSITIONS } from '../src/domain/stateMachine.js';
import { JOB_STATUSES } from '../src/domain/types.js';
import { rankRiders, type RiderCandidateInput } from '../src/domain/scoring.js';

describe('state machine', () => {
  it('defines transitions for every status', () => {
    for (const s of JOB_STATUSES) expect(TRANSITIONS[s]).toBeDefined();
  });

  it.each([
    ['NEW', 'DELIVERED'],
    ['ACCEPTED', 'DELIVERED'],
    ['READY_FOR_ASSIGNMENT', 'PICKED_UP'],
    ['CANCELLED', 'READY_FOR_ASSIGNMENT'],
    ['DELIVERED', 'CANCELLED'],
    ['PICKED_UP', 'CANCELLED'],
    ['MANUAL_QUEUE', 'ACCEPTED'],
  ] as const)('blocks %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });

  it('terminal states have no exits', () => {
    expect(TRANSITIONS.DELIVERED).toEqual([]);
    expect(TRANSITIONS.CANCELLED).toEqual([]);
  });
});

describe('scoring (pure)', () => {
  const base: RiderCandidateInput = {
    id: 'A',
    name: 'A',
    available: true,
    capacity: 4,
    reservedLoad: 0,
    activeJobs: 0,
    currentZone: 'Z1',
    servesZones: ['Z1', 'Z2'],
  };
  const job = { pickupZone: 'Z1', deliveryZone: 'Z2', load: 1, priority: 'NORMAL' as const, deadlineAt: null };
  const travel = (a: string, b: string) => (a === b ? 5 : 30);

  it('closer rider ranks higher, all else equal', () => {
    const r = rankRiders([{ ...base, id: 'FAR', currentZone: 'Z2' }, { ...base, id: 'NEAR' }], job, travel, 0);
    expect(r.eligible.map((c) => c.riderId)).toEqual(['NEAR', 'FAR']);
  });

  it('flags a rider who would miss the deadline and penalises them', () => {
    const r = rankRiders([base], { ...job, deadlineAt: 10 * 60_000 }, travel, 0);
    expect(r.eligible[0]!.meetsDeadline).toBe(false);
    expect(r.eligible[0]!.breakdown.deadlinePenalty).toBe(20);
  });

  it('urgent jobs weight proximity more', () => {
    expect(rankRiders([base], { ...job, priority: 'URGENT' }, travel, 0).weights.proximity).toBe(0.65);
    expect(rankRiders([base], job, travel, 0).weights.proximity).toBe(0.45);
  });

  it('is deterministic on ties', () => {
    const r = rankRiders([{ ...base, id: 'B' }, { ...base, id: 'A' }], job, travel, 0);
    expect(r.eligible.map((c) => c.riderId)).toEqual(['A', 'B']);
  });
});
