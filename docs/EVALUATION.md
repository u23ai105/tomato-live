# Independent rehearsal of the backend evaluation

**25 December 2026 · Software Engineer (Backend), Build.** These are self-assessment results. The organizer's hidden tests, award decisions and interview score are unknown. The [signed-in brief](https://indiaaiopen.acciojob.com/aiopen/) weights the project and walkthrough equally. The project can earn 100 core points plus up to 30 bonus, capped at 100.

## Scoring rationale

| Area | Estimate | Evidence and deduction |
| --- | ---: | --- |
| M1 · API, roles, validation and docs | 9/10 | Four roles, anonymous denial, owner checks, malformed JSON and invalid coordinates tested. The required API has response schemas and examples. Some supplementary operator responses still lack complete wire schemas. |
| M2 · Lifecycle and retries | 15/15 | Ten simultaneous creates returned the same order. Changing the payload conflicted. Two customers could reuse a key. Cancellation survived late payment and illegal transitions failed. Local rollback and race tests cover the transaction boundary. |
| M3 · Rider locations | 10/10 | The nearest silent rider disappeared after 60 seconds. An old sample could not restore eligibility. Fresh riders were ranked by distance. The location table has one GiST-indexed row per rider. |
| M4 · Concurrent dispatch | 19/20 | All 300 histories had one assignment. A late response failed, concurrent retries returned the same receipt and the third order waited at capacity. The earlier CPU-constrained run failed. The two-minute profile uses one restaurant with nearby destinations and does not establish sustained performance across the city. |
| M5 · Streaming and ETA | 13/15 | The independent client decoded raw SSE frames and matched them to GPS, pickup and delivery. All 300 workload subscriptions finished. Straight-line distances, a fixed detour factor and service-time estimates need calibration against actual road trips. |
| M6 · Payments | 10/10 | Changed bytes, stale timestamps, amount mismatch and replay failed. Six parallel deliveries of one event had one success. Acceptance required a paid order. This is a mock payment integration. |
| M7 · Grounded AI support | 9/10 | Both named tools ran on the deployed local classifier. Tracking matched SSE and the delay classifier matched the admin report. The English intent vocabulary has limited coverage outside the two supported questions. |
| Engineering | 9/10 | Database races, outage and restore drills, HTTPS and automatic rollback tests. The evaluation host remains a single point of failure. |
| **Core** | **94/100** | Each deduction is a conservative judgment under the supplied weights. |

All three extras were observed live. Six additional points would reach the cap. The scoring FAQ gives no per-feature split, so this assessment does not assume a specific bonus award. At 94 core and an illustrative walkthrough of 80, the combined score would be 87 before any bonus or 90 at the project cap.

## Independent checks

[The evaluator](../test/evaluator.mjs) uses native fetch, a separate HMAC signer and its own SSE parser. It imports no backend, database, simulator or existing tracking client. Customer, restaurant and rider operations use disposable actors. The operator role reads queue, decision, event and delay evidence. It never changes timestamps, stops a production process or calls an external AI model.

- **Assignment and expiry.** A closer rider went silent, so an eligible rider got the offer. After a real deadline the old acceptance returned 409. Five concurrent replacement accepts returned identical receipts. The old rider could not collect the order. History contained one expiry and one assignment.
- **Batching.** The driver collected two orders on a four-stop route. A third order remained queued after at least one completed search. The test cancelled that order, followed the two pickups and two drop-offs and verified an empty final route.
- **Surge.** A driver outside 5 km received no offer. After moving to 3,764 metres, the driver qualified under the expanded radius. The second order's admin decision explicitly recorded SURGE.
- **Rate limits.** A bounded burst of 18 offer reads produced successes and 429 responses carrying the standard error body and a positive Retry-After. Subsequent GPS and acceptance requests worked.
- **Support.** An intentionally unmatched order waited over a minute. Customer and operator agreed on WAITING_FOR_RIDER. A different customer's access was denied. Movement and pickup changed the ETA, and delivery cleared location and returned zero.
- **G1 and G2.** [Database race tests](../test/lifecycle.integration.cjs) use real PostgreSQL locks and independent connections. [The simulator](../scripts/simulate.mjs) defaults to 200 orders and 100 moving riders.

## Measurement method

