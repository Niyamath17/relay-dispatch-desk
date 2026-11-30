# RELAY: system design

## 1. Problem in one paragraph

Dispatchers lose time on three things: finding a rider who *can* take a job, chasing riders who don't answer, and noticing jobs that have stalled. RELAY makes the first a ranked, explained recommendation. It makes the second automatic: an unanswered or rejected offer always ends up in a **Manual Queue**, with its capacity given back. It makes the third visible: a "needs attention" list and an append-only history for every job. The aim is that **no job can silently stall**.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["React UI<br/>(Vite, TanStack Query<br/>polls every 5 s)"]
  end
  subgraph "Node process (server/)"
    R["Express routes<br/>app.ts: validate → 1 service call"]
    subgraph Services
      JS[jobService<br/>intake + dedupe]
      RS[recommendationService]
      AS[assignmentService<br/>assign / confirm / reject / expire]
      DS[deliveryService<br/>pickup / deliver / cancel]
      TS[timeoutService<br/>sweeper]
      QS[queryService<br/>dashboard, lists, DTOs]
    end
    subgraph "Domain (pure, no I/O)"
      SM[stateMachine]
      SC[scoring]
    end
    CLK[(Clock<br/>system / simulated / fixed)]
    SW{{setInterval<br/>every 5 s}}
  end
  DB[(SQLite<br/>WAL mode<br/>constraints + triggers)]

  UI -- "/api (JSON)" --> R
  R --> JS & RS & AS & DS & QS
  SW --> TS --> AS
  JS & AS & DS --> SM
  RS --> SC
  JS --> RS
  AS --> RS
  Services --> DB
  Services --> CLK
