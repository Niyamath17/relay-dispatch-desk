-- =====================================================================
-- Project RELAY schema
-- Times are stored as INTEGER epoch milliseconds (easy to compare/sort).
-- Business rules that must NEVER be broken are enforced here, in the
-- database, not only in application code.
-- =====================================================================

PRAGMA foreign_keys = ON;

-- ---------- Reference data -------------------------------------------

CREATE TABLE IF NOT EXISTS zones (
  id    TEXT PRIMARY KEY,
  name  TEXT NOT NULL
);

-- Simulated travel times between zones (stands in for GPS / routing).
CREATE TABLE IF NOT EXISTS travel_times (
  from_zone  TEXT NOT NULL REFERENCES zones(id),
  to_zone    TEXT NOT NULL REFERENCES zones(id),
  minutes    INTEGER NOT NULL CHECK (minutes >= 0),
  PRIMARY KEY (from_zone, to_zone)
);

-- ---------- Riders ---------------------------------------------------

CREATE TABLE IF NOT EXISTS riders (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  available      INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  capacity       INTEGER NOT NULL CHECK (capacity > 0),
  -- Sum of load of this rider's PENDING + ACCEPTED assignments.
  -- The CHECK makes over-booking impossible even if app code has a bug.
  reserved_load  INTEGER NOT NULL DEFAULT 0
                 CHECK (reserved_load >= 0 AND reserved_load <= capacity),
  current_zone   TEXT NOT NULL REFERENCES zones(id),
  created_at     INTEGER NOT NULL
);

-- Many-to-many: which zones each rider can service.
CREATE TABLE IF NOT EXISTS rider_zones (
  rider_id  TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  zone_id   TEXT NOT NULL REFERENCES zones(id),
  PRIMARY KEY (rider_id, zone_id)
);

-- ---------- Jobs -----------------------------------------------------

CREATE TABLE IF NOT EXISTS jobs (
  id                     TEXT PRIMARY KEY,
  -- Business order reference. UNIQUE = the same order can never exist twice.
  reference              TEXT NOT NULL UNIQUE,
  -- Optional client-supplied key so a retried POST returns the original job.
  idempotency_key        TEXT UNIQUE,
  pickup_zone            TEXT NOT NULL REFERENCES zones(id),
  delivery_zone          TEXT NOT NULL REFERENCES zones(id),
  load                   INTEGER NOT NULL CHECK (load > 0),
  priority               TEXT NOT NULL DEFAULT 'NORMAL'
                         CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
  deadline_at            INTEGER,
  status                 TEXT NOT NULL
                         CHECK (status IN ('NEW','READY_FOR_ASSIGNMENT','AWAITING_CONFIRMATION',
                                           'ACCEPTED','PICKED_UP','DELIVERED','MANUAL_QUEUE','CANCELLED')),
  -- Points at the live assignment (PENDING/ACCEPTED) or NULL.
  current_assignment_id  TEXT,
  -- Why the job is waiting for a human (set while status = MANUAL_QUEUE).
  manual_queue_reason    TEXT,
  -- Free-text note from whoever created the job (optional).
  notes                  TEXT,
  -- Optimistic locking: every write bumps version; a stale write is rejected.
  version                INTEGER NOT NULL DEFAULT 1,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

-- Dashboard queues: "all jobs in status X, oldest first".
CREATE INDEX IF NOT EXISTS ix_jobs_status_created ON jobs (status, created_at);
-- Deadline-at-risk checks on the dashboard.
CREATE INDEX IF NOT EXISTS ix_jobs_deadline ON jobs (deadline_at) WHERE deadline_at IS NOT NULL;
-- Zone filters on the dashboard.
CREATE INDEX IF NOT EXISTS ix_jobs_pickup_zone   ON jobs (pickup_zone);
CREATE INDEX IF NOT EXISTS ix_jobs_delivery_zone ON jobs (delivery_zone);

-- ---------- Assignments (one row per attempt) -------------------------

CREATE TABLE IF NOT EXISTS assignments (
  id                    TEXT PRIMARY KEY,
  job_id                TEXT NOT NULL REFERENCES jobs(id),
  rider_id              TEXT NOT NULL REFERENCES riders(id),
  status                TEXT NOT NULL
                        CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','CANCELLED','COMPLETED')),
  -- Load reserved on the rider by THIS attempt (so we release exactly this much).
  reserved_load         INTEGER NOT NULL CHECK (reserved_load > 0),
  assigned_by           TEXT NOT NULL,
  -- What the recommender suggested at assignment time, for override auditing.
  recommended_rider_id  TEXT,
  is_override           INTEGER NOT NULL DEFAULT 0 CHECK (is_override IN (0, 1)),
  override_reason       TEXT,
  assigned_at           INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,
  responded_at          INTEGER,
  ended_at              INTEGER,
  end_reason            TEXT,
  -- An override must always carry a reason.
  CHECK (is_override = 0 OR (override_reason IS NOT NULL AND length(trim(override_reason)) > 0))
);

-- THE key safety net: at most ONE live assignment per job.
-- If two dispatchers race to assign the same job, the second INSERT fails here.
CREATE UNIQUE INDEX IF NOT EXISTS ux_assignments_one_active_per_job
  ON assignments (job_id) WHERE status IN ('PENDING', 'ACCEPTED');

-- Timeout sweeper: "PENDING assignments whose expires_at has passed".
CREATE INDEX IF NOT EXISTS ix_assignments_pending_expiry
  ON assignments (expires_at) WHERE status = 'PENDING';

-- Rider workload: "live assignments for rider X".
CREATE INDEX IF NOT EXISTS ix_assignments_rider_status ON assignments (rider_id, status);
-- Job detail: "all attempts for job X".
CREATE INDEX IF NOT EXISTS ix_assignments_job ON assignments (job_id, assigned_at);

-- ---------- Audit trail (append-only) ---------------------------------

CREATE TABLE IF NOT EXISTS job_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,  -- strict chronological order
  job_id       TEXT NOT NULL REFERENCES jobs(id),
  type         TEXT NOT NULL,
  from_status  TEXT,
  to_status    TEXT,
  actor        TEXT NOT NULL,      -- 'dispatcher:alice', 'rider:R1', 'system:timeout-sweeper'
  details      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details)),
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_job_events_job ON job_events (job_id, id);

-- Events are history: block edits and deletes at the database level.
CREATE TRIGGER IF NOT EXISTS trg_job_events_no_update
BEFORE UPDATE ON job_events
BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_job_events_no_delete
BEFORE DELETE ON job_events
BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END;

-- ---------- App settings (e.g. simulated clock offset) ----------------

CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
