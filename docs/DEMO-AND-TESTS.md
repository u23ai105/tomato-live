# Tomato Live demo and verification plan

The results below distinguish public HTTPS tests from local component and release tests. For each run, record the commit, environment, seed, concurrent clients, worker count, duration, latency distribution and failed assertions. Keep tokens, signatures and secrets out of reports.

## 25 December 2026 IST · independent evaluation

See [the independent assessment](EVALUATION.md) for the public workload, all seven mandatory checks, bonus tests, recovery drills and known limitations. The following historical measurements are retained for comparison.

## Hardening verification · 24 December 2026 IST

### Public HTTPS after the compatible update

The existing Mumbai instance passed the plan and CPU mode checks. Activation preserved the installation, reported two recent worker polls and left the renewal, backup and service-check timers active. The pre-update archive catalog was checked on the workstation. Only HTTP and HTTPS remained open in the security group.

- `node test/public-check.mjs` verified the public pages, documented contract, both health endpoints and anonymous rejection on the operator API. The OpenAPI document contained 22 paths. A separate 105,000-byte request returned JSON 413 from Nginx.
- `node test/live.mjs` exercised role isolation, a duplicate order request, the payment gate, bad signature and replay, nearest rider, movement, ETA, both support tools and delivery. The stream received eight updates. Both tools reported local routing with external calls disabled.
- `node test/live.mjs --expiry` used another pickup area. The first rider ignored the offer while both riders kept pinging. The client observed the replacement after 31.31 seconds, including GPS requests and polling. That interval is an observation, not the server deadline. The late accept returned 409, five parallel acceptance requests returned the same receipt and the losing rider's pickup returned 404. The second rider delivered. The stream received 11 updates. The local database tests separately inspect the exact expiry and assignment counts.

### Local release and interview checks

| Command | Observed |
| --- | --- |
| `npm test` | 19 passed, including four activation cases with simulated host commands |
| `npm run test:db` | 51 passed across schema, orders and lifecycle, including zero external calls with a key alone |
| `npm run rehearse` | Eight selected lifecycle tests passed in 41.08 s of test time. Already counted above |
| `npm run test:proxy` and `npm run test:ui` | TLS SSE and JSON 429 passed. Chrome completed 20 city, two batch and eight surge deliveries |
| `npm run test:release -- --load` | Real local Compose stack, 100 riders, 300 orders submitted over 120 s, 300 deliveries and 300 terminal streams in 131.29 s. Peak two, 150 batches, p95 READY to offer 211 ms |

The release drill stopped both workers. Readiness fell to 503 while liveness stayed at 200. Eight orders queued, zero offers appeared during downtime and all eight delivered after restart. The drill restored a dump into a separate database, stopped and restarted PostgreSQL and verified recovery without API or worker restarts. The load run followed a full GPS expiry window. Across both stages there were 308 deliveries, one offer per order, no residual occupied slots and no unfinished jobs. An earlier local run printed a shell parse diagnostic after a mid-run edit. The measurements here come from a clean rerun of the complete script.

The full 300-order **public** benchmark below predates the readiness change. The new release was checked publicly with the two synthetic orders above, and its full workload was run locally to conserve hosting resources.

## Public deployment retest · 24 December 2026 IST

The second public test started at 18:29:39 UTC on December 23 and ended after midnight in India. Orders arrived over 120 seconds. The last deliveries took about 12 more seconds. The client used HTTPS from outside AWS, one SSE subscription per order, 100 riders with capacity two and independent polling schedules. The deployed application was unchanged from the failed run. The host had been idle for several minutes and could accrue CPU credits. These results do not isolate the effect of changing the simulator.

| Measurement | Public retest |
| --- | ---: |
| Orders delivered | 300 of 300 |
| READY to first offer, p95 | 208 ms |
| READY to accepted offer, p95 | 1,343 ms |
| Duplicate assignments / reoffers | 0 / 0 |
| Peak load per rider | 2 |
| Shared route plans observed | 149 |
| Terminal tracking streams | 300 of 300 |
| SSE messages / position changes | 3,782 / 587 |
| GPS updates per rider | 27 |
| API requests counted by the simulator, excluding tracking | 17,969 |
| Unfinished jobs / occupied slots at end | 0 / 0 |
| Total runtime including drain | 132.07 s |

