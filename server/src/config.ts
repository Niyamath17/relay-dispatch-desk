/**
 * All runtime configuration in one place.
 * Values come from environment variables with safe defaults,
 * so the app runs with zero setup.
 */
// Load server/.env if present (Node's built-in loader; no dotenv dependency).
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env file: defaults apply */
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Config error: ${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

export const config = {
  port: intFromEnv('PORT', 4000),
  dbPath: process.env.DB_PATH ?? './data/relay.db',
  confirmationTimeoutMinutes: intFromEnv('CONFIRMATION_TIMEOUT_MINUTES', 120),
  sweepIntervalMs: intFromEnv('SWEEP_INTERVAL_MS', 5000),
  /**
   * Demo mode: enables the /api/dev endpoints (advance the clock, run the
   * sweeper now, reset demo data). On by default so a reviewer can test
   * the 2-hour timeout in seconds. Set DEV_TOOLS=false in production.
   */
  devTools: (process.env.DEV_TOOLS ?? 'true') !== 'false',
};
