import type { DB } from './connection.js';

/**
 * Reference data: zones, simulated travel times, riders.
 * Kept as a plain function so tests can load the same data into an
 * in-memory database.
 *
 * Riders are deliberately varied so the recommender has real choices:
 *  - R5 is off shift (unavailable)      -> must never be recommended
 *  - R6 has capacity 1                  -> excluded for any job with load > 1
 *  - R3 covers every zone but is small  -> good fallback, limited capacity
 */

export const ZONES = [
  { id: 'NORTH', name: 'North', x: 1, y: 0 },
  { id: 'CENTRAL', name: 'Central', x: 1, y: 1 },
  { id: 'SOUTH', name: 'South', x: 1, y: 2 },
  { id: 'EAST', name: 'East', x: 2, y: 1 },
  { id: 'WEST', name: 'West', x: 0, y: 1 },
];

export const RIDERS = [
  { id: 'R1', name: 'Arjun', available: 1, capacity: 3, zone: 'NORTH', serves: ['NORTH', 'CENTRAL'] },
  { id: 'R2', name: 'Priya', available: 1, capacity: 4, zone: 'CENTRAL', serves: ['CENTRAL', 'SOUTH'] },
  { id: 'R3', name: 'Karthik', available: 1, capacity: 2, zone: 'CENTRAL', serves: ['NORTH', 'CENTRAL', 'SOUTH', 'EAST', 'WEST'] },
  { id: 'R4', name: 'Meena', available: 1, capacity: 3, zone: 'SOUTH', serves: ['SOUTH', 'EAST'] },
  { id: 'R5', name: 'Ravi', available: 0, capacity: 4, zone: 'CENTRAL', serves: ['NORTH', 'CENTRAL'] },
  { id: 'R6', name: 'Divya', available: 1, capacity: 1, zone: 'CENTRAL', serves: ['CENTRAL'] },
  { id: 'R7', name: 'Suresh', available: 1, capacity: 5, zone: 'EAST', serves: ['EAST', 'WEST', 'CENTRAL'] },
  { id: 'R8', name: 'Lakshmi', available: 1, capacity: 3, zone: 'WEST', serves: ['WEST', 'NORTH'] },
];

/** Minutes between zones: 8 min inside a zone, +12 min per grid step. */
function travelMinutes(a: (typeof ZONES)[number], b: (typeof ZONES)[number]): number {
  const steps = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  return 8 + steps * 12;
}

export function seedReferenceData(db: DB, now: number): void {
  const insertZone = db.prepare('INSERT INTO zones (id, name) VALUES (?, ?)');
  const insertTravel = db.prepare(
    'INSERT INTO travel_times (from_zone, to_zone, minutes) VALUES (?, ?, ?)',
  );
  const insertRider = db.prepare(
    `INSERT INTO riders (id, name, available, capacity, reserved_load, current_zone, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  );
  const insertRiderZone = db.prepare('INSERT INTO rider_zones (rider_id, zone_id) VALUES (?, ?)');

  // One transaction: either all reference data loads, or none of it does.
  db.transaction(() => {
    for (const z of ZONES) insertZone.run(z.id, z.name);
    for (const a of ZONES) for (const b of ZONES) insertTravel.run(a.id, b.id, travelMinutes(a, b));
    for (const r of RIDERS) {
      insertRider.run(r.id, r.name, r.available, r.capacity, r.zone, now);
      for (const z of r.serves) insertRiderZone.run(r.id, z);
    }
  })();
}
