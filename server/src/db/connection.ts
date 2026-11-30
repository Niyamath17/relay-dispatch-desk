import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DB = Database.Database;

const schemaPath = join(dirname(fileURLToPath(import.meta.url)), 'schema.sql');

/**
 * Opens (or creates) the database and applies the schema.
 * Pass ':memory:' for tests: each test gets a fresh, isolated database.
 */
export function openDatabase(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

  const db = new Database(path);
  db.pragma('journal_mode = WAL'); // readers don't block the writer
  db.pragma('foreign_keys = ON');  // enforce REFERENCES clauses
  db.pragma('busy_timeout = 5000'); // wait instead of failing on a brief lock

  db.exec(readFileSync(schemaPath, 'utf8'));
  return db;
}