The simulator checked each acceptance receipt and peak load. A [database report](../deploy/runtime/report.sql) independently counted offers and acceptances and measured timing from database timestamps. The comparable local release run completed in 131.59 seconds with a 216 ms first-offer p95. A separate `npm run test:slow-rider` held one offer poll for 8.5 seconds. All nine other riders continued to ping and all 20 orders finished. The normal 200-order local simulation passed with 200 terminal streams.

**Reboot and cost controls.** A Certbot renewal dry run succeeded. The deployment uses the built-in classifier with external inference disabled. The host rebooted with all 300 deliveries intact, two workers, TLS, the API and three timers. The smoke test then delivered one additional order and received seven SSE frames. The two local tools returned the correct status, taking 8 ms and 7 ms in this sample. Routine checks and backup recovery were exercised, but continuous uptime through the end of evaluation cannot be verified in advance.

## Public HTTPS checks · 23 December 2026

The AWS Mumbai deployment uses one t3.small in Standard CPU mode, a 20 GiB encrypted gp3 root disk, two workers, one NestJS API, PostgreSQL/PostGIS and Nginx. A fresh Chrome context loaded the HTTPS root and saw 21 operations at /docs. Operator sign-in and sign-out worked with simulation controls disabled. Anonymous access to the admin overview returned 401.

The [remote smoke test](../test/live.mjs) verified actor isolation, idempotent checkout, rejection of acceptance before payment, forged and replayed webhook rejection, assignment to the nearer of two riders, a GPS change, a live ETA and delivery. Seven tracking updates arrived. Groq selected get_order_tracking in 582 ms and explain_order_delay in 430 ms on the synthetic order. These are individual end-to-end support API observations.

**First load attempt, failed.** The test started immediately after a CPU-intensive host setup, with almost zero accrued CPU credits. The client waited for whole-fleet GPS, status and acceptance rounds in sequence. In a mid-run snapshot of 164 orders, p95 time to first offer was 1,822 ms and p95 time to acceptance was 17,797 ms. The driver stopped on HTTP 409 after an offer expired. PostgreSQL confirmed EXPIRED for that offer. The run created 278 orders and delivered 118 before interruption. No duplicate assignment or over-capacity rider was observed. The trial was backed up and archived separately on the host, preserving the evidence and isolating unfinished work. Timeouts and capacity checks remain unchanged.

## Linux release test · 23 December 2026

`npm run test:release -- --load` built the x86 Linux image on Docker Desktop. It exercised Nginx over verified local TLS, one read-only API container, two worker containers and a PostgreSQL/PostGIS volume. All eight READY orders queued with zero offers while both workers were stopped. Restarting the workers completed all eight deliveries and all eight SSE streams. The test restored a dump into a second database, restarted PostgreSQL and verified no application container restarts.

After the first fleet aged out, 300 orders arrived over 120 seconds. With 100 moving riders, all 300 delivered in 131.36 seconds including drain. The runner observed 3,772 SSE messages, 585 position changes, 300 terminal streams and a maximum load of two. Database checks found a single offer for each order, no unfinished jobs and no occupied rider slots. Time from READY to first offer was 238 ms at p95. The initial queue and restore exercise used separate orders, excluded from that percentile.

## Interactive walkthrough · 23 December 2026

