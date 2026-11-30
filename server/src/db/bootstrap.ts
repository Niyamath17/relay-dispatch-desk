import type { DB } from './connection.js';
import { seedReferenceData } from './seedData.js';
import { seedDemoJobs } from './demoSeed.js';

const TABLES = ['job_events', 'assignments', 'jobs', 'rider_zones', 'riders', 'travel_times', 'zones', 'settings'];

/**
 * Wipes all data and loads reference data + the demo scenario.
 * job_events is append-only (a trigger blocks DELETE), so the demo reset
 * drops that trigger for the duration of the wipe and restores it.
 */
export function resetAndSeed(db: DB, now: number, timeoutMinutes: number): void {
  db.transaction(() => {
    db.pragma('defer_foreign_keys = ON');
    db.exec('DROP TRIGGER IF EXISTS trg_job_events_no_delete');
    for (const t of TABLES) db.exec(`DELETE FROM ${t}`);
    db.exec(`DELETE FROM sqlite_sequence WHERE name = 'job_events'`);
    db.exec(`CREATE TRIGGER trg_job_events_no_delete BEFORE DELETE ON job_events
             BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END`);
    seedReferenceData(db, now);
    seedDemoJobs(db, now, timeoutMinutes);
  })();
}

export function isEmpty(db: DB): boolean {
  return (db.prepare('SELECT count(*) AS n FROM zones').get() as { n: number }).n === 0;
}
