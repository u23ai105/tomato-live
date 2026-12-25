# Tomato Live engineering decisions

The project owner chooses each design. A recommendation stays open until the owner selects it. When a decision changes, keep the original rationale and link the replacement. Record smaller implementation choices alongside the code and tests they affect.

## 001 · Where should dispatch run?

**Accepted 21 December 2026 · Option A**

The brief requires an asynchronous queue. The request that marks an order READY must never search for or assign a rider. We can choose how to run the queue consumer.

| Option | What we gain | Cost and likely failure | How to test it |
| --- | --- | --- | --- |
| A. One codebase, separate API and worker processes | Shared rules and types. Restart or scale workers while the API and tracking stay up. | Two process roles to operate. The API can look healthy while the worker is down. Shared storage can still fail or saturate. | Stop all workers, mark orders READY, restart two workers and check recovery and duplicates. Measure oldest queued job age. |
| B. One process with a background consumer | A single process to host and inspect. Easy local startup. | Worker load competes with HTTP and streaming. A process failure drops streams and pauses dispatch. Extra API replicas also start workers. | Saturate the queue while measuring ping latency and stream gaps. Restart the process and verify recovery. |
| C. Independently deployed order, dispatch and tracking services | Independent releases and resource limits for each workload. | More contracts, network hops, credentials and failure paths. Events can arrive twice or out of order. | Partition a service, replay events and verify that order state, rider capacity and tracking converge. |

**Recommendation — A.** It gives us a testable failure boundary within the five-day build. The API can continue taking orders during a worker restart. We can add workers for a burst without multiplying open tracking connections. This choice alone provides no guarantee against double assignment. That needs a separate concurrency decision and a race test.

**What could change the choice?** A single-process hosting limit favors B. Evidence that tracking needs its own scaling or release cycle could justify splitting it out later.

**Walkthrough exercise.** Kill the worker right after READY returns. Explain where the work lives, how a replacement finds it, and why a second delivery cannot consume another rider slot.

**Selection and rationale.** The project owner chose A. Keep the API and dispatch consumer in separate processes in one codebase so a worker restart can leave tracking available. They can share a host for the evaluation budget. If that host fails, both processes go down. The queue, storage and runtime are still open decisions.

**Verification pending.** Run the worker crash and duplicate delivery tests in [the demo plan](DEMO-AND-TESTS.md) and link the results here.

## 002 · Where can we run both processes for ₹0?

**Selected 23 December 2026 · A1, one AWS EC2 t3.small in Mumbai**

The owner delegated sizing. Start with A1 and keep all mandatory features, both simulator and race-test deliverables, all three bonuses and the optional dashboard in scope. The API and worker stay separate processes. Build images and generate simulator traffic off the host.

| Deployment | Benefit | Cost and failure mode |
| --- | --- | --- |
| A1, selected | One machine to deploy and restore, local database calls and more credit in reserve. | About $30.14 in base credits. Processes share 2 GiB and a host outage interrupts all services. |
| A2, fallback | A second t3.small isolates storage from API and worker memory pressure. | About $60.28 with two identically priced hosts. Adds network failures and a second machine to maintain. Each role still has only one host. |

**Why A1.** The evaluation averages 2.5 new orders and 20 location updates per second before other requests. Those averages do not establish peak capacity. A2 helps if the database competes with the application for resources. It cannot fix a race condition, a slow query or a stalled worker. Until we measure contention, A1 has the simpler recovery procedure and lower credit use.

**When to move to A2.** Run the [combined load and recovery tests](DEMO-AND-TESTS.md) before submission. Investigate any out-of-memory restart, sustained queue growth under eligible demand or p95 time to first offer above two seconds. Correct query, locking and configuration issues first. If repeated tests still show contention between storage and the application, benchmark A2 on the same workload and adopt it only if it resolves the bottleneck within the remaining free credits. Any assignment or capacity violation blocks release on either configuration.

The owner requires zero out-of-pocket cost. The evaluation needs a public URL through 31 January 2027, including periods when nobody is testing. Budget for 42 full days, or 1,008 hours. The owner's computer must be able to sleep without interrupting service.

**Organizer guidance checked 21 December.** AccioJob's Round 2 preparation email asks participants to arrange free deployment and gives Vercel and Render as examples. The [public FAQ](https://acciojob.com/aiopen) and [rules](https://acciojob.com/aiopen/rules) do not promise hosting, reimbursement, cloud credits or model API keys. Budget for independent hosting. The rules list contactus@acciojob.com for questions. The organizer's examples do not establish that a free plan can run an always-on queue consumer.