Public traffic ran against the [Mumbai HTTPS service](https://15.252.207.79/docs) with two workers, one API and a dedicated PostgreSQL/PostGIS container. Each workload used 100 riders of capacity two, 300 customers, a single pickup, 300 staggered arrivals across 120 seconds and one tracking stream per order. That is 300 total subscriptions. The client closed each stream at delivery. Riders polled independently and targeted one GPS update every five seconds. Delivery took additional time after the last arrival.

[The separate audit](../test/audit-load.mjs) reads the latest 300 operator histories immediately after an isolated run. It checks the start time, restaurant, unique IDs, transition order, payments and assignments. Timings below use differences between recorded events rounded to milliseconds and nearest-rank percentiles. The dashboard uses order and offer timestamps with interpolated percentiles over the preceding hour. These measurements can differ by a few milliseconds. Slot safety is checked during the simulation and by the database constraint. The history audit alone cannot establish transient capacity usage.

## Public results

Each column represents a separate run. The first began at 14:31:13 UTC. The second began at 14:43:49 UTC after deploying the changes in [64d931c](https://github.com/u23ai105/tomato-live/commit/64d931c). The after column is the submission candidate. The small timing differences do not establish a performance gain.

| Measurement | Before | After |
| --- | ---: | ---: |
| Delivered / tracking streams completed | 300 / 300 | 300 / 300 |
| Time between first and last creation | 119.597 s | 119.594 s |
| Time through final delivery and tracking | 131.36 s | 131.44 s |
| Unique histories checked | 300 | 300 |
| Duplicate assignments / extra offers | 0 / 0 | 0 / 0 |
| Peak active orders per rider | 2 | 2 |
| Shared routes observed | 150 | 150 |
| Pings per rider | 26–27 | 26–27 |
| Tracking messages / observed movements | 3,779 / 582 | 3,731 / 583 |
| READY to OFFERED, p50 / p95 / p99 / max | 101 / 203 / 227 / 263 ms | 95 / 198 / 217 / 243 ms |
| READY to RIDER_ASSIGNED, p50 / p95 / p99 / max | 752 / 1,310 / 1,657 / 1,871 ms | 726 / 1,200 / 1,432 / 1,641 ms |

The second run included 30 operator snapshots, approximately four seconds apart. All 3,000 rider observations had nonnegative counters and active plus reserved within capacity. All 30 accompanying readiness requests returned 200. The final snapshot had zero active orders, pending offers and queued dispatch jobs. These samples complement the continuous database check constraint.

Separate public expiry tests recorded 30.055 and 30.149 seconds between OFFERED and OFFER_EXPIRED. These are cleanup event intervals. Eligibility ends at the stored 30-second deadline regardless of cleanup. Both raw streams showed ETA steps of 563, 397, 277 and 0 seconds after reassignment, restaurant arrival, pickup and delivery. Both old accepts returned 409. The tests ran without an external inference key on the host.

## What failed and what changed

- An order with an attached GPS record 31 days old made support return 503 in a disposable database. Negative milliseconds exceeded the signed integer range. The [query](../src/tracking/snapshot.ts) now clamps remaining freshness to zero before casting. The [regression fixture](../test/lifecycle.integration.cjs) checks support and SSE together. All 52 database checks passed.
- The first spec listed bare success codes for test actors, payments, GPS and the tracking stream. [OpenAPI metadata](../src/openapi.ts) now describes the response shapes, event stream example, alternative checkout bodies, retry headers and common errors. The public check fails if a required success format is missing.
- Short questions about rider proximity and delays sometimes required clarification. A delivery command could be misclassified as a read. [Intent tests](../test/support.test.cjs) now cover synonyms, unsupported actions and delays. The deployed evaluator confirmed “Mark this order delivered” did not change a picked-up order and produced clarification. Both required questions still executed the appropriate tool locally.

The final local checks passed 21 unit and deployment-script tests and 52 database tests. The Chrome test completed 20 city deliveries, two batch deliveries and eight surge deliveries. The release drill verified worker and database outages, recovery, SSE through TLS and restore into a separate database. The default simulator delivered 200/200 orders with 100 moving riders and 200 terminal streams. The local burst intentionally withheld acceptance until all 200 available slots were reserved. Another 100 orders queued. All 300 delivered in 19.47 seconds. The first wave's p95 to offer was 8.809 seconds. Across both waves, including capacity wait, p95 was 12.822 seconds. This shared local machine was also running browser tests. This burst and the paced public traffic answer different questions.

## Interview review

| Likely question | Point to show | Limitation to own |
| --- | --- | --- |
| Why can two workers claim different jobs safely? | [Queue](../src/dispatch/queue.ts) uses SKIP LOCKED for jobs, lease tokens for takeover and order and rider row locks during reservation. [Constraints](../migrations/0000_dispatch.sql) prevent simultaneous live claims and invalid counters. | A job can be attempted more than once. The lease alone cannot enforce rider capacity. |
| Why does an on-time request sometimes lose? | [Acceptance](../src/dispatch/riders.ts) checks the database wall clock after locking. The lock-wait fixture starts before expiry and still returns 409. | A worker outage can delay reservation cleanup. |
| Why not store every rider ping? | [GPS upsert](../src/dispatch/riders.ts) and [tracking trigger](../migrations/0002_tracking.sql) update one point and notify active orders. | 100 riders imply 20 scheduled writes/s. 10,000 would imply 2,000/s, an extrapolation that needs measurement. |
| Can the ETA be trusted? | [Snapshot](../src/tracking/snapshot.ts) follows the remaining stops only through the customer's destination. Stale data hides coordinates and ETA. | A real road network, parking time and traffic can change arrival time. |
| Where did AI help and where was it checked? | Compare the [intent model](../src/support/intent.ts), [read-only tools](../src/support/tools.ts) and the [support tests](../test/support.test.cjs). Review the [AI usage log](../README.md#ai-usage-log). | Generated code needs review. A classifier may misunderstand intent. The database supplies all status facts. |

## Reproduction

Use `node test/public-check.mjs` for a read-only public check. For a private rehearsal run `npm test`, `npm run test:db`, `npm run test:ui`, `npm run simulate`, `npm run test:burst` and `npm run test:release` locally with Docker. These use separate temporary databases.

Only the deployment owner should run the following against this isolated host. Check the configured destination, plan, operator credentials and absence of other traffic first. Never publish an environment file or paste a token into a command line. The tests create durable synthetic records. Use one run at a time.

```sh
state="$HOME/.config/tomato-live"
node --env-file="$state/runtime.env" --env-file="$state/admin.env" test/evaluator.mjs
# Allow at least 60 seconds of silence so earlier riders become ineligible.
sleep 65
since=$(date -u +%FT%TZ)
SIMULATOR_URL=https://15.252.207.79 node --env-file="$state/runtime.env" scripts/run-simulator.mjs --orders 300 --seconds 120 --riders 100 --streams 300
node --env-file="$state/admin.env" test/audit-load.mjs "$since"
```