Run `npm run dashboard` and open [the disposable dashboard](http://127.0.0.1:3100/ops/). The first visit creates the city scenario. If a run has ended, click **Run simulation** to repeat it.

1. **Show the live system.** Point to the delivery and idle markers. Pause the activity list briefly. The fleet keeps moving because only the list is paused. The charts accumulate samples as the page stays open.
2. **Trace one decision.** Open an assigned order from Live activity. Read its search radius, demand, slots, skipped candidates and measured pickup distance. Show READY before RIDER_ASSIGNED in its timeline. The customer ETA includes preceding stops. See the Queue tab for outstanding searches and pending offers. An empty queue is normal when riders accept quickly.
3. **Ask about the same order.** Click **Ask AI support**. Ask where the order is and why it is late. Show the tool name, observed status, routing mode and delay evidence. Ask again after pickup. Answers are timestamped snapshots. An external model can select a tool but cannot declare delivery.
4. **Demonstrate capacity.** Finish the city run. Choose **Shared route**, then open the rider and an assigned order. Look for two pickups and two deliveries. Explain the database constraint and the locked rider counter. A pending offer reserves capacity before acceptance.
5. **Demonstrate demand.** Finish the batch and choose **Demand surge**. Inspect an offered order with zero free slots nearby and a 5,000 m search radius. Use `npm run demo:dispatch` for the controlled comparison with expansion disabled.

**Evidence from local runs.** The 62 unit and PostgreSQL tests passed. A normal city run delivered 20 orders. The Chrome regression used the early-finish control and completed 20 city, two batched and eight surge orders. It checked rider movement, a shared rider, expanded radius, both support tools offline, regular admin login, rejected cross-origin session creation and mobile width. A separate live browser request selected get_order_tracking through Groq in 555 ms end to end on the support endpoint. That is one observation.

With the reporting indexes installed, a separate `npm run test:burst` completed all 300 orders with 100 riders and two workers in 6.326 seconds locally. The first 200 filled two slots per rider and 100 waited. First-wave p95 was 1,372 ms. Including capacity wait, p95 was 4,069 ms. Every order had one offer and no active reservations or unfinished jobs remained. This run used accelerated delivery, without dashboard traffic. It does not measure public deployment latency.

## Shared dispatch and surge walkthrough · 23 December 2026

Use `npm run demo:dispatch` to repeat the same local shortage with immediate expansion disabled and enabled. The script drives the queue directly to isolate the search policy. It creates orders and performs acceptance, pickup and delivery over HTTP. Four READY orders have no riders within 3 km. The nearest rider is 3,801 metres away. Both riders have two free slots. No customer destinations are printed.

| Local run | First search | First offer p95 | Outcome |
| --- | --- | ---: | --- |
| Immediate expansion off | 3 km, retry after two seconds | 2,285 ms | Four offers and two shared routes |
| Immediate expansion on | 5 km immediately | 59 ms | Four offers and two shared routes |

This is one small controlled run. The full 61-test regression suite passed, with a repeat measurement of 2,175 ms versus 48 ms. The baseline includes the scheduled retry and test harness wait. Each shared route has two pickups followed by two drop-offs. At identical pickup coordinates, stable order IDs can change the pickup tie-break across runs. An additional test uses distinct restaurants. The local service cap test verifies that a 3 km ceiling prevents a 3.8 km assignment even during surge.

The simulator now follows the rider route endpoint, checks each pickup before delivery and requires the last two open stops on a shared route to be deliveries. Counts refer to shared plans produced on acceptance, which can include replanning a route with an order already aboard.

| Command | Delivered | Shared plans | Completed SSE streams | Total elapsed |
| --- | ---: | ---: | ---: | ---: |
| `npm run simulate` | 200 | 100 | 200 | 10.72 s |
| `npm run simulate -- --orders 300 --seconds 120` | 300 | 149 | 300 | 130.18 s |

Both used 100 riders, two worker processes and disposable PostGIS. Peak active load was two. No duplicate assignments, remaining slots, unfinished jobs or open route stops were observed. The sustained run included 27 GPS rounds, 3,810 SSE messages and 587 position changes across customer streams. Deliveries drained after the 120-second arrival period. In the separate capacity test with no SSE, first-wave READY-to-offer p95 was 1,332 ms and overall p95 was 3,673 ms including 100 orders waiting for capacity.

## AI support walkthrough · 23 December 2026

Run `npm run demo:support` for the disposable local demo. The same order moves through three observations.

| Question | Database state | Evidence to check |
| --- | --- | --- |
| Where is my order? | PLACED | No payment or rider yet, null ETA |
| Why is it late? | READY | The order has just become ready. No delay has been confirmed. |
| Where is my order? | PICKED_UP | The assigned rider's position is present. The sample route yielded a 277-second ETA. |

The walkthrough's trace identifies the selected tool and routing mode. The live variant `npm run demo:support -- --groq` requires GROQ_API_KEY and checks that all three decisions used the provider. Each uses synthetic data. Only the sanitized question and tool definitions go to the external model.

**Live Groq result, 23 December 2026.** Ran `npm run demo:support -- --groq` on commit `a1b2838` with the local NestJS API and disposable PostGIS database. All three responses reported `mode=groq` without fallback. The tracking tool ran at PLACED (671 ms) and PICKED_UP (505 ms). The delay tool ran at READY (541 ms) and reported NO_CONFIRMED_DELAY. The last tracking call returned a 277-second ETA. These timings include routing and database reads for individual requests. They do not measure public deployment latency.

The suite after support integration passed 51 tests across four groups (10 unit and HTTP bootstrap, 7 schema, 5 checkout, 29 lifecycle). The classifier regression test includes 24 questions, including reference phrases. This is a regression set, not a held-out accuracy estimate. Provider tests intercept requests at the HTTP client and simulate tool selection, malicious prose, timeouts and quota responses. Twelve concurrent requests contending for the last three daily calls produced three provider selections and nine local results. All returned the correct order. A timed-out call consumed budget and did not interfere with order transactions. A separate simulator regression completed 200 deliveries and all 200 customer streams in 10.52 seconds.

## Live tracking and rate-limit tests · 23 December 2026

These local runs used Node 23.10.0, two worker processes, one NestJS API and a disposable PostgreSQL 16/PostGIS 3.5 container. The CLI sends actor, location, creation, webhook, status, poll and acceptance requests through HTTP. Each order has its own authenticated SSE subscription. GPS updates use deterministic synthetic movement. Order IDs and credentials are random. No throttling exceptions were enabled.

| Scenario | Delivered | Completed streams | GPS rounds | SSE messages | Position changes | Elapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `npm run simulate` | 200 | 200 | 3 | 2,400 | 400 | 10.61 s |
| `npm run simulate -- --orders 300` | 300 | 300 | 5 | 3,699 | 600 | 20.34 s |
| `npm run simulate -- --orders 300 --seconds 120` | 300 | 300 | 27 | 3,921 | 714 | 130.23 s |

The sustained run scheduled arrivals over 120 seconds and allowed outstanding deliveries to finish. It sent 17,901 ordinary HTTP requests in addition to SSE. Position changes count observations across streams, including two customers observing one rider. No duplicate offers, rider capacity violation, outstanding rider slot, open route stop or unfinished job remained. The local simulator tests the state machine with synthetic movement. Travel and service timing are accelerated, so elapsed time cannot validate road ETA accuracy.

The separate `npm run test:burst` regression with API limits enabled recorded 1,227 ms first-wave p95 and 3,279 ms overall p95 including capacity wait. 200 slots filled, 100 orders waited and all 300 completed in 5.652 seconds. This test deliberately excludes SSE to isolate dispatch behavior.

The local TLS test ran a temporary Nginx container with a disposable certificate and a lowered IP ceiling. A live SSE snapshot arrived before the client timeout. A burst using varying forwarded IP headers produced JSON 429 and Retry-After. Reproduce with `npm run test:proxy` on Docker Desktop. See the public checks above for the deployed proxy.

## Earlier local dispatch results · 23 December 2026

Reproduce with `npm test`, `npm run test:db` and `npm run test:burst`. The 32 automated tests include a standalone worker with the real 30-second timeout, a lock wait crossing expiry, a superseded lease, competing workers, failed expiry-job insertion and repeated accepts. The standalone test checks that the second rider receives the offer only after the first expires and can complete delivery.

The separate burst used Node 23.10.0, a loopback NestJS API, PostgreSQL 16/PostGIS 3.5 in Docker, two child worker processes and 12 concurrent HTTP workflows. One restaurant, 100 moving riders, capacity two, 300 signed payments and 300 orders. Coordinates follow a fixed pattern and IDs are random. Timing starts after actor creation and the first GPS update. The run included two GPS rounds. Deliveries were held until 200 offers were accepted, then resumed in two waves.

| Measurement | Local repeat run |
| --- | ---: |
| Delivered | 300 of 300 |
| First wave READY to offer, p95 | 975 ms |
| All orders READY to offer, p95 including capacity wait | 2,998 ms |
| Peak active per rider | 2 |
| Waiting when first wave filled capacity | 100 |
| Orders with multiple offers | 0 |
| Outstanding rider slots and unfinished jobs at end | 0 |
| Elapsed | 5.332 s |

An earlier run finished in 5.185 s with overall p95 of 3,069 ms. Both passed. This short clustered burst does not establish sustained throughput on AWS. It excludes public HTTPS, tracking streams and AI calls. Run the two-minute scenario separately.

## Workload and scoring

| Scenario | Load | What it proves |
| --- | --- | --- |
| City average | 50,000 orders per day ≈ 0.58 orders/s | A baseline only. Lunch peaks and the active rider count are unspecified. |
| Required simulator | 200 orders, 100 moving riders | At capacity two, all orders can fit simultaneously if all riders are eligible. |
| Evaluation burst | 300 orders in 120 seconds = 2.5 orders/s on average | Test both evenly spaced and clustered READY events. Check correctness during the burst and after it drains. |
| Rider pings | 100 riders every five seconds = 20 updates/s on average | Also send 100 synchronized pings. For N riders the mean is N/5 writes/s. |

With 100 riders at capacity two and no completions, at most 200 orders can be assigned at once. If all 300 are READY and eligible, at least 100 must wait. Run once with deliveries paused to prove the limit, then release slots and verify waiting orders progress. Run again with continuous deliveries to measure throughput. Report READY-to-first-offer separately from human acceptance time. Separate orders with available riders from those blocked by capacity or distance.

## Can the selected A1 host pass the evaluation?

**Evaluation criteria.** [Decision 002](DECISIONS.md) selects A1. The live tests above cover a limited workload. Use the following checks when assessing sustained operation and any future scaling change.

1. Generate load from another machine. Run the 200-order simulator and the 300-order burst with two competing worker processes, five-second pings, open tracking streams and signed payments. Record p50, p95 and maximum READY-to-offer latency for eligible orders, stream lag, failures, oldest queued job age and successful assignments. Aim for p95 within two seconds as an internal target. The brief gives no exact percentile.
2. Check memory, disk growth, database connections and CPU credit balance during repeated bursts and a longer run. A short burst can hide throttling. Avoid storing an unbounded ping history. Repeat with a slow support provider to confirm dispatch and tracking remain responsive.
3. If memory or CPU pressure persists after tuning, compare a second VM for storage with the same load. Recheck remaining credit, network cost and recovery procedures before changing the deployment. Splitting processes across machines still leaves one database to recover.
4. Keep AI inference off the 2 GiB host in the proposed design. Verify a tool-capable provider's quota and pricing before relying on it. Test tool authorization, missing facts, quota exhaustion and provider timeouts. A fallback must never fabricate an answer. Demonstrate successful tool calls separately.
5. Verify the public URL from outside AWS, including after idle time and a reboot. Check that the worker resumes and that the database survives. Recheck the credit forecast through 31 January. Record failures and retest before claiming a pass.

## Bonus checks

- **Batching.** Give one rider two compatible orders. Record the shared stop sequence, compare it to two independent assignments, and show both customers only their own tracking data. Reject a third active order at capacity two.
- **Surge.** Compare the same demand spike with the feature enabled and disabled. Measure waiting time and verify that the nearest eligible rider rule, radius and capacity still hold.
- **Rate limiting.** Exercise abusive requests and ordinary five-second pings concurrently. Verify throttling and recovery without blocking the evaluator's shared IP or legitimate signed webhooks.

## Contract checks

| Area | Public entry point | Pass condition |
| --- | --- | --- |
| Setup | POST /api/eval/actors | With the deployment flag enabled, accept riders, restaurants, customers, near and rider_capacity. Verify IDs, role tokens and rider capacities. Disable the hook outside evaluation. |
| Auth and validation | All protected routes | Test missing, invalid and expired JWTs, wrong role, wrong owner and malformed input. Check a single documented error format. Include admin access and denial cases. |
| Creation | POST /api/orders | Race concurrent requests using one customer and Idempotency-Key. Check one durable order, stable id, status and total. Test changed payload and a different customer reusing the key. |
| Payment | POST /api/payments/webhook | Sign the timestamp, dot and exact raw bytes. Reject bad signatures, byte changes, stale timestamps and invalid amounts. Concurrent replay must never repeat the payment effect. Test distinct event IDs for one payment. |
| Lifecycle | POST /api/orders/:id/status and GET /api/orders/:id | Verify PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Block unpaid acceptance, skipped states and unauthorized updates. Race cancellation with acceptance. |
| Location | POST /api/riders/:id/location | Use known distances. Check nearest eligible choice, radius, stale or full riders, invalid coordinates and freshness immediately before and at 60 seconds of silence. |
| Offers | GET /api/riders/:id/offers | Verify offers contain offer_id and order_id. Only the intended rider can see them. After 30 seconds without acceptance, check the next eligible rider receives an offer. |
| Acceptance | POST /api/riders/:id/offers/:offerId/accept | Reject a late accept even if the timeout worker has stalled. Race acceptance with expiry and reassignment. Verify one winner and correct slot accounting. |
| Realtime | GET /api/orders/:id/track if SSE is chosen, otherwise documented WebSocket | Only the owning customer can track. Move the rider toward pickup and delivery, verify locations, state changes and ETA updates. Disconnect, reconnect and compare with the current order. |
| Support | POST /api/support/ask | Ask both required questions. Check the actual tool results against order records. Verify unknown causes stay unknown, ops classification has evidence, and a prompt cannot expose another customer's data. |
| Public deployment | /docs and full API flow | Open from a clean session, provision actors and complete an order using the public URL. Check streaming through the public proxy and repeat after a restart. |

## Race tests that can catch false passes

- **One order, multiple workers.** Deliver duplicate READY jobs concurrently. Inspect live offers, durable assignments and rider slots. A losing attempt must leave no extra slot consumed.
- **One rider, multiple orders.** Start with one remaining slot. Synchronize competing transactions on different orders. Exactly one may consume the slot. Locking each order alone cannot enforce this.
- **Expiry boundary.** Delay the timeout consumer. Try an accept just before expiry, at expiry and after expiry on separate fixtures. Repeat with the consumer racing the request. Compare outcomes against the chosen authoritative clock.
- **Crash recovery.** Stop a worker before its first write and after committing an offer but before acknowledging work. Restart and inspect retries, missing offers and duplicate side effects.
- **Release exactly once.** Repeat a terminal transition and verify the rider regains only the capacity actually used. Check waiting orders progress after a slot is released.
- **Avoid a vacuous pass.** Assert successful assignments and completions as well as zero violations. Check committed history for transient violations that a final snapshot could hide. Use independent clients and real backing services.

## 20-minute walkthrough

Follow the [rehearsal guide](WALKTHROUGH.md) with `npm run rehearse`. The separate `npm run test:release` command demonstrates the worker and database outages in an isolated Compose project.

| Time | Show | Explain |
| --- | --- | --- |
| 0–3 min | Public docs, actor setup, duplicate order requests | Identity, access control and retry semantics |
| 3–6 min | Unpaid acceptance failure, forged webhook, valid payment and replay | Raw bytes, authenticity, amount checks and idempotency |
| 6–11 min | READY while worker is paused, restart, nearest offer, timeout and late acceptance | Durability, retries and the exact point an offer becomes invalid |
| 11–15 min | Last-slot race and burst report | How two distinct invariants hold, what queues up and how recovery works |
| 15–18 min | Live movement, ETA, pickup, delivery and support answers | Data freshness, privacy and the evidence used for each answer |
| 18–20 min | Logs, failure recovery and a measured limitation | What failed in testing, what changed and what would justify a redesign |

## Submission checks

The [Round 2 participant dashboard](https://indiaaiopen.acciojob.com/aiopen/) and its deadline FAQ both showed **Sunday 27 December 2026, 11:59 PM IST** when checked on 24 December. Both Round 2 emails agree. The [public rules](https://acciojob.com/aiopen/rules) still show 26 December at 11:59 PM. Aim to finish verification by the earlier date. The dashboard warns that links lock on submission. The invitation email says to expect a walkthrough link within 24 hours of submission and a 48-hour window to complete it. Submission alone does not qualify for ranking.

- Create the public repository after the unlock. Keep genuine commits from work on each of the five days. Never backdate work.
- Check tracked files and history for secrets. Configure the specified evaluation webhook secret only in the deployment environment. Use placeholders in .env.example and disposable test actors in documentation.
- README.md needs setup, test access, feature status, AI usage log and public API instructions. ARCHITECTURE.md needs the implemented diagram, data model, trade-offs and failure handling.
- Verify public access without a developer session. Confirm hosting, data retention and service availability through 31 January 2027.
- Write the three-line summary within 600 characters from measured results. Rehearse the walkthrough and verify any personal attestation before submitting.