**Revised recommendation — AWS Free Plan, Mumbai.** The owner ruled out Azure after academic verification failed. The existing AWS Free Plan is active and its expiry falls after the evaluation. The [account plan check](https://docs.aws.amazon.com/cli/latest/reference/freetier/get-account-plan-state.html) showed sufficient remaining credits at review time. Keep account identifiers, balances and credentials out of the public repository. Database, queue and runtime choices remain open.

### AWS deployment proposal

Use one Linux EC2 instance with a stable public IPv4 address and a free HTTPS hostname and certificate. Run a reverse proxy, API, dispatch worker and durable storage on the instance. Keep the database and queue private. This saves the cost of a second machine. A host failure takes every component offline, so automatic process restart, tested backups and a reproducible rebuild matter.

**Preflight on 22 December 2026.** In ap-south-1, EC2 listed t3.small as Free Tier eligible. A default VPC exists. The launch permission check using RunInstances with --dry-run returned DryRunOperation for one Amazon Linux 2023 t3.small, 20 GiB encrypted gp3 disk, IMDSv2 required and standard CPU credits. No resources were created. This checks authorization only. Actual capacity, HTTPS reachability, memory usage and latency still require a deployment.

**Cost estimate.** The [AWS Price List API](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/price-changes.html) returned these Mumbai Linux on-demand rates. Use the full 1,008-hour window for a conservative estimate. Account credits are shared with any other workloads.

| Resource | Calculation | Estimated credit use |
| --- | --- | ---: |
| t3.small, 2 burstable vCPUs, 2 GiB RAM | 1,008 × $0.0224/hour | $22.58 |
| Encrypted gp3 storage, baseline performance | 20 GiB × $0.0912/month × 1,008 / 730 | $2.52 |
| One in-use [public IPv4 address](https://aws.amazon.com/vpc/pricing/) | 1,008 × $0.005/hour | $5.04 |
| **Base infrastructure** | **Rounded line items** | **$30.14** |

Reserve $40 in credits for planning, allowing for modest traffic and backups. This is an estimate for the evaluation workload. It excludes paid model APIs, managed databases, paid domains and any other workloads. Keep the [Free account plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) active and avoid actions that upgrade it. Service stops at exhaustion or expiry. Recheck remaining credits after deployment and measure consumption over the first day.

| Choice | Advantage | Main risk and response |
| --- | --- | --- |
| AWS t3.small, recommended | x86 compatibility, existing account and a large credit margin. | 2 GiB is tight. Build elsewhere, bound memory and connection pools, and test the burst with tracking enabled. [Standard CPU credits](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances-standard-mode.html) avoid surplus CPU costs but sustained load can throttle the VM. |
| AWS t4g.small | Lower quoted hourly rate with the same RAM. | ARM64 needs compatible builds and dependencies. It does not solve memory pressure. |
| Google Cloud Free Trial | More memory headroom and $300 in trial credits for eligible new users. | Payment verification, possible prepayment and another account setup. Stop if a deposit is required under the zero-cash constraint. |

**Walkthrough exercise.** Show that a worker restart preserves queued work. Then explain what happens if the entire VM fails, how the database is restored and how remaining credit, memory pressure and queue age are monitored.

### Original alternatives and rationale

The first recommendation was Azure for Students, conditional on verification. The original cost comparison is retained below for context.

| Option | Advantage | Failure mode or trade-off |
| --- | --- | --- |
| A. [Azure for Students](https://azure.microsoft.com/en-us/pricing/offers/ms-azr-0170p) | $100 credit for 12 months for eligible full-time students aged 18+ with academic verification. No card required. | Account, permitted regions, remaining balance and VM quota need verification. At credit exhaustion the subscription stops. |
| B. [Google Cloud Free Trial](https://cloud.google.com/free/docs/free-cloud-features) | $300 for 90 days covers the window if activated now by an eligible new user. Similar single-VM deployment. | Requires a valid payment method and verification. Resources stop when credit or time runs out unless upgraded. Reprice for the chosen region first. |
| C. [Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) | Ongoing free Arm allocation of 1,500 OCPU-hours and 9,000 GB-hours monthly. | Capacity can be unavailable in the home region. Oracle can reclaim idle instances after a seven-day observation period. Check Arm compatibility. |

[Render Free](https://render.com/docs/free) sleeps after 15 minutes without inbound traffic, and its free Postgres expires after 30 days. Both behaviors conflict with this evaluation window.

### Historical estimate for Azure (ruled out)

Checked 21 December 2026 using the [Azure Retail Prices API](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices), Central India, consumption rates in USD. The calculation assumes one Linux VM running continuously, no Spot eviction, and evaluation traffic. These prices do not establish availability in a student subscription.

| Item | Calculation | Estimated credit use |
| --- | --- | ---: |
| [Standard_B2als_v2](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/basv2-series), 2 burstable vCPUs, 4 GiB RAM | 1,008 hours × $0.0246 | $24.80 |
| Standard static public IPv4 | 1,008 hours × $0.005 | $5.04 |
| E4 locally redundant Standard SSD, 32 GiB | $2.64 per month × 1,008 / 730, approximate | $3.65 |
| Disk operations, illustrative allowance | 10 million operations at $0.002 per 10,000 | $2.00 |
| [Outbound data](https://azure.microsoft.com/en-us/pricing/details/bandwidth/) | Assume total eligible internet egress under 100 GB per month | $0 |
| **Estimated usage** | **Rounded line items** | **$35.49** |

Allow **$50 in remaining credit** as a planning target for this configuration, including margin for backups, more I/O and test traffic. This is a budget estimate, not a provider cap. It assumes no paid AI API, purchased domain, managed database, load balancer or paid monitoring. Use an [Azure public IP DNS label](https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/public-ip-addresses) with a free TLS certificate. Price any model provider separately before choosing it. This estimate covers the demo and evaluation workload. Sustained city-scale traffic requires separate measurements.

### Before deployment and submission

1. Check the actual plan, credit expiry, balance, allowed regions, quota and current prices. Avoid paid upgrades and third-party marketplace purchases. Set usage alerts and check the projected run rate after 24 hours.
2. Run services under a supervisor with restart on boot, persist data on disk, cap logs, and back up off the VM. Test a restore. A single host outage affects every component and there is no automatic failover.
3. Prove the public docs, tracking stream and worker still work after an idle period and a reboot. Monitor worker heartbeat, queue age, available memory, disk space and CPU credits. Repeat the burst test from a separate machine.
4. Limit abuse of public evaluation endpoints without blocking the published simulator. Keep production data and real payments off this demonstration deployment.

**Deployment and verification pending.** A1 is selected. No cloud resources have been provisioned for this project.

## 003 · TypeScript with NestJS or Python with FastAPI?

**Accepted 23 December 2026 · TypeScript with NestJS**

The owner wants a familiar language for the walkthrough. Both candidates can implement the full brief. The deciding question is how easily the owner can trace a request across two processes and explain what happens when they race.

| Candidate | Advantage for Tomato | Cost and likely failure |
| --- | --- | --- |
| TypeScript and NestJS | Explicit modules for orders, dispatch and tracking. A [standalone worker](https://docs.nestjs.com/standalone-applications) can load the same services without opening an HTTP port. | More framework wiring. TypeScript types disappear at runtime, so validate incoming requests and queued messages. Synchronous route calculations can delay other work in the same process. |
| Python and FastAPI | Concise request models and OpenAPI setup. [Routers](https://fastapi.tiangolo.com/tutorial/bigger-applications/) keep the API easy to navigate. | Define the separate worker and queue lifecycle explicitly. [BackgroundTasks](https://fastapi.tiangolo.com/tutorial/background-tasks/) alone cannot recover dispatch jobs after a crash. Blocking calls inside async handlers can delay tracking. |

**Selection.** The owner accepted NestJS. Keep separate API and worker entry points, share the order rules, and make the transaction that accepts an offer easy to find. The database and queue choices remain open.

**Walkthrough exercise.** Two requests read the same rider's last available slot before either commits. Explain how this happens across asynchronous waits and separate processes. Show the database operation that allows only one assignment, then run the last-slot test.

**Verification pending.** Measure combined process memory on A1, stream latency during route calculations, and recovery after a worker restart. Run the simulator from another machine.

## 004 · Which database owns orders, payments and assignments?

**Accepted 23 December 2026 · PostgreSQL**

The API and worker must agree on which rider holds each order and how much capacity remains, even if both receive a retry at the same time. The chosen database must be able to commit or undo related changes together.

| Choice | Strength for this workload | Cost or risk |
| --- | --- | --- |
| A. PostgreSQL | A [partial unique index](https://www.postgresql.org/docs/current/indexes-partial.html) can enforce one active assignment per order while retaining history. Conditional updates can safely claim capacity. | Hot rider rows can queue behind locks. Use consistent lock order, short transactions and bounded retries for deadlocks. |
| B. MySQL with InnoDB | [Locking reads](https://dev.mysql.com/doc/refman/8.4/en/innodb-locking-reads.html) and transactions can enforce both rules. An active assignments table keyed by order ID makes ownership explicit. | In this design, removing an active assignment and recording history must happen together. Test for missing history on rollback. |
| C. MongoDB | Embedding an order's timeline can simplify order reads. | If orders and riders are separate documents, accepting an offer requires a [multi-document transaction](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/). This adds replica set setup on A1. |

**Selection.** The owner chose PostgreSQL. It expresses both ownership and assignment history in one table. It also lets us enforce unique customer/idempotency-key pairs and unique payment event IDs in the database. We can choose the location index, job queue and TypeScript data access library independently.

**Proposed acceptance flow to evaluate.** Lock the order and relevant offer in a consistent order. Check the order state, intended rider and offer state. Claim a rider slot with a conditional update that succeeds only below capacity. After any lock wait, use the current database clock to reject an expired offer. Insert the assignment and mark the offer accepted in the same transaction. Roll back all changes on a conflict. A retry of a successful acceptance must return the existing result without consuming another slot. Release each slot once when its active assignment ends.

**Walkthrough exercise.** An order-level lock cannot protect the last slot when two different orders target the same rider. Explain what happens when the second [conditional update](https://www.postgresql.org/docs/current/transaction-iso.html) resumes after the first commits.

**Verification pending.** Race two claims for one order, race two orders for one slot, force a rollback after claiming capacity, and hold a lock across the 30-second deadline. Check assignments and capacity together after each run.

## 005 · How should NestJS access PostgreSQL?

**Accepted 23 December 2026 · Drizzle with node-postgres and parameterized SQL**

All four approaches can implement the dispatch guarantees. Compare the code needed for routine queries, how easy it is to inspect locking and how a developer could accidentally leave a transaction.

| Choice | Advantage | Failure mode and mitigation |
| --- | --- | --- |
| A. [Drizzle](https://orm.drizzle.team/docs/transactions) with node-postgres | Typed routine queries and [parameterized SQL](https://orm.drizzle.team/docs/sql) for locks and conditional writes in the same transaction. | Handwritten result types can drift from SQL. Test against real PostgreSQL and review [generated migrations](https://orm.drizzle.team/docs/drizzle-kit-generate). |
| B. [Prisma](https://www.prisma.io/docs/orm/prisma-client/queries/transactions) | Generated client simplifies routine reads and related records. | Mixing client calls and explicit locking SQL takes care. Pass the transaction client to every participating query. |
| C. [TypeORM](https://typeorm.io/docs/advanced-topics/transactions/) | Entity repositories and query builders fit NestJS services. | An injected global repository can write outside the transaction. Use repositories from the transaction manager. |
| D. [Direct SQL with node-postgres](https://node-postgres.com/features/transactions) | Every query and lock is visible. | More manual row mapping and transaction cleanup. Use one checked-out client per transaction and release it in a finally block. |

**Selection.** The owner accepted A to keep routine queries typed and the concurrency rules visible. Use a single transaction handle for offer acceptance, including any SQL fragments. Keep external network calls outside the transaction.

**Walkthrough exercise.** An acceptance starts at second 29 and waits two seconds for a lock. PostgreSQL's [transaction timestamp](https://www.postgresql.org/docs/current/functions-datetime.html) still shows second 29. Check expires_at against clock_timestamp() in the guarded update after obtaining the relevant locks. If the update affects zero rows, roll back any provisional capacity claim.

**Verification pending.** Apply migrations to an empty test database, force failure between the capacity update and assignment insert, and test the 29-to-31-second race with two connections. Assert no slot leaked and no expired offer was accepted.

## 006 · How should READY reach the dispatch worker?

**Accepted 23 December 2026 · PostgreSQL job table with a separate NestJS worker**

The HTTP handler must persist work for a separate worker. It never searches for riders or creates offers. A successful READY response must survive a crash before a worker starts. A retry must never create a second live offer.

| Choice | Benefit | Cost or failure mode |
| --- | --- | --- |
| A. PostgreSQL job table | Commit READY and its job together. Multiple workers can [skip locked jobs](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE) without another service on A1. | Polling, retry policy and cleanup are our responsibility. Index pending jobs by due time, bound polling and monitor the oldest overdue job. |
| B. Redis with BullMQ | NestJS integration, retries and [delayed jobs](https://docs.bullmq.io/guide/jobs/delayed). | A crash between the database commit and enqueue can lose work. Persist an outbox in PostgreSQL and use a relay with idempotent consumers. A delayed job may run late. |
| C. RabbitMQ | [Publisher confirms and consumer acknowledgements](https://www.rabbitmq.com/docs/confirms) support reliable delivery to independent consumers. | Another service to operate. Still needs a durable handoff from PostgreSQL, redelivery handling and a timeout strategy. |
| D. Kafka | [Partitioned event history](https://kafka.apache.org/intro/) is useful if several independent consumers need replay. | Adds broker, offset and scheduling work for a small dispatch queue. A partition alone cannot enforce capacity across different orders. |

**Selection.** The owner accepted A. Insert a unique dispatch job in the same transaction that marks the order READY. A separate NestJS worker claims due jobs with FOR UPDATE SKIP LOCKED in a short transaction, recording a lease deadline and claim token. After finding candidates, it rechecks the current claim, order eligibility and rider availability. It commits the offer, its expiry job and completion of the original job together. Reject stale claims and enforce at most one pending offer per order. Keep order assignment and rider capacity protections independent of job claiming.

**Recovery and timeouts.** Before commit, a crash rolls back all writes in that transaction. After a claim, a dead worker's lease eventually expires and another worker can try again. After offer commit, the expiry job already exists. At 30 seconds the acceptance path checks the database clock even if the expiry worker is delayed. The expiry handler only expires the matching pending offer and schedules the next candidate. Reschedule normal no-rider cases separately from failures. Back off on transient failures, surface repeated faults for investigation and support safe replay.

**Walkthrough and verification.** Kill the worker immediately after claim and immediately after offer commit. Restart two workers and resume a stale claimant. Check that exactly one valid offer exists, no READY order is stranded and a late accept cannot win. Track queue age and database load during the 300-order burst. Revisit BullMQ if queue activity measurably harms order transactions after tuning.

## 007 · Where should we store the latest rider positions?

**Accepted 23 December 2026 · PostGIS in PostgreSQL**

The evaluator's 100 riders pinging every five seconds average 20 writes per second. A synchronized batch can deliver all 100 at once. The number of riders online during a citywide peak is unknown. Test both patterns before deciding how much traffic A1 can handle.

| Choice | Advantage | Cost and failure mode |
| --- | --- | --- |
| A. PostGIS in PostgreSQL | One query can filter by pickup radius, freshness, capacity and prior offers before ranking riders. No second service on A1. | Frequent updates create index and cleanup work alongside the order and queue workload. Monitor disk writes, dead rows, query plans and dispatch latency. |
| B. Redis GEO for current positions | [GEOADD](https://redis.io/docs/latest/commands/geoadd/) and [GEOSEARCH](https://redis.io/docs/latest/commands/geosearch/) move location traffic off PostgreSQL. | Track freshness per rider separately. A fixed shortlist can hide an eligible rider behind stale or full riders. Expand the search as needed and check capacity in PostgreSQL. After data loss, wait for fresh pings. |
| C. Redis GEO and PostGIS for rider positions | Redis can serve live queries while PostGIS stores sampled positions for route analysis. | Two copies can disagree. Define the live authority, reconcile missed updates, and pay the memory and operational cost of both stores. |

**Selection.** The owner accepted A. Store one current row per rider, separate from the row used for capacity. Update it on each valid ping using a server receipt timestamp. Use a GiST index on geography(Point, 4326), [ST_DWithin](https://postgis.net/docs/ST_DWithin.html) for the radius in meters and [ST_Distance](https://postgis.net/docs/ST_Distance.html) for the final ordering. Break equal distances by rider ID. This ranks geographic distance to pickup. Travel time needs a separate ETA decision.

**Failure handling.** Exclude rows aged 60 seconds or more in the query, even if cleanup is delayed. Recheck eligibility before creating an offer and enforce capacity atomically at acceptance. If the first candidate becomes unavailable, try the next eligible candidate. A failed location read should trigger a retry. Never treat an unknown position as a valid one.

**Walkthrough and tests.** Put a stale rider 100 m away, a full rider 150 m away and a free rider 250 m away. Verify the third gets the offer. Test the exact 60-second cutoff, simultaneous pings, radius boundary, ties, out-of-order updates and a new ping from an offline rider. Inspect the query plan on a realistic dataset. Revisit Redis if measured location traffic degrades dispatch after tuning.

## 008 · How should competing dispatch and acceptance requests coordinate?

**Accepted 23 December 2026 · Option C, short row locks, conditional updates and constraints**

Two workers may pick the same rider for different orders. A worker may also retry one order while an old offer expires. Queue locks protect jobs. The database must separately protect orders, offers and capacity across every API and worker process.

| Choice | Strength | Trade-off |
| --- | --- | --- |
| A. Explicit row locks and application checks | Lock the order and rider, check their state, then write. Straightforward to trace. | Hot riders cause waits. Every writer must follow the locking protocol. |
| B. Optimistic version checks | Update only if the record still has the version read earlier. Works well with few conflicts. | During a rush, many workers may repeatedly select the same rider and retry. Recompute eligibility after a conflict and bound retries. |
| C. Short row locks, guarded updates and constraints | Serialize competing changes to one order. Let PostgreSQL reject excess capacity and conflicting live claims even across processes. | More transition rules and migration tests. Consistent lock order and rollback handling are essential. |

**Selection supersedes the acceptance-only capacity check in 004.** Reserve a slot when issuing an offer. Otherwise 30 simultaneous orders could all offer the same rider a single remaining slot while nearby riders sit idle. Reservations can temporarily reduce utilization if a rider ignores offers. Never hold a database transaction open during the 30-second response window.

1. Find candidates with PostGIS. In a short transaction, lock the order, verify READY and the current job claim, then conditionally increment the rider's reserved count only if reserved + active < capacity. On failure try the next eligible rider. Insert the pending offer and expiry job atomically with the reservation.
2. On acceptance, lock the order, offer and rider in [consistent order](https://www.postgresql.org/docs/current/explicit-locking.html). Check ownership, current order state and the pending offer. After lock waits, transition only if expires_at > clock_timestamp(). Convert one reservation to one active assignment in the same transaction. Return the existing result on a replay by the same rider. A losing attempt cannot change capacity.
3. Expiry or cancellation can release a reservation only when it wins the pending-state transition. Expiry schedules the next eligible rider if the order is still READY. Delivery or allowed cancellation releases an active assignment once. A delayed expiry job must never release an accepted slot. Monitor overdue reservations and retry cleanup.
4. Add [partial unique indexes](https://www.postgresql.org/docs/current/indexes-partial.html) for one pending offer and one active assignment per order. Use non-null counters with checks for nonnegative counts and reserved + active <= capacity. These checks cannot prove that counters match other tables. Reconcile them against pending offers and active assignments during race tests.

**Walkthrough and verification.** Race duplicate jobs, different orders for the final slot, expiry against acceptance, duplicate releases and cancellation against acceptance. Hold the rider lock from second 29 through second 31 and verify the [database clock](https://www.postgresql.org/docs/current/functions-datetime.html) rejects the late claim. Assert both successful progress and zero violations using independent database connections. No tests have run yet.

**Local implementation evidence for 006–008.** The worker commits a ten-second lease, then locks the order and checks the lease token before writing. A three-second lock timeout bounds waits. An idle worker sleeps 200 ms. An unmatched order retries after two seconds. These defaults balance polling overhead and recovery delay. The initial radius is 3 km. Optional sampled_at protects against delayed GPS writes, and server time determines presence. An acceptance requires fresh GPS and a still-live reservation. A duplicate acceptance by the same rider returns the original receipt. Timeout rotates through untried eligible riders first, then the rider with the oldest timeout to avoid permanently stranding an order. See [local test results](DEMO-AND-TESTS.md).

## 009 · How should customers receive live tracking updates?

**Accepted 23 December 2026 · SSE with PostgreSQL LISTEN/NOTIFY and snapshot recovery**

Riders already submit pings over HTTP. The tracking connection only has to carry updates from the server to the customer. Both options satisfy the brief.

| Choice | Advantage | Cost or failure mode |
| --- | --- | --- |
| A. [Server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) at GET /api/orders/:id/track | Matches the supplied HTTP route and is easy to inspect with curl -N. One stream can deliver status, position and ETA. | Proxies can buffer events. Browser [EventSource](https://developer.mozilla.org/en-US/docs/Web/API/EventSource/EventSource) cannot set a custom bearer header. Use streaming fetch with explicit reconnect for the dashboard. |
| B. [WebSocket](https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API) | Two-way messaging and multiple subscriptions on one connection can help an interactive fleet dashboard. | Define message formats, authenticate each subscription and handle reconnects, resubscription and stale state. |

**Selection.** The owner accepted A. Validate the bearer JWT and order ownership before opening the stream. Start with a current snapshot. Send timestamped updates with the latest known position, status and ETA when available. Mark stale data, withhold an unsupported ETA and stop disclosing rider movement at delivery or cancellation. Never include the other customer's destination on a batched route. Close at token expiry and require fresh authorization on reconnect.

**Delivery path.** Each API process maintains one dedicated PostgreSQL [LISTEN](https://www.postgresql.org/docs/current/sql-listen.html) connection. Use transactional notifications as hints to refresh current state for locally subscribed orders. Avoid a database connection per customer. Subscribe before fetching the snapshot and handle notifications received during the read. Refresh active subscriptions after listener recovery. Discard older revisions. A fresh snapshot restores the latest state after a gap without promising every historical GPS ping.

**Walkthrough and tests.** Disable proxy buffering, send heartbeat comments and limit queued writes for slow clients. Test over the public HTTPS URL. Disconnect a customer, move the rider, change order status, then reconnect. Check the first snapshot, cross-customer denial, token expiry, batched-order privacy and termination after delivery. Restart the listener while the stream stays open and confirm state catches up.

## 010 · How should we estimate arrival time?

**Accepted 23 December 2026 · Local estimates per remaining stop**

The brief requires a changing ETA. It does not specify a routing provider or promise live traffic. Keep nearest-rider selection based on pickup distance. Compute delivery ETA separately for each customer, including any earlier stops on a shared route.

| Option | Benefit | Limitation |
| --- | --- | --- |
| A. [PostGIS distance](https://postgis.net/docs/ST_Distance.html) with a road detour factor and smoothed rider speed | Runs locally, works at arbitrary evaluation coordinates and adds no per-request charge. | A single factor cannot model a bridge, one-way street or closure. Mark the estimate as approximate and measure error. |
| B. Self-hosted [OSRM](https://project-osrm.org/docs/v5.24.0/api/) with A as fallback | Uses a road network for route length and duration. | Requires regional map preparation, updates and extra memory on A1. Outside the map or on timeout, fall back to A. No live traffic by default. |
| C. Managed [traffic-aware routing](https://developers.google.com/maps/documentation/routes/config_trade_offs) with A as fallback | Can reflect current traffic where supported. | Sends coordinates externally and introduces billing, quota and network dependencies. Requires a separate cost and privacy decision. |

**Selection.** The owner accepted A behind a replaceable travel-time function. For each leg to the customer's stop, multiply geographic distance by a configurable detour factor and divide by estimated speed in consistent units. Add remaining service time at intermediate stops. Use a default speed until enough valid pings arrive, then smooth plausible speed samples. Filter GPS jumps, avoid dividing by zero and flag extended stops. Assumptions must be calibrated against completed trips.

**Example for testing.** Before pickup, 1 km to the restaurant plus 2 km to the customer at a hypothetical 1.25 detour factor and 18 km/h gives 12.5 minutes of travel. With two minutes remaining at pickup, the estimate is 870 seconds. Immediately after pickup at the restaurant, only 2 km remains, giving 500 seconds. These are fixture inputs, not measured city averages.

**Failure handling and verification.** Refresh on valid pings, status changes and stop reordering. A timer must mark the location stale at 60 seconds even when no further ping arrives. Return no live ETA before assignment, on missing or stale GPS, or after cancellation. Return zero at delivery. For batches, include preceding stops without exposing their coordinates. Test detours, stationary riders, GPS jumps, the stale boundary and reconnects. Compare predictions with actual arrival times and report median and p95 absolute error separately for simulated and real trips if available.

**Implementation evidence for 009 and 010, 23 December.** The tracking migration emits committed order IDs from changes to location, route version and order history. The gateway reads only subscribed orders, shares one feed per order, and refreshes after reconnect. A 15-second heartbeat doubles as recovery from missed notifications. Local tests terminate the PostgreSQL listener and a customer socket, verify authorization on reconnect, and check stale GPS, extended stops, speed filtering, ETA changes and terminal privacy. The stale test moves the server timestamp to 59 seconds ago and waits for the actual timer. These are correctness tests. ETA accuracy on real roads and public network latency remain unknown.

## 011 · How should we authenticate actors and authorize each request?

**Accepted 23 December 2026 · Locally issued access JWTs with role and ownership checks**

All options require four roles and [object-level authorization](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/). A role determines which actions are possible. The authenticated actor's relationship to an order, rider or offer determines which records they may access.

| Choice | Benefit | Cost or failure mode |
| --- | --- | --- |
| A. NestJS issues expiring access JWTs | Simple bearer-token flow for the API, simulator and exact evaluation response. No external identity service. | Users sign in again after expiry. A stolen token can remain valid until expiry unless we check revocation separately. |
| B. Access JWTs and rotating refresh tokens | Long-lived dashboard sessions with shorter access-token lifetimes. | Requires secure refresh storage, rotation, replay detection and handling concurrent refreshes. Keep the evaluation response unchanged. |
| C. Managed identity provider issuing JWTs | Outsources account sign-in and recovery. | Provider setup, quotas and test-user provisioning add dependencies. Our API still enforces order ownership and offer eligibility. |

**Selection.** The owner accepted A. Use a [NestJS authentication guard](https://docs.nestjs.com/security/authentication) by default. Validate the signature with a pinned algorithm, issuer, audience, subject, role and expiration per [JWT best practices](https://www.rfc-editor.org/rfc/rfc8725.html). Keep signing keys separate from payment secrets. Start with a one-hour access lifetime for evaluation actors and 15 minutes for admin sessions. End SSE streams at token expiry. Keep tokens out of URLs, logs and Git.

**Scope.** Customers create orders under their authenticated ID, track their own orders and ask support about them. Restaurants act only on their own orders. Riders update their own locations, read their own offers and accept only an offer addressed to them for the specified order. Only the assigned rider can report pickup or delivery. Check these relationships again inside state-changing transactions. Admins have explicit operations permissions and a separate provisioned login. Cancellation policy remains a separate decision.

**Exceptions.** Public docs remain accessible. Enable POST /api/eval/actors with a deployment flag, preserve the specified payload and response, validate counts, rate-limit abuse and never issue admin tokens there. The payment webhook verifies its own raw-body signature. Neither exception permits unauthenticated access to other routes.

**Walkthrough and tests.** Give customer A the ID of customer B's order. Reject reads, tracking and support tool calls without disclosing the order. Try a mismatched rider path and offer, a restaurant from another order, admin escalation through actor creation, and an expired token on an open stream. Check missing or invalid credentials return 401, disallowed roles return 403 and out-of-scope resources return 404 with the same error envelope.

## 012 · Which order changes are legal, and how should creation retries behave?

**Accepted 23 December 2026 · Separate order, payment and dispatch states, role-specific cancellation, dedicated idempotency table and append-only audit history**

The brief fixes the forward states and requires payment before acceptance. It leaves cancellation permissions and retry response details open. Keep payment, dispatch and order status separate. A verified payment records payment success. The restaurant still decides whether to accept. A rider accepting an offer leaves the order READY.

| Transition | Authorized actor | Guard and effect in the same transaction |
| --- | --- | --- |
| Create → PLACED | Customer | Require a valid Idempotency-Key. Store one order with the original creation response. |
| PLACED → ACCEPTED | Owning restaurant | Require confirmed payment for the correct order and total. |
| ACCEPTED → READY | Owning restaurant | Insert the dispatch job. The worker finds a rider later. |
| READY → PICKED_UP | Assigned rider | Require an active assignment to this rider. |
| PICKED_UP → DELIVERED | Assigned rider | Close the assignment and release one active slot. |

Reject skipped, reversed and repeated status transitions with 409. DELIVERED and CANCELLED are terminal. Lock the order, recheck permissions and state, and record the actor, old state, new state, reason and database timestamp for each committed change.

### Cancellation options

| Option | Who can cancel? | Benefit and cost |
| --- | --- | --- |
| A. Role-specific cutoff | Customer only at PLACED. Owning restaurant and admin at PLACED, ACCEPTED or READY, with a reason. Nobody after pickup. | Protects restaurants once preparation begins while allowing operational exceptions. Customers need help for late cancellations. |
| B. Flexible cutoff | Same as A, but customers can also cancel until pickup. | Easier self-service but risks wasted food and rider trips. |
| C. Strict cutoff | All authorized cancellations end at PLACED. | Simpler cleanup but no recovery path for a kitchen failure after acceptance. |

**Selection A.** In the cancellation transaction, close pending offers or active assignments and release the corresponding capacity once. Stale jobs must recheck order status before offering. A paid cancellation or verified late payment flags the payment for refund review without reopening the order. The mock contract does not specify a refund API. Do not report a completed refund.

**Race example.** Customer cancellation and restaurant acceptance compete for the PLACED row. Whichever commits first makes the other's transition illegal. A restaurant cancellation can still follow a rider's offer acceptance while READY. It must release the active slot. If pickup commits first, cancellation is blocked.

### Creation idempotency

**Selection.** Use a PostgreSQL record unique on (customer_id, idempotency_key) with a fingerprint of the normalized validated request, order ID and original HTTP status and JSON. Claim the key and save the order and response in one transaction. Concurrent inserts must resolve against the unique constraint. A failed transaction leaves no orphan key. Retain the record for the order's lifetime during evaluation.

| Request | Result |
| --- | --- |
| Missing or blank key | 400, no order |
| Same customer, same key and equivalent payload | Replay the original 201 response, even if the order has since advanced. GET returns current state. |
| Same customer, same key and changed payload | 409 IDEMPOTENCY_KEY_REUSED |
| Different customer, same key | Independent order without disclosing the first response |

**Alternative.** A unique key on the order plus a request fingerprint saves response storage, but returning the current order can produce different retry responses. A cache alone can forget keys on eviction.

**Verification pending.** Race 100 identical creates, lose the first HTTP response after commit, retry after READY, and force rollback before commit. Verify one order and one creation event. Race cancellation against payment, dispatch, offer acceptance and pickup. Check payment flags, pending jobs, assignment history and rider counters after each interleaving.

## 013 · How should the payment webhook handle retries and replays?

**Accepted 23 December 2026 · Option A, synchronous transaction and explicit replay rejection**

The contract requires POST /api/payments/webhook, payment.succeeded, an event ID, an order ID, an amount and X-Signature with t and v1. The checklist asks for forged and replayed events to be rejected. It does not define the freshness window or the duplicate HTTP status.

| Option | Advantage | Trade-off |
| --- | --- | --- |
| A. Commit immediately and return 409 for a replay | The restaurant can accept immediately after a successful response. Duplicate rejection is visible to evaluators. | A provider that retries every non-2xx response may retry indefinitely after a lost acknowledgement. |
| B. Commit immediately and return 200 for an identical retry | Stops a retrying provider while applying the effect only once. Reusing an ID with different payment data still returns 409. | A replay appears successful to tests that expect explicit rejection. |
| C. Save a verified event for a worker and return 202 | Smooths large webhook bursts and isolates slow processing. | Acceptance can race an unprocessed payment. Requires worker recovery and a visible processing state. |

**Recommended verification for all options.** Preserve [raw request bytes](https://docs.nestjs.com/faq/raw-body). Validate header format and require a single Unix timestamp and one 64-character hex digest. Use [Node crypto](https://nodejs.org/api/crypto.html) to compute HMAC-SHA256 over the original timestamp text, a literal dot and the raw bytes. Compare equal-length decoded digests using timingSafeEqual. Reject invalid signatures and timestamps more than 300 seconds old or ahead with 401. The five-minute tolerance is proposed. Verify before looking up any order or recording an event. Restrict the shared test secret to the mock deployment. Never print it or commit it.

**Selected transaction.** Validate the event schema, lock the order and compare amount to its stored total in the same monetary units using exact arithmetic. Reject mismatches without marking payment successful. Enforce unique event IDs and one successful payment per order, including when different event IDs arrive concurrently. Reject an existing event ID even if the payload changes. Record conflicting payment notifications for investigation without applying a second credit. Write the payment and audit record atomically. Return 200 only after commit. A database failure rolls back the event claim so a retry can succeed.

**Order behavior.** A valid success marks payment as successful and leaves PLACED unchanged. The restaurant must explicitly accept. If cancellation wins the lock, record a valid late payment for refund review and leave the order CANCELLED. The reverse ordering must converge on the same outcome.

**Verification pending.** Run fixtures with whitespace changes, malformed signatures, stale and future timestamps, an incorrect amount, a freshly signed duplicate, two IDs for one order, concurrent identical requests, a lost response and a forced rollback. Assert one successful payment effect and exactly one associated success audit record.

**Implementation evidence for 012 and 013, 23 December.** In test/lifecycle.integration.cjs, 12 parallel signed requests for the same order produce one success and one success audit event. A forced audit failure rolls back the payment and allows the same event to succeed on retry. Forced queue failure leaves the order ACCEPTED, and eight READY attempts after recovery produce a single job. Concurrent pickup and cancellation have one winner. Lifecycle tests now send GPS pings, let the worker create offers and use HTTP for acceptance. A payment that needs refund review still requires human action. The demo provider does not execute refunds.

## 014 · How should AI support answer questions without inventing order facts?

**Accepted 23 December 2026 · GroqCloud tool calling with local fallback and server-rendered answers**

POST /api/support/ask must answer location and delay questions with current data. The brief specifies no tool names, so the names below are proposals. Use a read-only interface shared by the live model and the fallback.

| Option | Benefit | Risk and mitigation |
| --- | --- | --- |
| A. [GroqCloud tool calling](https://console.groq.com/docs/tool-use/overview) with a local fallback | One model request selects the tool. NestJS formats the results, saving a second request and keeping order data local. | The [free plan](https://console.groq.com/docs/rate-limits) lists 10 requests/minute and 100/day for openai/gpt-oss-20b at review time, with token limits too. Verify the actual account quota and test exhaustion. |
| B. [Gemini function calling](https://ai.google.dev/gemini-api/docs/function-calling) with the same fallback | A second provider option using the same internal tool contract. | Check the selected model's [free tier and data terms](https://ai.google.dev/gemini-api/docs/pricing). Free-tier content may be used for product improvement. |
| C. Local intent classifier calling the same tools | No provider downtime, external data transfer or per-request fees. | Needs representative training and evaluation questions. Unfamiliar phrasing may be misclassified. Demonstrate actual tool calls and ask for clarification below the confidence threshold. |

**Selection A.** Authenticate the customer and verify order ownership before invoking a provider. Only send a sanitized question and the permitted function schemas. Keep customer IDs, raw coordinates, addresses, tokens, order IDs and database results out of model requests. Use local processing if the text cannot be safely reduced. Do not let the model select an order or supply credentials. Reject unrecognized functions and unexpected arguments. Recheck ownership in the tool query.

**Tools and evidence.** get_order_tracking reads the order, current assignment, latest authorized location and ETA. explain_order_delay compares the event timeline with a recorded estimate or documented stage threshold. Classify the observed stage for operations, such as kitchen overrun, waiting for a rider or a pickup overrun. Report stale GPS as a tracking gap. Distinguish a missed estimate from an unknown cause. Never infer traffic from a stationary rider. Before a baseline exists, do not claim lateness.

**Recovery.** On timeout, quota exhaustion or invalid tool selection, route the two supported intents locally through the same tools and label the fallback in the trace. Ask for clarification if the question is ambiguous. If an authorized tool fails, say the order data is unavailable. Record tool name, mode, latency and evidence references without raw prompts or secrets. Keep AI calls outside dispatch and payment transactions.

**Walkthrough and tests.** Change the order status and ask the same question again. Show a real model tool call and its result, then repeat with the provider offline. Test wrong-owner requests, fabricated status in the question, stale GPS, an unconfirmed cause, batching privacy and a late payment. Measure intent selection and factual accuracy separately. The [live provider walkthrough](DEMO-AND-TESTS.md) passed on the local API. Account-wide quota exhaustion and the public deployment have not been tested against Groq.

**Implementation, 23 December.** A local weighted nearest-neighbour classifier handles familiar questions without credentials. Unknown or ambiguous input gets clarification. The fallback can miss novel paraphrases. Add regression examples when that happens. Only bounded, vocabulary-checked text is eligible for the external tool router. The safety boundary is server-side ownership, an allowlist of two tools with no arguments and factual responses composed from a fresh database transaction. Changing the prompt cannot change the authenticated order. The live test is opt-in and fails if it falls back. Local budgets of eight requests per minute and 90 per UTC day leave headroom against the [published Groq limits](https://console.groq.com/docs/rate-limits) reviewed for this project. They cannot guarantee provider availability.

**Thresholds and evidence.** The [stage thresholds](../README.md#ai-support-and-delay-classification) are initial engineering choices. Measure false alerts against real trips before treating them as service objectives. Tests cover stale GPS, a missed estimate, cancellation during inference, forged tool arguments, unauthorized access, timeouts, database failure and exhausted quotas. Follow the [demo](../README.md#ai-support-and-delay-classification) and explain why a stale location cannot establish traffic.

## 015 · When should two orders share one rider route?

**Accepted 23 December 2026 · Option B, multi-restaurant two-order route enumeration**

The bonus calls for two orders on one route. Two assignments alone do not demonstrate a shared route. Preserve nearest-eligible dispatch, the 30-second offer window, capacity reservations and separate authorization for each customer. Do not delay an available first order to wait for a partner.

| Choice | Benefit | Trade-off |
| --- | --- | --- |
| A. Same restaurant only | One pickup location and two possible drop-off sequences. Easy to explain and test. | Misses nearby restaurants. Even a shared pickup can lead to opposite-direction deliveries, so check detours. |
| B. Enumerate feasible routes for two orders | Compares pickup and delivery sequences explicitly. Can handle nearby restaurants and reject long detours. | Requires ETA assumptions and revalidation if either order changes while an offer is open. |
| C. Optimize batches across the fleet | Can consider many riders and orders together. | Waiting for a planning window risks slower first offers and conflicts with nearest-rider priority. More moving parts on A1. |

**Selection B.** Examine fresh riders with capacity in distance order. Never bypass a closer eligible rider for a batching opportunity. For a rider carrying one order or committed to its pickup, compare routes to the remaining stops. Preserve completed stops and require each pickup before its delivery. When both pickups remain, six of the 24 permutations respect precedence. Four of those collect both orders before either delivery. The other two are sequential trips. If the first order is already aboard, only consider picking up the second before the first drop-off for a shared load.

**Proposed policy.** Start with a configurable five-minute maximum extra ETA for each customer against its remaining solo route from the same rider position and time. Respect any earlier promised deadline. Rank feasible shared routes by total remaining travel time, then smallest maximum delay and stable stop IDs. If there is no fit, use ordinary dispatch for the next eligible candidate. Never relax capacity or timeout rules. ETA predictions are estimates, not delivery guarantees.

**Race handling.** A proposed route is provisional. Reserve the second slot atomically. On acceptance, lock affected orders in ID order, then the offer and rider, recheck the route version, eligibility and expiry, and save the ordered stops and assignment together. A stale proposal must be recomputed or invalidated and requeued with its reservation released once. Cancellation and delivery update only the affected stops and slot. Refresh each customer's ETA without exposing the other address.

**Illustrative calculation checked by enumeration.** Use a straight road, rider at km 0, A from km 1 to 4, B from km 2 to 5, four minutes per km and a minute at each intermediate stop. Solo arrivals are 17 and 21 minutes. Only pickup A → pickup B → deliver A → deliver B meets both five-minute limits, with arrivals at 18 and 23 minutes. Moving B's destination to km −3 leaves zero acceptable shared routes. This calculation checks the example only. Local integration tests now cover concurrent offers, cancellation, partial pickup, capacity one, GPS staleness, duplicate acceptance and route privacy. The live planner uses 120 seconds at a pickup and 60 at an intermediate delivery. The illustrative calculation above uses one minute for both to isolate ordering.

**Implementation evidence.** The worker tests fit with live reservations, then the API recomputes on every acceptance, including when the route version is unchanged. This costs a small distance matrix but covers GPS movement between offer and acceptance. Tests include two restaurants, opposite-direction drop-offs, completed pickup preservation, changed GPS leading to rejection, duplicate rejection and a promised deadline. The route is guidance, so an out-of-order real-world stop can change estimated arrivals. The next tracking snapshot uses the remaining stops.

## 016 · How should dispatch respond to a demand surge?

**Accepted 23 December 2026 · Local demand and available capacity with bounded radius expansion**

Surge changes how dispatch searches for a rider. It never changes prices, the maximum service radius, rider capacity, route limits or the 30-second acceptance deadline. Distances and timing below are proposed settings, not competition requirements.

| Option | Advantage | Failure mode or cost |
| --- | --- | --- |
| A. One citywide demand signal | A single count of waiting orders versus free slots is cheap to compute. | Spare riders across the city can hide a restaurant cluster with no nearby capacity. |
| B. Local pressure around each pickup | PostGIS can detect a shortage near the restaurant. No fixed zone boundaries or external service. | Overlapping neighborhoods can count the same slots. Treat counts as estimates, recheck each candidate and reserve atomically. |
| C. Predicted demand by zone | Historical demand could help position riders before a rush. | No representative historical data yet. Incorrect predictions can draw riders away from current orders. |

**Selection B.** Within an initial 3 km of pickup, count READY orders still waiting for an offer or assignment, including the current order, and sum free slots of fresh riders after active orders and reservations. The two-order batching limit also caps usable slots. A slot may still be unsuitable for a particular route. When demand exceeds slots, search up to 5 km immediately. Otherwise start at 3 km and expand on the next retry after two seconds if no one qualifies. Always clamp both radii to the configured service maximum. If that maximum is 3 km, never offer beyond it.

**Fairness and recovery.** Process due dispatch jobs by original READY time, keeping it across retries. Give unmatched jobs a future retry time so they cannot monopolize the queue. Keep expiry work timely. Choose the nearest eligible rider at each attempt. Recheck freshness, capacity and detour limits, even under surge. If all slots are occupied, keep the order queued. Priority cannot guarantee delivery when supply never returns.

**Walkthrough and verification.** With eight waiting orders and two nearby free slots, the closest compatible rider may be 3.8 km away if the closer slots fail route constraints. Verify that expansion finds that rider, but an eligible rider at 1.2 km always wins. Record demand, free slots, chosen radius and reason. Compare identical seeded runs with and without the policy using p95 time to first offer, oldest waiting order, pickup distance and capacity violations. Check edge-of-radius, zero-supply and sustained-arrival cases. No live performance claim yet.

**Implementation evidence.** The [controlled comparison](DEMO-AND-TESTS.md) uses the same positions and arrivals both times. Immediate expansion avoids a retry in a clear shortage. This is not a general speed guarantee. Supply estimates do not prove route compatibility. An integration test gives the nearest rider spare capacity but an incompatible route and verifies expansion on retry. Another gives a closer rider only one slot and checks the next order uses the farther rider. The generated service ceiling is now 5 km. A smaller configured ceiling still wins.

## 017 · How do we limit abuse without blocking the evaluator?

**Accepted 23 December 2026 · Layered rate limits**

| Option | Advantage | Cost or failure mode |
| --- | --- | --- |
| A. IP limit alone | Easy to apply before authentication. | A simulator or campus network shares an IP. One client can exhaust the allowance for every rider. |
| B. Redis atomic token buckets | Consistent actor quotas across API replicas. | Adds memory, a network dependency and an outage policy to the single-server deployment. |
| C. Generous Nginx IP limit plus NestJS actor limits | Isolates riders and routes with no database writes per ping or new service on A1. | In-memory counters reset on restart and multiply across API processes. Revisit B before adding replicas. |

**Selection C.** Accept client IPs only from trusted infrastructure. Keep the API behind the proxy. Use a broad IP ceiling before JWT verification, then key bounded, idle-expiring token buckets by verified role, subject and route group. Use a monotonic clock and update each bucket synchronously. A burst spends saved tokens. Reject excess traffic with 429, Retry-After and the common JSON error format at both layers.

**Starting values to test.** Allow one GPS update per second per rider with a burst of five, and five offer reads per second with a burst of ten. Keep acceptance separate so polling cannot consume its allowance. Limit open tracking streams per customer and release slots on disconnect or token expiry. Count reconnects separately from events. Give signed payments and order transitions headroom for a single busy restaurant. Verify signatures before charging any provider-specific quota. Cap actor creation by both requests and total actors per IP, allowing at least 100 riders, 300 customers and a restaurant in one call. Use atomic PostgreSQL counters for provisioning and shared AI budgets only. Fall back to local support tools on model quota exhaustion.

**Sizing exercise.** For 120 seconds on one IP, assume 100 riders polling once per second, synchronized GPS every five seconds and alternating two and three orders per second. Budget seven requests per order for creation, payment, four transitions and offer acceptance. A local calculation with arrivals grouped at each second gives 16,500 requests and a peak of 221 in one second. A bucket refilling 100/s with 100 initial and maximum tokens would reject 4,500. At 500/s with 1,000 initial and maximum tokens it rejects zero. These are illustrative counts excluding tracking, retries and setup. They do not measure server capacity or proxy behavior.

**Verification.** Replay through HTTPS with SSE reconnects and retries. Flood one rider's GPS endpoint, check another rider can ping and the first can still accept. Verify refill, bounded memory, proxy error format, forged forwarding headers and restart behavior. Measure legitimate 429s, CPU and p95 latency before tuning the proxy ceiling.

**Implementation evidence for 017, 23 December.** A Nest interceptor runs after JWT or payment signature checks. Grouping by operation isolates offer acceptance from GPS and poll floods. Middleware provides a broad IP limit even without Nginx. The client-visible contract is HTTP 429 with Retry-After seconds and a JSON error. The TLS proxy test temporarily lowers the edge rate to force rejection without sending thousands of requests. GPS tests use independent riders so adjacent scenarios do not accidentally share a depleted bucket. The simulator ran with the normal API limits enabled. The separate AI provider budget belongs to the support integration.

## 018 · How should we represent money?

**Accepted 23 December 2026 · Option C, integer paise**

| Choice | Advantage | Cost |
| --- | --- | --- |
| A. Floating point | Native JavaScript arithmetic | Binary rounding makes payment comparisons unreliable. |
| B. PostgreSQL NUMERIC | Exact decimal arithmetic and flexible scale | Requires a decimal conversion policy in TypeScript. |
| C. Integer paise | Exact equality and simple sums with a fixed INR scale | Convert at the boundary and reject overflow. |

Order total and webhook amount use rupees externally. The brief leaves currency units unspecified. Split decimal digits once and perform arithmetic in paise. A positive PostgreSQL integer supports ₹0.01 through ₹21,474,836.47. Check derived totals before storing. Revisit bigint if the range grows. JSON number parsing can discard precision before validation. Use the original decimal token when strict lexical precision matters.

The payment foreign key includes the amount so a mismatch cannot commit. The extra unique index costs storage and makes a paid total immutable while referenced. See src/money.ts and test/money.test.cjs for boundary checks.

**Implementation detail for 008.** One offer row changes from PENDING to ACCEPTED and becomes the assignment. A single partial unique index forbids overlap across both states. This saves a cross-table protocol but makes historical interpretation depend on the state and accepted timestamp. Record changes in order_events. SQL tests cover concurrent reservations, competing offers, rollback and expiry after a lock wait. The [local dispatch runs](DEMO-AND-TESTS.md) exercise this with two worker processes.

## 019 · Who sets the order price?

**Accepted 23 December 2026 · Option C, menu checkout with isolated evaluation totals**

| Choice | Advantage | Failure mode |
| --- | --- | --- |
| A. Accept a customer total | Simple synthetic workload | A customer can choose a lower price. |
| B. Require menu IDs for every order | Server controls prices | A simulator with no menu discovery step cannot submit an order. |
| C. Menu checkout plus a gated total | Supports both workflows | An exposed evaluation path could bypass pricing. Check the flag, signed actor type and restaurant environment. |

The brief leaves the creation body open. Require restaurant_id and dropoff coordinates, plus exactly one of items or total. For menu checkout resolve every item against that restaurant in one query. Save names, quantities and integer unit prices on the order. Reprice only new checkouts. Direct totals are synthetic test input. Never enable the evaluation hook on a production instance.

**Concurrency.** Normalize UUIDs, line order and coordinates before hashing. Acquire a transaction-scoped PostgreSQL advisory lock on the customer and key before reading creation_keys. The unique constraint remains the final guard. An advisory hash collision can serialize unrelated requests, but the full key still determines replay. Hot retries can occupy pool connections. Save the response, order and audit event together. No worker or external call runs inside this transaction.

**Evidence.** test/orders.integration.cjs sends 100 parallel HTTP retries and checks for one order and one event. It changes menu prices and verifies the original response remains stable. It also verifies cross-restaurant rejection, actor isolation, admin login and disabled evaluation access. This isolated retry test sets a later status directly. Separate lifecycle tests exercise the transition API.

## 020 · How should the demo expose dispatch behavior?

**23 December 2026 · Implemented recommendation B.** An interviewer should be able to see a reservation, the policy behind it and the eventual assignment. Customer tracking has a narrower authorization scope.

| Option | Advantage | Cost or failure mode |
| --- | --- | --- |
| A. Replay a saved run | Predictable timing and no external dependencies | Cannot verify the current worker, GPS expiry or support tools |
| B. Admin snapshot and an isolated HTTP driver | Real workers and constraints, one deployable, no second event store | Two-second polling can miss a short state. The driver holds synthetic owner tokens in memory. |
| C. Stream every admin change through a separate projection | Lower latency for large operations teams | Requires persistent offsets, reconnection logic, projection repair and another service to operate |

**Why B.** The company-wide view joins multiple orders, riders and jobs. A read-only repeatable-read transaction makes each overview internally consistent. A reconnect just takes a fresh snapshot. Keep the per-customer SSE path separate. Limit result sets, index the recent events, jobs, offers and timestamps, and record order history durably so a missed event can still be inspected. Indexes add storage and write work. If dashboard readers start delaying assignment, measure query plans and pool waits, then share a short-lived snapshot across admin sessions or move reporting to a read replica. The overview and a subsequently opened order can legitimately differ as work commits.

**Failure modes.** Never mix simulator and evaluator riders. The dispatcher intentionally matches eligible actors within an environment. A shared evaluation database could send the evaluator's order to an unattended demo rider. Require a dedicated database, an explicit simulation flag and an admin token. The launcher adds its loopback session only in the test process. Ordinary deployment uses admin login. A stopped worker leaves orders in Queue, and a driver timeout marks the run failed. Recreate the disposable environment after failure. Lost map tiles hide road context while the rider and order lists remain usable. Accelerated coordinates test software behavior and cannot validate road travel accuracy.

**Walkthrough question.** How can dispatch p95 stay low during a shortage? It only observes orders which received a first offer. Inspect the oldest READY wait in Queue alongside p95. Run `npm run test:burst` to demonstrate 100 orders waiting behind the first 200.

## 021 · How do we keep A1 running on a Free Plan?

**23 December 2026 · Deployment design.** The owner selected a single host and zero out-of-pocket cost. We use a 20 GiB encrypted root volume and one static public IP. A dry run checks launch permission, account type, expiry, available credit reserve, and instance type eligibility. Credit exhaustion can end service early. The scripts never request a paid plan.

| Choice | Advantage | Trade-off or failure |
| --- | --- | --- |
| One Compose project with restart policies, selected | Reuses one Linux release for the API, both workers and the migration job. One host can run the same stack as the release test. | A host outage interrupts every role. Enforce memory limits, cap logs, keep PostgreSQL private and track disk usage. |
| Separate database VM | Isolates database CPU and filesystem load. | Extra credits, network paths and recovery work. Revisit if representative tests show resource contention. |
| Managed database plus application platform | Less database maintenance and independent scaling. | Plan eligibility, external connection limits, deployment effort and cost uncertainty in this window. |

**HTTPS.** Choose a reserved IP with a [Let's Encrypt IP certificate](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) to avoid a paid domain. The address survives an instance restart. Six-day validity makes automated renewal essential. Keep TCP 80 available for challenges, check renewal every six hours and inspect the remaining certificate lifetime. A domain would make a later move to another address easier.

**Why separate migration credentials?** The API and workers share a runtime role limited to application tables. A disposable migration job has the database owner role needed to install PostGIS and change the schema. Only the API receives the signing and provider credentials. Root on the host remains trusted. Keep the recovery material outside Git.

**Recovery evidence.** A database restart initially triggered an unhandled error on idle pooled PostgreSQL connections, terminating the API and workers. Docker brought them back, but process death would disrupt tracking. We now listen for pool errors, let the pool evict the broken connection and reconnect on demand. Active transaction failures still reach the caller. The release test checks for zero application restarts, performs a real restore and exercises worker downtime. Local dumps alone do not survive losing the disk.

**Walkthrough question.** How would a healthy HTTP endpoint hide a stopped dispatch worker? Liveness only tests the API process. Compare the worker count and overdue job timestamps with the oldest READY wait. Work regularly rescheduled due to capacity should lead to a supply investigation. Jobs with past-due processing times and expired leases need a worker investigation. See the [operations runbook](../deploy/README.md).

## 022 · What did the first public load run change?

**24 December 2026 · Independent rider schedules with bounded concurrency.** The first simulator waited for all riders to finish each stage of a polling round. When server CPU credits were low and the fleet was busy, slow requests delayed the next round for everyone. One accept arrived after expiry and correctly returned 409. The driver failed the run and the evaluation database was archived.

| Option | Benefit | Risk |
| --- | --- | --- |
| Keep synchronized rounds | Simple counts and shared tick times | One slow rider delays unrelated riders |
| Give each rider its own loop with 20 concurrent turns, selected | Each rider serializes its own GPS, stops and acceptance while others advance | GPS can still drift at saturation. Report both minimum and maximum ping counts |
| Buy continuous CPU or switch to Unlimited | More sustained throughput | Can consume additional account credits, conflicting with the cost constraint |

The simulator records an assignment after a successful acceptance receipt. It checks duplicate order IDs, capacity, the route and terminal SSE messages. An unexpected 409 still fails the run. A separate test holds one poll while the other nine riders send fresh positions. The public retest benefited from idle time as well as the scheduler change. A single passing two-minute workload cannot prove sustained throughput or performance immediately after a CPU-heavy deployment.

**Cost boundary.** Keep AWS on its [Free account plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) and EC2 on Standard CPU credits. No paid upgrade is part of this project. The account closes if the Free Plan expires or the credits run out. Avoid paid-plan upgrades, including triggers such as joining AWS Organizations. The [Groq billing tier](https://console.groq.com/docs/billing-faqs) could not be verified for the supplied key. Remove that key from the public API and default to the local classifier on the disposable dashboard. Both use the same two owner-checked tools. The local classifier trades paraphrase coverage for predictable cost and latency.

## 023 · How do we know dispatch is working?

**24 December 2026 · Implemented.** An API-only check misses frozen workers. A scheduled synthetic order would exercise the entire pipeline but continuously create evaluation records and require a paying test customer or a mock provider. The chosen [readiness check](../src/dispatch/health.ts) uses existing PostgreSQL state. Only a successful queue poll can refresh a worker's heartbeat, including an idle poll. One row per process and a five-second write interval cost at most about 0.4 heartbeat upserts/s for two steady workers.

Readiness requires a heartbeat newer than 20 seconds, tolerating several missed writes. A due job lacking a valid lease for the current check also fails readiness if its due time is more than 90 seconds old. Scheduled capacity retries move that time forward. Liveness stays independent so a database restart does not trigger an API restart loop. A minute without a fresh poll triggers worker recovery during the next host check. The probe can miss a continually failing job that reschedules itself. Investigate attempts and oldest READY wait as well. Revisit if queues need separate worker pools or an external availability target.

**Walkthrough check.** Stop both workers in the [release test](../test/release.sh). Why do eight READY orders survive and why does HTTP liveness still return 200? Compare with an unavailable database and a valid job lease.

## 024 · Which network address should consume a rate limit?

**24 December 2026 · Implemented.** Trusting no proxy behind Nginx merges clients under the proxy address. Trusting every forwarded address accepts client-supplied identities. The [Express proxy guide](https://expressjs.com/en/guide/behind-proxies.html) distinguishes numeric hops from string addresses. Reading the environment value as the string “1” did not select a numeric hop. The API now passes the number 1 in this deployment. Nginx overwrites the forwarding chain and only Nginx publishes ports. Keep the default untrusted for direct connections. Revisit before adding ingress paths of unequal length.

The edge rejects bodies above 100 KiB using the common JSON envelope. Proxy-generated upstream failures return a retryable 503. The API marks responses private and non-cacheable, including tracking streams. The [regression tests](../test/bootstrap.test.cjs) check forwarded headers with and without a trusted hop. A shared office NAT still shares one IP quota, so authenticated quotas are separate.

## 025 · How do we update one host within the zero-cost constraint?

**24 December 2026 · Implemented.** A second stack would support a switch with less downtime but consume additional resources. Overwriting a running installation without preserving a fallback makes recovery harder. The [compatible update](../deploy/update.sh) stages a local image, snapshots the database, preserves prior files and tags, uses the pinned host key and leaves certificate issuance alone. It checks the Free Plan, reserve, target host and Standard CPU mode. A transient systemd unit can finish even if the operator disconnects. Simulated failures test rollback at startup, Nginx validation and readiness. The live update tested the happy path. Database migrations remain applied to protect post-backup writes. Use this only for compatible changes. A host outage or a failed rollback still requires an operator.

The local classifier is the default even when a provider key exists. A separate opt-in is required before an external model can be called. Provider quotas bound requests, but cannot establish a price ceiling. The [test suite](../test/lifecycle.integration.cjs) uses an intercepted provider and asserts zero calls with a key alone. The public API's trace confirms local routing. The rehearsal uses disposable local infrastructure. The existing host still consumes AWS promotional credits while running. Never upgrade the Free Plan to extend this demo.

## 026 · How do we know the simulator is telling the truth?

**25 December 2026 · Implemented.** The simulator counts accepted receipts, current rider load and terminal SSE frames. Those observations alone cannot rule out a duplicate committed assignment that escaped the client. A [separate auditor](../test/audit-load.mjs) reads the 300 histories through the operator API, checking per-order payment, assignment and lifecycle event counts. A [second HTTP client](../test/evaluator.mjs) independently signs webhooks and decodes raw SSE frames. This avoids database access on the public host and provides a second measurement path. The audit still relies on the application's event log and the operator API's 300-order window. Run without unrelated traffic. The [integration tests](../test/lifecycle.integration.cjs) separately check database state under races.

**Trade-off.** Retaining these checks costs test time and leaves synthetic records behind. They cannot reproduce unknown private test cases. The [assessment](EVALUATION.md) separates paced load from a burst and states which evidence came from each.

## 027 · How should a stale tracking record fail?

**25 December 2026 · Implemented.** A signed 32-bit integer can represent just under 25 days of milliseconds. The [tracking query](../src/tracking/snapshot.ts) previously converted a very old remaining lifetime to that type before deciding the position was stale. A fixture aged 31 days made support return 503. Clamp the remaining lifetime to zero in SQL before conversion. A stale position has no useful future timer. Keeping the row preserves the tracking-gap evidence and allows normal GPS recovery. A wider column alone would preserve a meaningless negative duration. The regression checks both the stream and the support tool. Neither should expose the old point or an ETA.

The same review found a request to change delivery state could be mistaken for a tracking question. The tools were always read-only. The classifier now abstains on explicit action terms and normalizes common rider synonyms. This can also reject a valid mixed request. The client can ask a single supported question instead. Keep the provider vocabulary check separate from normalization.

## Decisions to take next

| Topic | Question to settle | Evidence needed |
| --- | --- | --- |
| Deployment | How well does A1 handle repeated busy periods? | Track CPU credit balance, oldest READY wait, p95 dispatch, disk and recovery |
| Public verification | What can be claimed on the submission? | Incognito docs, real HTTPS and SSE, remote simulator report and public Git history |

## What to capture for each decision

1. Date, requirement, constraints and the question being answered.
2. Viable options and what each gains or gives up.
3. Recommendation, owner's choice and the reason for choosing it.
4. Failure modes, detection, recovery and conditions for revisiting the choice.
5. Code and test references, observed results and a short walkthrough question.