```

**Layers, and why:**

| Layer | Responsibility | Knows about |
|---|---|---|
| `domain/` | State machine, scoring formula, error types | Nothing else: pure functions, unit-tested without a DB |
| `services/` | Workflows: each public function is one transaction | Domain + DB + Clock. Not HTTP. |
| `api/` + `app.ts` | Parse/validate (zod), call one service, map errors to HTTP | Services. No business rules. |
| `db/schema.sql` | The rules that must hold *even if the code is wrong* | — |

The **Clock** is injected everywhere (`clock.now()`, never `Date.now()`). Tests use a `FixedClock`. The demo uses a `SimulatedClock` (real time plus an offset stored in the DB). Production would use the system clock. This is what makes the 2-hour rule testable in milliseconds and demoable in one click.

## 3. Data model

```mermaid
erDiagram
  zones ||--o{ travel_times : "from/to"
  zones ||--o{ rider_zones : ""
  riders ||--o{ rider_zones : "serves"
  riders ||--o{ assignments : "attempts"
  jobs ||--o{ assignments : "attempts (history)"
  jobs ||--o| assignments : "current_assignment_id (live)"
  jobs ||--o{ job_events : "audit trail"

  jobs {
    text id PK
    text reference UK "order ID"
    text idempotency_key UK "nullable"
    text pickup_zone FK
    text delivery_zone FK
    int load
    text priority
    int deadline_at
    text status "CHECK in 8 states"
    text current_assignment_id
    text manual_queue_reason
    int version "optimistic lock"
  }
  riders {
    text id PK
    int available
    int capacity
    int reserved_load "CHECK 0..capacity"
    text current_zone FK
  }
  assignments {
    text id PK
    text job_id FK
    text rider_id FK
    text status "PENDING|ACCEPTED|REJECTED|EXPIRED|CANCELLED|COMPLETED"
    int reserved_load "exact amount to release"
    text assigned_by
    text recommended_rider_id
    int is_override "CHECK reason present"
    text override_reason
    int assigned_at
    int expires_at
    int ended_at
    text end_reason
  }
  job_events {
    int id PK "autoincrement = total order"
    text job_id FK
    text type
    text from_status
    text to_status
    text actor
    json details
    int created_at
  }
```

### Key modelling decisions

**Job vs. assignment attempt.** A *job* is the customer's order and lives for the whole lifecycle. An *assignment* is **one attempt** to give the job to one rider. A job can have many: expired, then rejected, then accepted. Keeping attempts as their own rows (rather than a `rider_id` column on the job) means:
- an expired or rejected attempt is never overwritten, so history is kept by construction;
- each attempt carries its own `expires_at`, `reserved_load`, override reason and outcome;
- "who was offered this job and what did they do" is one indexed query.

`jobs.current_assignment_id` points at the live attempt (PENDING/ACCEPTED), or the COMPLETED one after delivery, so list views don't need to search for it.

**Capacity as a reservation counter.** `riders.reserved_load` is the sum of `reserved_load` over the rider's live attempts. It is incremented on assign and decremented exactly once when the attempt ends (reject/expire/cancel/complete), in the **same transaction** as the status change. Storing `reserved_load` on the attempt means we release exactly what we reserved, even if the job's load were edited later. *Trade-off:* a denormalised counter can drift if a code path forgets to release. It is guarded by a CHECK (`0 ≤ reserved_load ≤ capacity`), and every release goes through one function (`endAssignment`). The alternative, `SUM()` over live assignments on every read, is simpler to keep correct, but would need a different locking strategy for the "check then reserve" step.

**Audit trail as a separate append-only table**, not a JSON array on the job. Triggers block `UPDATE`/`DELETE`. The status history is never reconstructed from current state: every status change writes its own event with `from_status`, `to_status`, `actor` and structured `details` (e.g. the top-3 recommendation snapshot at assignment time, minutes waited before a timeout, capacity released).

### Constraints that protect business rules

| Rule | Mechanism |
|---|---|
| No duplicate orders | `jobs.reference UNIQUE`, `jobs.idempotency_key UNIQUE` |
| **At most one live assignment per job** | Partial unique index `ux_assignments_one_active_per_job ON assignments(job_id) WHERE status IN ('PENDING','ACCEPTED')` |
| A rider is never over-booked | `CHECK (reserved_load >= 0 AND reserved_load <= capacity)` + the atomic conditional `UPDATE` in `reserveCapacity()` |
| Overrides always have a reason | `CHECK (is_override = 0 OR override_reason non-empty)` |
| Only known states | `CHECK (status IN (...))` on jobs and assignments |
| History can't be rewritten | `BEFORE UPDATE/DELETE` triggers on `job_events` |
| Valid lifecycle | `stateMachine.ts` + every status write is `UPDATE … WHERE id=? AND version=?` |

### Indexes for frequent queries

| Query | Index |
|---|---|
| Queues and dashboard counts by status | `ix_jobs_status_created (status, created_at)` |
| Zone filter | `ix_jobs_pickup_zone`, `ix_jobs_delivery_zone` |
| Deadline-at-risk | partial `ix_jobs_deadline WHERE deadline_at IS NOT NULL` |
| **Sweeper: overdue pending offers** | partial `ix_assignments_pending_expiry (expires_at) WHERE status='PENDING'`. Stays small however much history builds up |
| Rider workload | `ix_assignments_rider_status (rider_id, status)` |
| Attempts for a job | `ix_assignments_job (job_id, assigned_at)` |
| Job history | `ix_job_events_job (job_id, id)` |

## 4. Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> NEW
  NEW --> READY_FOR_ASSIGNMENT: intake check finds ≥1 eligible rider
  NEW --> MANUAL_QUEUE: no eligible rider
  READY_FOR_ASSIGNMENT --> AWAITING_CONFIRMATION: dispatcher assigns
  MANUAL_QUEUE --> AWAITING_CONFIRMATION: dispatcher reassigns
  AWAITING_CONFIRMATION --> AWAITING_CONFIRMATION: reassign (old offer withdrawn)
  AWAITING_CONFIRMATION --> ACCEPTED: rider confirms
  AWAITING_CONFIRMATION --> MANUAL_QUEUE: timeout / rider rejects
  ACCEPTED --> PICKED_UP
  PICKED_UP --> DELIVERED
  NEW --> CANCELLED
  READY_FOR_ASSIGNMENT --> CANCELLED
  AWAITING_CONFIRMATION --> CANCELLED
  ACCEPTED --> CANCELLED
  MANUAL_QUEUE --> CANCELLED
  DELIVERED --> [*]
  CANCELLED --> [*]
```

The transition table lives in `server/src/domain/stateMachine.ts` and is the **only** place that decides what's legal. Every status change goes through `changeJobStatus()`, which (1) checks the table, (2) does a version-guarded `UPDATE`, and (3) writes the event, all in the caller's transaction.

Lifecycle refinements I chose:
- **NEW → READY is an intake check, not a manual step.** On creation the system checks whether *any* rider is eligible. If not, the job goes straight to the Manual Queue with `NO_ELIGIBLE_RIDER` rather than sitting in READY looking normal. Both events are recorded, so the job is visibly NEW first.
- **Reassigning while AWAITING_CONFIRMATION** is allowed (a self-transition). A dispatcher shouldn't have to wait out 2 hours to take an offer back from a rider who has clearly gone quiet.
- **No cancel after PICKED_UP.** The goods are with the rider, so this would need a "return to sender" flow. I blocked it rather than pretend.
- `MANUAL_QUEUE` is a state, not a flag, so the queue is one indexed query and a job can't be "in the queue" and "awaiting confirmation" at the same time.

## 5. Recommendation logic

Pure function `rankRiders()` in `server/src/domain/scoring.ts`.

**Step 1 – hard filters** (any failure excludes the rider, and the reason is returned to the UI):
on shift · serves **both** pickup and delivery zones · free capacity ≥ job load · has not already rejected this job.

**Step 2 – score 0–100** from three normalised factors:

| Factor | Formula | Why |
|---|---|---|
| Proximity | `1 − min(travel_to_pickup, 60) / 60` | Faster pickup = faster delivery |
| Workload | `1 / (1 + active_jobs)` | Spread work and avoid stacking one rider |
| Headroom | `free_after_this_job / capacity` | Keep big-capacity riders free for big jobs |

| Weights | proximity | workload | headroom |
|---|---|---|---|
| Normal | 0.45 | 0.35 | 0.20 |
| Urgent (priority HIGH/URGENT **or** deadline ≤ 90 min away) | 0.65 | 0.20 | 0.15 |

**Step 3 – penalties:** −20 if the estimated delivery time (rider→pickup + pickup→delivery) misses the deadline, because a late rider is still better than none, so they stay eligible but drop down. −10 if the rider let an earlier offer for *this* job expire.

**Ties** break on shorter travel time, then rider ID, so results are deterministic and testable.

Every candidate comes back with `reasons[]` and a `breakdown`, so "why Karthik over Arjun" is visible: e.g. *8 min to pickup vs 20 min*. The assignment event stores the rank, score and top-3 snapshot, so the decision can be audited after the rider pool has changed.

**Override:** choosing anyone but #1 requires a reason, which is stored in `assignments.override_reason`, in `is_override`, and in the event (DB CHECK + service check + UI prompt).

*Travel time* comes from a 5×5 zone matrix (8 min inside a zone, +12 min per grid step). A rider's `current_zone` updates on pickup and delivery, so recommendations reflect where riders end up.

## 6. Assignment, confirmation and timeout

```mermaid
sequenceDiagram
  participant D as Dispatcher
  participant API as assignmentService
  participant DB as SQLite
  participant R as Rider (simulated)
  participant S as Sweeper (every 5 s)

  D->>API: assign(job, R3, expectedVersion)
  activate API
  Note over API,DB: ONE transaction
  API->>DB: cancel any pending offer + release its capacity
  API->>API: re-rank riders; R3 still eligible? override reason?
  API->>DB: UPDATE riders SET reserved_load += load WHERE free ≥ load
  API->>DB: INSERT assignment PENDING (expires_at = now + 120 min)
  API->>DB: UPDATE jobs … WHERE version = v  → AWAITING_CONFIRMATION
  API->>DB: INSERT job_events RIDER_ASSIGNED
  deactivate API

  alt rider confirms in time
    R->>API: confirm
    API->>DB: UPDATE assignment SET ACCEPTED WHERE status='PENDING'
    API->>DB: job → ACCEPTED, event RIDER_CONFIRMED
  else rider rejects
    R->>API: reject(reason)
    API->>DB: assignment REJECTED, release capacity, job → MANUAL_QUEUE
  else no answer by expires_at
    S->>DB: SELECT PENDING WHERE expires_at ≤ now  (partial index)
    S->>API: expireAssignment(id)
    API->>DB: UPDATE assignment SET EXPIRED WHERE status='PENDING'
    API->>DB: release capacity · job → MANUAL_QUEUE · events ASSIGNMENT_EXPIRED + MOVED_TO_MANUAL_QUEUE
  end
```

**On timeout, as the brief requires:** the job moves to the Manual Queue automatically ✓ · the reason is recorded (`manual_queue_reason` + event `details.message`) ✓ · the expired attempt is kept (assignment row `EXPIRED`) ✓ · reserved capacity is released (`releasedLoad` in the event) ✓ · the job can be dispatched again (`MANUAL_QUEUE → AWAITING_CONFIRMATION` is legal) ✓.

**Why the outcome doesn't depend on when the sweeper runs.** The deadline is stored (`expires_at`), not inferred from "the sweeper noticed". A confirm or reject that arrives after `expires_at` but before the next sweep is treated as late: the service expires the offer itself, commits that, and returns 409. So the sweeper interval only affects *how quickly the queue reflects* a timeout, never *whether* a late confirmation is accepted.

**Rejection policy (my choice):** a rejection goes straight to the Manual Queue instead of auto-offering the next-best rider. Rejections often mean something is wrong with the job itself (address, size, zone), and an automatic loop could cycle through every rider while the customer waits. The rejecting rider is then excluded from recommendations for that job. Auto-redispatch with a retry cap is listed as a next step.

## 7. Consistency and concurrency risks

| Risk | What could go wrong | How it's handled |
|---|---|---|
| **Two dispatchers assign the same job** | Two live assignments, double-reserved capacity | (1) `expectedVersion` → the second gets `409 VERSION_CONFLICT`. (2) Without a version, the second sees status `AWAITING_CONFIRMATION`, and choosing a different rider is a reassign that cancels the first *cleanly*, with events. (3) Last line of defence: the partial unique index rejects a second live row, mapped to `409 CONFLICT`. Test: *"two dispatchers assigning the same job: exactly one wins"*. |
| **Retried request** (double-click, network retry) | Duplicate job, duplicate events | Jobs: `Idempotency-Key` + unique `reference`, returns the original with 200. Actions: repeating one that already took effect returns `alreadyApplied: true` and writes no event. The UI generates one key per form. |
| **Timeout vs. confirm race** | Rider confirms at the same moment the sweeper expires the offer, leaving the job ACCEPTED *and* in the queue, or capacity released twice | Both paths use `UPDATE assignments … WHERE id=? AND status='PENDING'` and act only if `changes = 1`. Exactly one wins; the loser sees 0 rows and stops. Capacity is released only by the winner. Tests cover both orders. |
| **Capacity drift** | Reserved load not released, or released twice | Released only in `endAssignment()`, gated by the same status-guarded UPDATE. CHECK constraint bounds it. Each attempt records its own `reserved_load`. |
| **Stale eligibility** | Rider was eligible when the dispatcher looked, but has since gone off shift or filled up | Eligibility is re-checked inside the assign transaction, and `reserveCapacity()` is a single conditional UPDATE (`WHERE available=1 AND capacity-reserved_load >= load`). |
| **Partial writes** | Job moved but event missing, or capacity released but job not moved | Every service function is one `db.transaction()`. better-sqlite3 transactions are synchronous, so nothing can interleave inside one. |
| **Sweeper failure on one row** | One bad row blocks all timeouts | Each expiry is its own transaction inside a try/catch; the next tick retries. |

*Why this is enough here:* better-sqlite3 runs synchronously in one Node process, so a transaction can't be interleaved by another request. Under SQLite WAL, writers are serialised. Version checks and status-guarded updates still matter, because they protect against **stale reads across requests** (the dispatcher's screen is older than the database), which is the real-world race. They would carry over unchanged to Postgres.

## 8. Important design decisions and trade-offs

| Decision | Alternative | Why |
|---|---|---|
| **SQLite, embedded** | Postgres in Docker | Zero-setup for the reviewer. Real constraints, partial indexes and triggers. The SQL is portable. |
| **In-process `setInterval` sweeper** | Job queue / cron worker / delayed messages | One process, one desk. The rules are tied to stored `expires_at`, so a missed tick only delays the queue update; it never changes the outcome. |
| **Polling UI (5 s)** | WebSockets / SSE | Simple and robust. 5 s is fine for 2-hour timeouts. Server push is a next step. |
| **Plain SQL, no ORM** | Prisma / Drizzle | The safety tricks (conditional updates, partial unique index) are easiest to read as SQL. |
| **Manual Queue on reject** | Auto-offer the next rider | Explained in §6. |
| **Denormalised `reserved_load`** | `SUM()` per read | O(1) eligibility checks and an atomic reserve. Drift is guarded as described in §3. |

## 9. Scaling: limitations and what I'd change

| As this grows… | Limit | Change |
|---|---|---|
| Several API instances | SQLite file + in-process sweeper | Postgres; the same constraints carry over. Sweeper via `SELECT … FOR UPDATE SKIP LOCKED` or a single leader, so instances don't double-process (it's already idempotent). |
| Thousands of jobs per hour | Recommendation scans all riders | Pre-filter by zone through the `rider_zones` index; cache travel matrix; real routing API with timeouts and a fallback. |
| Many dispatchers | 5 s polling | SSE/WebSocket push of job changes; the event table is already a natural change feed (outbox pattern). |
| Real riders | Simulated confirm | A rider app with auth, push notifications, and a reminder before expiry (e.g. at 75%). |
| Analytics | OLTP queries | Stream `job_events` to a warehouse; time-in-state, acceptance rate per rider, override rate per dispatcher. |
| Multi-tenant / regions | Single desk | `depot_id` on jobs, riders and zones; per-depot timeout config. |
