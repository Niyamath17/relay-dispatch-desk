/**
 * npm run seed  (alias: npm run db:reset)
 * Wipes the database and loads reference data + the demo scenario.
 * Gives the reviewer a clean, known starting point.
 */
import { rmSync } from 'node:fs';
import { config } from '../config.js';
import { openDatabase } from './connection.js';
import { resetAndSeed } from './bootstrap.js';

for (const suffix of ['', '-wal', '-shm']) rmSync(config.dbPath + suffix, { force: true });

const db = openDatabase(config.dbPath);
resetAndSeed(db, Date.now(), config.confirmationTimeoutMinutes);
const n = (db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n;
db.close();
console.log(`Database reset at ${config.dbPath} with ${n} demo jobs.`);
