# RELAY API reference

Base URL: `http://localhost:4000/api`. In the UI's dev server, the same paths are proxied at `http://localhost:5173/api`.

## Conventions

| Topic | Rule |
|---|---|
| Format | JSON in, JSON out. Send `Content-Type: application/json` on requests with a body. |
| Timestamps | Responses use **epoch milliseconds** (`1796041566033`). Inputs accept epoch ms **or** ISO-8601 (`"2026-12-01T15:30:00Z"`). |
| IDs | Server-generated strings: `job_xxxxxxxx`, `asg_xxxxxxxx`. Riders use seed IDs `R1`…`R8`. Zones: `NORTH`, `CENTRAL`, `SOUTH`, `EAST`, `WEST`. |
| Actor | `X-Actor: alice` names who acted. It is stored on every event as `dispatcher:alice`; a value with a colon (`rider:R3`) is used as is. If missing, the actor is `dispatcher:anonymous`. There is no authentication (see ENGINEERING_NOTES). |
| Idempotency | `POST /jobs` accepts `Idempotency-Key: <uuid>`. A repeated request returns the original job. |
| Optimistic concurrency | Mutating job endpoints accept an optional `expectedVersion` (the `version` you last read). If the job has changed since, you get **409 VERSION_CONFLICT** instead of overwriting someone else's change. |
| Retries | Repeating an action that already took effect returns **200** with `"alreadyApplied": true` and writes no new event. This covers assigning the same rider again, confirming twice, and pickup/deliver/cancel twice. |

### Error format

Every error has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "reference: String must contain at least 3 character(s); load: Number must be greater than or equal to 1",
    "details": { "issues": [{ "path": "reference", "message": "String must contain at least 3 character(s)" }] }
  }
}
```

| HTTP | `code` | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Malformed JSON, missing or invalid fields, unknown zone, deadline in the past. `details.issues[]` lists each field. |
| 404 | `NOT_FOUND` | The job, rider, assignment or route does not exist |
| 409 | `INVALID_TRANSITION` | The action is not allowed from the job's current state (e.g. deliver before pickup, confirm an expired assignment). `details.allowed` lists the valid next states. |
| 409 | `VERSION_CONFLICT` | Stale `expectedVersion`: someone else changed the job. Re-read it and retry. |
| 409 | `CONFLICT` | Order reference or idempotency key reused with *different* data, or two assignments collided |
| 422 | `RIDER_NOT_ELIGIBLE` | The chosen rider can't take this job; `details.reasons` explains why |
| 422 | `OVERRIDE_REASON_REQUIRED` | The chosen rider is not the top recommendation and no `overrideReason` was given |
| 500 | `INTERNAL_ERROR` | Unexpected; logged on the server |

---

## Jobs

### `POST /jobs`: create a job

Headers: `Idempotency-Key` (optional, recommended), `X-Actor`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `reference` | string | ✓ | Order ID, unique. 3–40 chars `[A-Za-z0-9._-]` |
| `pickupZone` | string | ✓ | Zone ID |
| `deliveryZone` | string | ✓ | Zone ID |
| `load` | integer | ✓ | Capacity units, 1–20 |
| `priority` | `LOW` \| `NORMAL` \| `HIGH` \| `URGENT` | | Default `NORMAL` |
| `deadlineAt` | ISO string \| epoch ms \| null | | Must be in the future |
| `notes` | string | | ≤ 500 chars |

```bash
curl -XPOST localhost:4000/api/jobs -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: 6f1c...' -H 'X-Actor: alice' \
  -d '{"reference":"ORD-2001","pickupZone":"EAST","deliveryZone":"WEST","load":1,"priority":"HIGH"}'
