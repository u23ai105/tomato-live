# Tomato Live architecture

The evaluation deployment runs on a single Mumbai EC2 t3.small. The API uses PostgreSQL for logins, actor provisioning, menus, orders, payment confirmation and queue insertion. The separate worker consumes PostgreSQL jobs. The API streams customer updates through SSE. The [deployed proxy](deploy/runtime/https.conf) terminates TLS and streams SSE without buffering. The isolated simulator is disabled on this host.

```mermaid
flowchart LR
    Clients -->|HTTPS| Nginx --> API[NestJS API]
    Operator -->|Admin JWT| API
    Demo[Optional simulation driver] -->|Synthetic actor requests| API
    API -->|transaction| DB[(PostgreSQL + PostGIS)]
    DB -->|due jobs| Worker[Dispatch worker]
    Worker -->|reserve and offer| DB
    Worker -->|successful poll heartbeat| DB
    API -->|readiness probe| DB
    DB -->|change hints| API
    API -->|SSE snapshots| Clients
    API -->|owned order only| Support[Support router]
    Support -->|restricted question| Groq[Optional Groq tool selection]
    Support -->|local intent| Local[Nearest-neighbour classifier]
    Support -->|read-only tools| DB
```

## Data model

Actors own orders or participate as restaurants and riders. A customer and idempotency key identify a stored creation response. An order has a payment history, status events, offers and at most one active assignment. Each rider has one latest location, capacity counters and ordered route stops.

The READY transaction also creates a dispatch job. A separate process claims due jobs with expiring leases. A worker crash leaves the job recoverable. A stale lease holder must lose permission to commit. Pending offers reserve capacity, so two workers competing for the last slot cannot both consume it. Acceptance checks the database clock after acquiring locks and converts the reservation into an active assignment.

## Trade-offs

One database keeps order changes and queue writes atomic. Heavy GPS writes can compete with queue claims, so measure pool waits, queue age and time to first offer under combined load. A single host reduces costs but a host outage interrupts both processes. See the [decision record](docs/DECISIONS.md) for alternatives and recovery tests.

## Storage invariants

| Tables | Guarantee |
| --- | --- |
| actors, riders, restaurants | Role-specific foreign keys. Rider counters stay nonnegative and within capacity. |
| rider_locations | One geography point per rider with a GiST index. Query freshness at dispatch time. |
| menu_items | Positive integer unit prices unique by restaurant and item name. Orders retain their own snapshot. |
| orders, creation_keys | Positive integer paise and customer-scoped retry keys tied to the correct order. |
| payments | Event ID and order each unique. A composite foreign key requires the exact order amount. |
| order_events | Trigger rejects row updates and deletes. Restrict database privileges separately. |
| offers, route_stops | An ACCEPTED offer represents the active assignment. One partial unique index covers both pending and accepted states. Open sequence positions are unique per rider. |
| dispatch_jobs | One unfinished dispatch job per order and at most one expiry job per offer. Lease deadline and token are paired. |
| worker_heartbeats | Process UUID and database time of its latest recorded successful queue poll. A crashed process ages out of eligibility. |
| quota_windows | Shared usage counters keyed by scope and time window. |

Database checks alone cannot ensure every offer reserves a slot. A transaction must update counts and offers together. A 30-second window uses a single start timestamp for both bounds. Pass the timestamp explicitly for both columns. Check the database wall clock after lock acquisition. The SQL tests exercise these patterns directly, before integration into the API.

## Concurrent order changes

Both payment and status transactions lock the order first. A successful payment commits a payment row and an audit event. The restaurant separately checks for that row under the same lock. If cancellation arrives first, a later payment records refund review. If payment arrives first, cancellation flags that payment. Neither path reopens a cancelled order.

READY inserts a dispatch job in the order transaction. An insert failure rolls the status back to ACCEPTED. Cancellation closes active work, clears leases and releases any live claim. Pickup and delivery operate on the assigned rider's stops and increment the route version. Other orders on the same route retain their slots. See [HTTP race tests](test/lifecycle.integration.cjs) for the failure injections and dispatch paths.

## Dispatch and location writes

Each GPS ping uses one parameterized upsert keyed by rider ID. It updates a GiST-indexed geography point without modifying the capacity row. This avoids growing a GPS history table and lets pings proceed during capacity changes. Index updates and PostgreSQL vacuum still cost I/O. A missing or 60-second-old ping makes a rider ineligible without a cleanup process.

The worker claims one job with SKIP LOCKED and commits a 10-second lease. Processing locks the order and rechecks the job token and lease under lock. A worker resuming after a takeover cannot use its old token. Expiry jobs have priority, followed by original READY time. Idle workers sleep 200 ms. No-match attempts release their lease and retry after two seconds.

