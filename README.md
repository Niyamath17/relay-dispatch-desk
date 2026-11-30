# Project RELAY: The Autonomous Dispatch Desk

A working dispatch desk for a delivery operation. It takes delivery jobs in, recommends riders, lets dispatchers assign or override, waits for rider confirmation, **automatically moves unconfirmed or rejected jobs to a Manual Queue**, and tracks each delivery to completion with a full audit trail.

| | |
|---|---|
| **Stack** | TypeScript everywhere · Express 5 + better-sqlite3 (API) · React 18 + Vite + TanStack Query (UI) · Vitest + Supertest (tests) |
| **Docs** | [API reference](docs/API.md) · [System design](docs/DESIGN.md) · [Engineering notes](docs/ENGINEERING_NOTES.md) · [One-page presentation](docs/presentation.pdf) |

---

## 1. Prerequisites

- **Node.js 20.12 or newer** (tested on Node 22). `node -v` to check.
- npm 10+. Nothing else: no database server, no Docker, no paid services. SQLite is embedded.
- macOS/Linux/Windows. `better-sqlite3` ships prebuilt binaries for common platforms. If one is missing, it compiles, which needs Python 3 and a C++ toolchain.

## 2. Install

```bash
npm run setup
```

This installs the root, `server/` and `web/` packages.

## 3. Configure (optional)

Everything has a default, so this step is optional. To change settings:

