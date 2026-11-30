/**
 * These tests poke the database directly to prove the safety nets work
 * even if application code were buggy ("defence in depth").
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, type DB } from '../src/db/connection.js';
import { seedReferenceData } from '../src/db/seedData.js';

const NOW = Date.UTC(2026, 0, 1, 9, 0);

function insertJob(db: DB, id: string, reference: string, idempotencyKey: string | null = null) {
  db.prepare(
    `INSERT INTO jobs (id, reference, idempotency_key, pickup_zone, delivery_zone, load, priority, status, created_at, updated_at)
     VALUES (?, ?, ?, 'CENTRAL', 'NORTH', 1, 'NORMAL', 'READY_FOR_ASSIGNMENT', ?, ?)`,
  ).run(id, reference, idempotencyKey, NOW, NOW);
}

function insertAssignment(db: DB, id: string, jobId: string, riderId: string, status = 'PENDING') {
  db.prepare(
    `INSERT INTO assignments (id, job_id, rider_id, status, reserved_load, assigned_by, assigned_at, expires_at)
     VALUES (?, ?, ?, ?, 1, 'test', ?, ?)`,
  ).run(id, jobId, riderId, status, NOW, NOW + 1);
}

describe('database guards', () => {
  let db: DB;
  beforeEach(() => {
    db = openDatabase(':memory:');
    seedReferenceData(db, NOW);
  });

  it('rejects a second job with the same order reference', () => {
    insertJob(db, 'j1', 'ORD-1');
    expect(() => insertJob(db, 'j2', 'ORD-1')).toThrow(/UNIQUE/);
  });

  it('rejects a second job with the same idempotency key', () => {
    insertJob(db, 'j1', 'ORD-1', 'key-abc');
    expect(() => insertJob(db, 'j2', 'ORD-2', 'key-abc')).toThrow(/UNIQUE/);
  });

  it('rejects a second live assignment for the same job', () => {
    insertJob(db, 'j1', 'ORD-1');
    insertAssignment(db, 'a1', 'j1', 'R1');
    expect(() => insertAssignment(db, 'a2', 'j1', 'R2')).toThrow(/UNIQUE/);
  });

  it('allows a new attempt once the previous one has ended', () => {
    insertJob(db, 'j1', 'ORD-1');
    insertAssignment(db, 'a1', 'j1', 'R1', 'EXPIRED');
    expect(() => insertAssignment(db, 'a2', 'j1', 'R2')).not.toThrow();
  });

  it('refuses to reserve more load than a rider can carry', () => {
    expect(() =>
      db.prepare(`UPDATE riders SET reserved_load = capacity + 1 WHERE id = 'R6'`).run(),
    ).toThrow(/CHECK/);
  });

  it('requires a reason for a manual override', () => {
    insertJob(db, 'j1', 'ORD-1');
    expect(() =>
      db.prepare(
        `INSERT INTO assignments (id, job_id, rider_id, status, reserved_load, is_override, assigned_by, assigned_at, expires_at)
         VALUES ('a1', 'j1', 'R1', 'PENDING', 1, 1, 'test', ?, ?)`,
      ).run(NOW, NOW + 1),
    ).toThrow(/CHECK/);
  });

  it('keeps the event history append-only', () => {
    insertJob(db, 'j1', 'ORD-1');
    db.prepare(
      `INSERT INTO job_events (job_id, type, actor, created_at) VALUES ('j1', 'JOB_CREATED', 'test', ?)`,
    ).run(NOW);
    expect(() => db.prepare(`UPDATE job_events SET type = 'X'`).run()).toThrow(/append-only/);
    expect(() => db.prepare(`DELETE FROM job_events`).run()).toThrow(/append-only/);
  });

  it('rejects an unknown job status', () => {
    expect(() =>
      db.prepare(
        `INSERT INTO jobs (id, reference, pickup_zone, delivery_zone, load, status, created_at, updated_at)
         VALUES ('j9', 'ORD-9', 'CENTRAL', 'NORTH', 1, 'LOST', ?, ?)`,
      ).run(NOW, NOW),
    ).toThrow(/CHECK/);
  });
});