```

Responses:
- **201** `{ "created": true, "job": JobDetail }`: a new job. Its status is `READY_FOR_ASSIGNMENT`, or `MANUAL_QUEUE` with reason `NO_ELIGIBLE_RIDER` if no rider can take it right now.
- **200** `{ "created": false, "job": JobDetail }`: a duplicate (same idempotency key, or same reference with identical data). Nothing new is created.
- **409** `CONFLICT`: the reference or key was already used with different data.
- **400**: validation error.

### `GET /jobs`: list, search, filter

| Query | Example | Notes |
|---|---|---|
| `status` | `MANUAL_QUEUE` or `ACCEPTED,PICKED_UP` | Comma-separated |
| `zone` | `NORTH` | Matches pickup **or** delivery zone |
| `q` | `1012` | Substring of the order reference, or an exact job ID |
| `page`, `pageSize` | `1`, `25` | `pageSize` ≤ 100 |

Sorted by priority (URGENT first), then newest first.

```json
{
  "items": [{
    "id": "job_3473d7a4", "reference": "ORD-1012", "pickupZone": "EAST", "deliveryZone": "WEST",
    "load": 1, "priority": "URGENT", "deadlineAt": 1796041217197, "status": "READY_FOR_ASSIGNMENT",
    "manualQueueReason": null, "notes": null, "currentAssignmentId": null, "rider": null,
    "confirmationExpiresAt": null, "version": 2, "createdAt": 1796039237197, "updatedAt": 1796039237197
  }],
  "total": 5, "page": 1, "pageSize": 1
}
```

`rider` is `{id, name}` for the live or completed assignment. `confirmationExpiresAt` is set only while the job is waiting for a rider to confirm.

### `GET /jobs/:id`: job detail

Returns the **Job** fields plus:
- `allowedTransitions`: the states this job can move to next (from the state machine)
- `assignments[]`: **every** attempt, oldest first, including rejected, expired and cancelled ones
- `events[]`: the full audit trail (same as `/events`)

### `GET /jobs/:id/events`: history

```json
{ "items": [
  { "id": 41, "type": "RIDER_ASSIGNED", "fromStatus": "READY_FOR_ASSIGNMENT", "toStatus": "AWAITING_CONFIRMATION",
    "actor": "dispatcher:alice", "createdAt": 1796039...,
    "details": { "assignmentId": "asg_1a2b3c4d", "riderId": "R3", "riderName": "Karthik", "rank": 1, "score": 84,
                 "recommendedRiderId": "R3", "override": false, "expiresAt": 1796046...,
                 "topCandidates": [{ "riderId": "R3", "rank": 1, "score": 84 }, { "riderId": "R1", "rank": 2, "score": 78.3 }] } },
  { "id": 44, "type": "ASSIGNMENT_EXPIRED", "fromStatus": null, "toStatus": null, "actor": "system:timeout-sweeper",
    "details": { "assignmentId": "asg_1a2b3c4d", "riderId": "R3", "waitedMinutes": 121, "releasedLoad": 1 } },
  { "id": 45, "type": "MOVED_TO_MANUAL_QUEUE", "fromStatus": "AWAITING_CONFIRMATION", "toStatus": "MANUAL_QUEUE",
    "actor": "system:timeout-sweeper",
    "details": { "reason": "CONFIRMATION_TIMEOUT", "message": "Rider R3 did not confirm within 120 minutes" } }
]}
```

Event types: `JOB_CREATED`, `JOB_READY`, `MOVED_TO_MANUAL_QUEUE`, `RIDER_ASSIGNED`, `RIDER_REASSIGNED`, `ASSIGNMENT_CANCELLED`, `RIDER_CONFIRMED`, `RIDER_REJECTED`, `ASSIGNMENT_EXPIRED`, `PICKED_UP`, `DELIVERED`, `JOB_CANCELLED`. Events are ordered by an auto-increment ID, so ordering is exact even when two events share a timestamp.

### `GET /jobs/:id/recommendations`: ranked riders

Read-only; computed live from current rider state.

```json
{
  "jobId": "job_ebc15c07", "reference": "ORD-1013", "jobStatus": "READY_FOR_ASSIGNMENT", "jobVersion": 2,
  "recommended": "R4", "urgent": true,
  "weights": { "proximity": 0.65, "workload": 0.2, "headroom": 0.15 },
  "eligible": [{
    "riderId": "R4", "riderName": "Meena", "rank": 1, "score": 55.3,
    "travelMinutes": 32, "estimatedDeliveryAt": 1796045406032, "meetsDeadline": true,
    "freeCapacity": 3, "activeJobs": 0,
    "reasons": ["32 min to pickup from EAST", "No active jobs", "1/3 capacity free after this job",
                "Can meet deadline", "Urgent job: proximity weighted higher"],
    "breakdown": { "proximity": 46.7, "workload": 100, "headroom": 33.3, "deadlinePenalty": 0, "noResponsePenalty": 0 }
  }],
  "excluded": [
    { "riderId": "R1", "riderName": "Arjun", "reasons": ["Does not service zone SOUTH, EAST"] },
    { "riderId": "R3", "riderName": "Karthik", "reasons": ["Insufficient capacity: 1 free, job needs 2"] },
    { "riderId": "R5", "riderName": "Ravi", "reasons": ["Rider is unavailable (off shift)"] }
  ]
}
```

DESIGN.md §5 explains the scoring.

### `POST /jobs/:id/assignments`: assign or reassign

Allowed when the job is `READY_FOR_ASSIGNMENT`, `MANUAL_QUEUE`, or `AWAITING_CONFIRMATION`. In the last case it is a reassignment: the pending offer is withdrawn (`ASSIGNMENT_CANCELLED`) and its capacity released first.

| Field | Type | Required | Notes |
|---|---|---|---|
| `riderId` | string | ✓ | Must be eligible at the moment of assignment (checked again on the server) |
| `overrideReason` | string | when not the top pick | ≤ 300 chars. Stored on the assignment and the event |
| `expectedVersion` | integer | | Optimistic lock |

```bash
curl -XPOST localhost:4000/api/jobs/job_ebc15c07/assignments -H 'Content-Type: application/json' -H 'X-Actor: bob' \
  -d '{"riderId":"R7","overrideReason":"Customer requested Suresh","expectedVersion":2}'