PostGIS filters by radius and ranks untried candidates by distance and rider ID. After every eligible rider has timed out, the oldest timeout goes first. Locking the nearest rider can cause short waits during a burst. Recheck freshness, radius and capacity before inserting a reservation, offer and expiry job in one transaction. Dispatch currently caps concurrent orders at two or the configured capacity, whichever is smaller. The route planner checks detours before reserving a second slot and again before acceptance.

The acceptance endpoint locks order, offer and rider before checking the database clock. A successful transition transfers one reserved slot into active use and closes the expiry job. Pending offers disappear from reads at their deadline even during a worker outage. The worker must recover to release timed-out reservations and reassign orders. Stopping all workers leaves READY jobs durable but delays offers.

## Live tracking and backpressure

PostgreSQL triggers emit only affected order IDs on commit. One dedicated listener per API instance wakes local subscribers. A feed shared by viewers of the same order permits only one in-flight read and coalesces new hints into a follow-up read. Each refresh reads the assignment, remaining route and position from one database snapshot. Other addresses stay inside the SQL query. The customer ID is checked before sending headers and again in each read.

A timer removes the position and ETA 60 seconds after the latest ping. PostgreSQL bounds expired lifetimes at zero before conversion to integer milliseconds, including month-old samples. Stream timestamps use UTC ISO 8601. A heartbeat and refresh every 15 seconds bound recovery time if hints are missed. Reconnection to PostgreSQL refreshes all active feeds. Slow clients with more than 64 KiB already queued are disconnected. Clients recover with a fresh snapshot. Closing the last connection removes the feed and timers.

The GPS update trigger smooths plausible speed samples with weights of 65% previous speed and 35% new speed, stored as integer m/s. Subsecond samples and speed outliers do not change the speed estimate. A ping after a gap of at least 60 seconds resets it. Movement under three metres over successive samples for at least 90 seconds flags a stop. Route distances stop at the subscribed customer's drop-off. The estimates assume road detours and fixed service times. They need calibration with real trips.

## Abuse controls

An IP limit applies before authentication and an interceptor charges the verified principal and route group after guards. A GPS flood cannot drain the acceptance bucket. The API bounds key counts and removes idle entries under memory pressure. A saturated map rejects new keys instead of evicting active ones. A single-process design avoids storage writes per request. Multiple API replicas would multiply these local allowances. Move the actor buckets to a shared store before scaling out.

## Evidence-based order support

The controller checks the customer's order before any provider request. A local classifier compares inverse-document-frequency weighted word vectors to labeled examples using cosine similarity. It normalizes driver and courier to rider for local comparison and asks for clarification on unsupported actions or an ambiguous match. The outbound privacy filter checks the original terms separately. For eligible questions the configured model selects a single tool. Its only legal arguments are an empty object. The controller supplies the authenticated customer and order ID, irrespective of prompt content. Model prose is discarded.

The router charges the UTC minute and day windows in one PostgreSQL transaction. Defaults are eight calls per minute and 90 per day. If either increment exceeds its budget both roll back. Failed network calls consume budget because the provider may have received them. No database connection is held during inference. The local classifier takes over after 2.5 seconds, a provider error, an invalid call, an exhausted budget or missing credentials. HTTP 429 also triggers a process-local cooldown.

After routing, a read-only repeatable-read transaction verifies ownership again and reads the latest event reference, payment, assignment and tracking snapshot. This prevents a pre-inference order read from being presented as current after a concurrent cancellation. The customer and operations paths share one delay classifier. Stage time starts at payment confirmation, rider acceptance, READY or the current status transition as appropriate. Answers distinguish evidence of an overrun from speculation about its cause. The trace is returned to the caller. Prompts and sensitive provider responses are not persisted.

## Local demand, supply and candidate selection

An unfinished DISPATCH job represents waiting READY demand. Count these jobs within 3 km of the pickup and sum usable slots for fresh riders in that same area. Both use the order’s evaluation environment. These are temporary estimates. Overlapping searches may count the same free slots. The pressure check changes only the search radius. The transaction still locks the chosen rider and atomically reserves a slot. A skipped candidate rolls back to a savepoint, releasing its lock before another candidate is considered. Repeated incompatible candidates require additional database work. Measure skipped counts in dense areas.

The latest decision for each dispatch job is stored in a JSON column. LOCAL starts at 3 km, SURGE expands immediately and RETRY expands after an unsuccessful search. The wider radius is 5 km. An explicit smaller service ceiling clamps either radius. Keeping only the latest decision bounds storage per job but loses intermediate no-match attempts.

## Two-order route planning

