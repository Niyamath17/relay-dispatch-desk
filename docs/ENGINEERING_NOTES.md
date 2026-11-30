# Engineering notes

## Assumptions

- **One dispatch desk, one process.** A small operation run by a few dispatchers, so one Node process and an embedded SQLite file are enough.
- **Load is one number.** "Capacity units" (parcels, crates…) per job, and a rider's capacity in the same unit. There is no weight/volume split.
- **Zones, not coordinates.** A job has a pickup zone and a delivery zone. A rider must service **both** to be eligible. Travel time comes from a fixed zone-to-zone matrix. A rider's position is their zone, updated on pickup and delivery.
- **Confirmation is simulated.** The "Simulate rider app" buttons call the same API a rider app would, recorded as `rider:<id>`.
- **The timeout is measured from assignment.** Each attempt gets a full `CONFIRMATION_TIMEOUT_MINUTES` window (default 120). A reassignment starts a fresh window.
- **A rejected job goes to the Manual Queue.** It is not auto-offered to the next rider (reasoning in DESIGN.md §6). The rejecting rider is excluded for that job. A rider who let an offer expire is penalised but stays eligible, because they may simply have missed the notification.
- **Going off shift doesn't touch existing work.** Accepted jobs still get delivered, and pending offers time out normally.
- **"Duplicate" means same order reference or same idempotency key.** An identical repeat returns the original. The same reference with different details is refused (409), because it is probably a data error, not a retry.

## Known limitations

- **No authentication or authorisation.** The "Acting as" picker sets `X-Actor`, which is trusted. Every event records the actor, but anyone can claim any name. Rider endpoints don't check that the caller is that rider.
- **No cancellation after pickup.** It would need a return-to-sender flow.
- **A rider can't drop a job after accepting.** A dispatcher can only cancel the whole job before pickup. "Unassign accepted job" would be a useful addition.
- **No editing jobs after creation** (zones, load, deadline). Simplest for consistency: the reserved load stays correct by construction.
- **Polling, not push.** The UI refreshes every 5 s, so two dispatchers can briefly see stale data. Optimistic version checks catch this on write (409 + refresh).
- **Simulated clock is global.** In demo mode, advancing time affects every user of that server. Fine for a reviewer; `DEV_TOOLS=false` turns it off.
- **Rider/zone management is read-only in the UI**, except the availability toggle. Riders and zones come from seed data.
- **Frontend has no automated tests.** I verified it by hand against the demo scenario (README §6). Backend business rules have 64 automated tests.
- **Single SQLite writer.** Fine at this scale. DESIGN.md §9 covers the move to Postgres.

## Incomplete or simplified

- The dashboard's "needs attention" thresholds (30 min to deadline or expiry, 15 min waiting in READY) are constants, not configuration.
- Recommendation weights are constants in `scoring.ts`, documented but not tunable at runtime.
- No pagination on the Manual Queue or the event list. Both are naturally small.

## Three improvements I'd make next

1. **Real rider channel + reminders.** A rider app endpoint with authentication, push notifications on assignment, and a reminder at ~75% of the timeout. Most timeouts are really "missed the notification", so this attacks the cause, not the symptom.
2. **Auto-redispatch with guard rails.** On timeout or rejection, automatically offer the next-best rider up to N attempts or until the deadline gets close, then fall back to the Manual Queue. Make it configurable per priority. This is the "autonomous" half of the desk, and the attempt model and events already support it.
3. **Auth + push updates + Postgres.** Real dispatcher login (so `actor` is trustworthy), server-sent events instead of polling, and Postgres with a `SKIP LOCKED` sweeper so several API instances can run safely.