```

- **201** `{ "alreadyApplied": false, "assignment": Assignment, "job": JobDetail }`. The job is now `AWAITING_CONFIRMATION`, the rider's capacity is reserved, and `assignment.expiresAt = now + CONFIRMATION_TIMEOUT_MINUTES`.
- **200** with `alreadyApplied: true`: the same rider already holds the pending offer.
- **409** `INVALID_TRANSITION` / `VERSION_CONFLICT` / `CONFLICT`. **422** `RIDER_NOT_ELIGIBLE` / `OVERRIDE_REASON_REQUIRED`. **404** unknown job or rider.

**Assignment** object:

```json
{ "id": "asg_1a2b3c4d", "jobId": "job_…", "riderId": "R7", "riderName": "Suresh", "status": "PENDING",
  "reservedLoad": 2, "assignedBy": "dispatcher:bob", "recommendedRiderId": "R4", "isOverride": true,
  "overrideReason": "Customer requested Suresh", "assignedAt": 1796…, "expiresAt": 1796…,
  "respondedAt": null, "endedAt": null, "endReason": null }
```

Assignment `status`: `PENDING` → `ACCEPTED` → `COMPLETED`, or ends as `REJECTED` / `EXPIRED` / `CANCELLED`.

### `POST /jobs/:id/pickup`, `POST /jobs/:id/deliver`

Body: `{ "expectedVersion"?: number }`.

- pickup: `ACCEPTED → PICKED_UP`. The rider's current zone becomes the pickup zone.
- deliver: `PICKED_UP → DELIVERED`. The assignment becomes `COMPLETED`, capacity is released, and the rider's zone becomes the delivery zone.

**200** `{ "alreadyApplied": bool, "job": JobDetail }`. **409** if the job is in the wrong state (e.g. deliver before pickup).

### `POST /jobs/:id/cancel`

Body: `{ "reason": string (3–300, required), "expectedVersion"?: number }`.

Allowed from any state before `PICKED_UP`. A live assignment is cancelled and its capacity released. **409** after pickup or once delivered.

---

## Assignments (simulated rider app)

The actor defaults to `rider:<riderId>`.

### `POST /assignments/:id/confirm`

`PENDING → ACCEPTED`, and the job moves `AWAITING_CONFIRMATION → ACCEPTED`.

- If the confirmation arrives **after** `expiresAt` (even if the sweeper hasn't run yet), the assignment is expired on the spot, the job goes to the Manual Queue, and the call returns **409** `INVALID_TRANSITION` with `details.assignmentStatus = "EXPIRED"`.
- Confirming an already-accepted assignment returns **200** with `alreadyApplied: true`.

### `POST /assignments/:id/reject`

Body: `{ "reason"?: string }`. `PENDING → REJECTED`: capacity is released and the job goes to `MANUAL_QUEUE` (reason `RIDER_REJECTED`). That rider is no longer recommended for this job.

---

## Manual queue, dashboard, riders, zones

### `GET /manual-queue`

Jobs in `MANUAL_QUEUE`, oldest first. Each has `inQueueSince` and `lastAttempt` (Assignment or null), so a dispatcher can see what failed without opening the job.

`manualQueueReason`: `NO_ELIGIBLE_RIDER` · `CONFIRMATION_TIMEOUT` · `RIDER_REJECTED`.

To act on a queued job, use `GET /jobs/:id/recommendations`, then `POST /jobs/:id/assignments`, or `POST /jobs/:id/cancel`.

### `GET /dashboard/summary`

```json
{
  "now": 1796…,
  "counts": { "total": 15, "awaitingAssignment": 5, "awaitingConfirmation": 2, "inProgress": 2,
              "manualQueue": 4, "delivered": 1, "cancelled": 1, "byStatus": { "READY_FOR_ASSIGNMENT": 5, "…": 0 } },
  "riders": { "total": 8, "available": 7, "withFreeCapacity": 7 },
  "needsAttention": [
    { "severity": "critical", "reason": "In Manual Queue: CONFIRMATION_TIMEOUT", "job": { "…": "Job" } },
    { "severity": "warning", "reason": "Confirmation expires in 5 min", "job": { "…": "Job" } }
  ]
}
```

`needsAttention` lists, one entry per job with critical first: everything in the Manual Queue, confirmations due within 30 min or overdue, open jobs whose deadline is within 30 min or past, and ready jobs waiting more than 15 min.

### `GET /riders` · `GET /riders/:id`

```json
{ "id": "R3", "name": "Karthik", "available": true, "capacity": 2, "reservedLoad": 1, "freeCapacity": 1,
  "activeJobs": 1, "currentZone": "CENTRAL", "zones": ["CENTRAL","EAST","NORTH","SOUTH","WEST"] }
```

`GET /riders/:id` also returns `activeAssignments[]` (with `jobReference` and `jobStatus`).

### `PATCH /riders/:id/availability`

Body `{ "available": boolean }`. Existing assignments are left alone: an accepted job still gets delivered, and a pending one times out as usual. Only new eligibility changes.

### `GET /zones` · `GET /health`

`/health` → `{ ok, now, confirmationTimeoutMinutes, devTools }`. `now` is server time, which may be simulated.

---

## Dev / demo endpoints

These exist only when `DEV_TOOLS=true` (the default). Otherwise they return 404.

| Endpoint | Body | Effect |
|---|---|---|
| `GET /dev/clock` | | `{ now, offsetMinutes }` |
| `POST /dev/clock/advance` | `{ "minutes": 121 }` | Moves the simulated clock forward and **runs the sweeper immediately**. Returns `{ now, offsetMinutes, sweep: { expired: [...] } }` |
| `POST /dev/clock/reset` | | Back to real time |
| `POST /dev/sweep` | | Runs the timeout sweeper now: `{ checkedAt, expired: [{assignmentId, jobId, riderId}] }` |
| `POST /dev/reset` | | Wipes the data and reloads the demo scenario; the clock goes back to real time |