PostGIS supplies pairwise distances between the rider and remaining stops. A shared load requires collecting both orders before either drop-off. At most four sequences qualify when both pickups remain, or two when one order is aboard. Compute travel and service time using the tracking assumptions. Compare each arrival against its solo equivalent and reject excessive additional delay or a missed recorded deadline. Among feasible routes choose the earliest final arrival, then the smallest worst customer delay, then stable stop identifiers. This is a local optimum for one rider and two orders.

The worker considers pending as well as accepted work when testing fit. Acceptance locks affected orders in UUID order, then the offer and rider. The planner always recomputes from the current position and accepted route because GPS can change even when the route version stays fixed. A previously picked-up order keeps its completed pickup. Open stops are replaced transactionally under the rider lock. If the proposal no longer fits, close the pending offer and expiry job, release its reservation and enqueue fresh dispatch before returning 409. The other assignment remains active. Route-version changes notify affected tracking feeds without sending another customer's destination.

## Operations dashboard

Nest serves a bundled static client under `/ops/`. The browser makes one admin overview request at a time, waiting two seconds after each refresh. PostgreSQL supplies the metrics, orders, queue, online fleet and events in one read-only repeatable-read transaction. No lock is held while drawing the map or waiting for the next refresh. The display shows the observation time and marks failures as reconnecting. Customer tracking remains event-driven SSE.

| Admin request | Source and limits |
| --- | --- |
| GET /api/admin/ops | Active orders first, up to 300 orders, 300 queue rows, 500 online riders and 30 recent events. Totals use the whole database. |
| GET /api/admin/ops/orders/{id} | Same tracking snapshot as customer SSE plus decision, attempt count, timeline and the assigned rider's remaining stop IDs in sequence. |
| GET /api/admin/delays | The dashboard shows the first 100 active orders with the classified evidence. |
| POST /api/admin/ops/simulation | Starts one city, batch or surge run per API process. Returns 202. Overlapping starts return 409. |
| POST /api/admin/ops/simulation/finish | Stops creation and speeds up remaining simulated trips. It cannot assign or deliver orders directly. |
| POST /api/admin/ops/orders/{id}/ask | Restricted to synthetic owners from the latest run. Calls the normal customer support API with the owner's server-side token. |

Dispatch p95 measures time from READY to the first offer for orders made READY in the past hour that have received an offer. Orders still awaiting a first offer are missing from the percentile. Always inspect the queue alongside it. The delivery counter resets at midnight in Kolkata. Shared routes count BATCH_PLANNED events over an hour. Surge counts jobs created in that hour whose latest recorded decision is SURGE. Sparkline history starts on page load and retains up to 45 observations.

The demo driver uses HTTP for provisioning, checkout, payment, transitions, GPS and offer acceptance. Only the normal workers assign offers. It reads actual stop sequences and accelerates straight-line movement for the walkthrough. After a successful run it removes just those synthetic positions, so the next run cannot assign work to a stopped driver. A crash can leave unfinished orders. Restart the disposable environment in that case. This process-local driver assumes one API instance and a dedicated database. Keep it disabled for load tests and public evaluation. The base map uses [OpenStreetMap tiles](https://operations.osmfoundation.org/policies/tiles/) in the browser with visible attribution. Tile outages leave a position-only map.

## Detecting dispatch failure

The API liveness path answers independently of PostgreSQL. The [readiness probe](src/dispatch/health.ts) reads two facts in one query. A successful queue poll must have been recorded within 20 seconds. No unfinished job can be more than 90 seconds past due without a valid lease. Results are shared across simultaneous probes and cached for one second. SQL errors fail closed. A healthy empty poll counts. A timer running independently of the queue could keep reporting a stalled worker as healthy.

Each process updates its own row at most every five seconds and removes it on graceful shutdown. Startup prunes entries older than a day. The [host check](deploy/runtime/check.sh) restores missing processes and restarts workers if the database responds but no poll is fresh within a minute. It reports overdue jobs separately. A bad job repeatedly rescheduled with a new due time, or just one stalled process, can escape the readiness test. Inspect last_error, oldest READY wait, attempts and the number of fresh processes before diagnosing a shortage.

## Deployment boundary

Only Nginx publishes HTTP and HTTPS ports. The private Compose network carries API traffic and database connections. Migrations run under a dedicated owner connection. Normal requests and both workers use a restricted database role. The API holds signing credentials. External inference requires explicit opt-in and a key. The public service uses the local classifier. A failed idle PostgreSQL connection is evicted and logged without taking down the process. A failed in-flight operation can still return an error, so clients must retain idempotency keys and retry safely.

The release image is built off-host for x86 Linux. Standard CPU credits cap sustained throughput. Short tests on an idle instance may benefit from accrued credits. The API, workers and database share one disk and one failure domain. The [recovery guide](deploy/README.md) covers bootstrapping, renewal, database dumps, service checks and host replacement.
