import { config } from './config.js';
import { openDatabase } from './db/connection.js';
import { isEmpty, resetAndSeed } from './db/bootstrap.js';
import { SimulatedClock, systemClock, type Clock } from './clock.js';
import { createApp } from './app.js';
import { startSweeper } from './services/timeoutService.js';
import type { ServiceContext } from './services/repo.js';

const db = openDatabase(config.dbPath);

const OFFSET_KEY = 'clock_offset_ms';
const simClock = config.devTools
  ? new SimulatedClock(
      () => Number((db.prepare('SELECT value FROM settings WHERE key = ?').get(OFFSET_KEY) as { value: string } | undefined)?.value ?? 0),
      (ms) =>
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(OFFSET_KEY, String(ms)),
    )
  : null;
const clock: Clock = simClock ?? systemClock;

const ctx: ServiceContext = { db, clock, confirmationTimeoutMinutes: config.confirmationTimeoutMinutes };

// First run: load the demo data so the reviewer never has to touch the database.
if (isEmpty(db)) {
  resetAndSeed(db, clock.now(), config.confirmationTimeoutMinutes);
  console.log('Empty database: loaded demo data.');
}

const reset = () => {
  simClock?.reset();
  resetAndSeed(db, clock.now(), config.confirmationTimeoutMinutes);
};

const app = createApp({ ctx, dev: simClock ? { clock: simClock, reset } : undefined });
startSweeper(ctx, config.sweepIntervalMs);

app.listen(config.port, () => {
  console.log(`RELAY API on http://localhost:${config.port}/api`);
  console.log(
    `Confirmation timeout: ${config.confirmationTimeoutMinutes} min · sweep every ${config.sweepIntervalMs} ms · dev tools: ${config.devTools ? 'on' : 'off'}`,
  );
});