```bash
cp server/.env.example server/.env
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | API port (the UI proxies `/api` to it) |
| `DB_PATH` | `./data/relay.db` | SQLite file, relative to `server/` |
| `CONFIRMATION_TIMEOUT_MINUTES` | `120` | How long a rider has to confirm before the job moves to the Manual Queue |
| `SWEEP_INTERVAL_MS` | `5000` | How often the background timeout sweeper runs |
| `DEV_TOOLS` | `true` | Simulated clock + `/api/dev/*` demo endpoints. Set `false` in production |

## 4. Run

```bash
npm run dev
```

- UI: **http://localhost:5173**
- API: http://localhost:4000/api (e.g. http://localhost:4000/api/health)

On first start the database is created and loaded with **demo data** automatically: 5 zones, 8 riders, 15 jobs in every lifecycle state, each with a real event history. You never need to edit the database by hand.

To start again from a clean demo state, either click **Reset demo data** in the purple demo bar, or stop the server and run:

```bash
npm run seed
```

## 5. Test

```bash
npm test
```

64 tests (~1.5 s), all against an in-memory SQLite database with a controllable clock:

| File | Covers |
|---|---|
| `server/tests/workflow.test.ts` | Business rules through the service layer: intake, duplicates, recommendations, eligibility, overrides, concurrent assignment, lifecycle, invalid transitions, timeout, capacity release, rejection, reassign |
| `server/tests/api.test.ts` | HTTP: status codes, validation errors, error shape, filters, the full reviewer scenario end to end, dashboard, demo reset |
| `server/tests/stateMachine.test.ts` | Transition table and the pure scoring function |
| `server/tests/schema.test.ts` | Database-level guards: unique order ref, one live assignment per job, capacity CHECK, append-only events |

Type-check both packages:

```bash
npm run typecheck
```

---

## 6. Demo walkthrough (about 5 minutes)

This walks through the completion criteria in section 9 of the brief. The purple **DEMO** bar at the top shows server time and has the clock controls.

> **About time:** the server runs a *simulated clock* (real time + an offset). **+2 h** moves the offset forward and immediately runs the timeout sweeper, so you can watch the 2-hour rule happen without waiting. **Real time** removes the offset.

1. **Dashboard** (`/`). The KPI tiles show every bucket from the brief. Click a tile to filter the job list. **Needs attention** lists what an operator should handle next: Manual Queue jobs, confirmations about to expire, deadlines at risk, and jobs waiting too long. Try searching for `1012` or filtering by zone.
2. **Automatic timeout on startup.** The seed includes `ORD-1004`, which was assigned more than 2 hours ago and never confirmed. Within ~5 s of startup the background sweeper moves it to the **Manual Queue**. The nav badge counts it.
3. **Create a job.** Click **+ New job**, choose pickup *East*, delivery *West*, priority *High*, then **Create job**. You land on the job page. The history shows `Job created → Ready for assignment`. Clicking *Create* twice (or retrying) does not make a duplicate: the form sends an `Idempotency-Key`.
4. **Review recommendations.** Each eligible rider has a rank, a score and plain-English reasons (minutes to pickup, active jobs, capacity left, deadline fit). Expand **"N rider(s) not eligible"** to see why the others were excluded (off shift, wrong zone, not enough capacity).
5. **Assign, or override.** Click **Assign** on the recommended rider. To pick someone else, click their **Assign**: the system asks for an override reason, which is stored on the assignment and shown in the history.
6. **Confirm or reject.** The job is now *Awaiting confirmation* with a countdown. In **Simulate rider app**, choose **Rider confirms**, or **Rider rejects…** with a reason. A rejection sends the job to the Manual Queue and stops that rider from being recommended for it again.
7. **Watch a timeout.** Assign another ready job (e.g. `ORD-1013`) and don't confirm it. Click **+2 h** in the demo bar. The toast reports the timeout. The job is now in the **Manual Queue**. Its history shows `Assignment timed out` (capacity released) followed by `Moved to Manual Queue`, and **Assignment attempts** keeps the expired attempt.
8. **Investigate & reassign.** Open **Manual queue**. Each row shows why the job is there and the last attempt. Click **Investigate & reassign**. The rider who ignored the offer is still eligible but loses 10 points. Assign a rider, then confirm.
9. **Complete the delivery.** Click **Mark picked up**, then **Mark delivered**. The lifecycle bar fills in and the history tells the whole story, naming the actor at each step (`dispatcher:alice`, `rider:R1`, `system:timeout-sweeper`).
10. **Other edge cases to try**
    - `ORD-1010` (load 6) went straight to the Manual Queue at intake: no rider can carry it.
    - On **Riders**, turn Karthik off shift and reopen a ready job: he moves to "not eligible".
    - **Cancel job…** on any job before pickup releases the reserved capacity. Cancel is not offered after pickup.
    - Switch **Acting as** to *bob* in the header. Later actions are recorded under that name.
    - Open the same ready job in two tabs and, within a few seconds (before auto-refresh), assign a *different* rider in each. The second gets *"changed by someone else"* (409) and its page refreshes. Assigning the *same* rider twice counts as a retry and does nothing.

### The same flow with curl

```bash
API=http://localhost:4000/api
JOB=$(curl -s -XPOST $API/jobs -H 'Content-Type: application/json' -H 'X-Actor: alice' \
  -d '{"reference":"ORD-CURL-1","pickupZone":"CENTRAL","deliveryZone":"NORTH","load":1}' | jq -r .job.id)
curl -s $API/jobs/$JOB/recommendations | jq '.eligible[] | {riderId, score, reasons}'
curl -s -XPOST $API/jobs/$JOB/assignments -H 'Content-Type: application/json' -d '{"riderId":"R3"}' | jq .job.status
curl -s -XPOST $API/dev/clock/advance -H 'Content-Type: application/json' -d '{"minutes":121}' | jq .sweep
curl -s $API/manual-queue | jq '.items[] | {reference, manualQueueReason}'
curl -s $API/jobs/$JOB/events | jq '.items[] | {type, actor, toStatus}'
```

---

## 7. Project layout

```
relay/
├── server/
│   ├── src/
│   │   ├── domain/        # pure rules: types, state machine, scoring, errors (no I/O)
│   │   ├── services/      # workflows: jobs, recommendation, assignment, delivery, timeout, queries
│   │   ├── api/           # request validation (zod) + error → HTTP mapping
│   │   ├── db/            # schema.sql (constraints & indexes), seed data, bootstrap
│   │   ├── app.ts         # Express routes: thin, one service call each
│   │   ├── clock.ts       # injectable clock (system / fixed for tests / simulated for demo)
│   │   └── server.ts      # wiring + background sweeper
│   └── tests/
├── web/src/
│   ├── pages/             # Dashboard, JobDetail, ManualQueue, Riders, NewJob
│   ├── api.ts             # typed API client
│   └── ui.tsx             # shared components, toasts, server-time hook
└── docs/
```

## 8. Assumptions and limitations (short version)

See [ENGINEERING_NOTES.md](docs/ENGINEERING_NOTES.md) for the full list.

- **No authentication.** The dispatcher picks a name in the header, which is sent as `X-Actor` and recorded on every event. Rider actions are simulated in the UI and recorded as `rider:<id>`.
- **Rejected jobs go to the Manual Queue**, not straight to the next rider. This is a deliberate policy choice (see DESIGN.md §6).
- **Cancelling after pickup is blocked.** The parcel is already with the rider and would need a return flow.
- **Travel times are simulated** with a zone-to-zone matrix instead of GPS. A rider's zone updates when they pick up and deliver.
- **One API process.** SQLite plus an in-process sweeper suits a single desk. DESIGN.md §9 explains how this would scale.
