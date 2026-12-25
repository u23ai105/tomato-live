# Tomato Live

Tomato Live is a food delivery backend for the India AI Open. The design separates customer requests from rider dispatch so an order can wait for capacity without holding an HTTP connection.

## Public evaluation API

[Swagger UI](https://15.252.207.79/docs) · [OpenAPI JSON](https://15.252.207.79/docs-json) · [Liveness](https://15.252.207.79/api/health) · [Dispatch readiness](https://15.252.207.79/api/health/ready) · [Operator sign-in](https://15.252.207.79/ops/)

The evaluation origin is `https://15.252.207.79`. Use [test actors](#test-logins-and-checkout) for customer, restaurant and rider tokens. Only synthetic orders and the organizer's mock payment provider belong here. The operator login is private. To try the interactive simulation controls, run the isolated dashboard below. See the [deployment guide](deploy/README.md) and [measurements](docs/DEMO-AND-TESTS.md).

The [25 December public assessment](docs/EVALUATION.md#public-results) delivered all 300 orders submitted over two minutes with 100 riders. All 300 streams closed on delivery. The last deliveries finished at 131.44 seconds. The [independent history audit](test/audit-load.mjs) found one assignment per order, with p95 of 198 ms to the first offer and 1.200 s to assignment from READY. The [HTTP evaluator](test/evaluator.mjs) separately checked the mandatory requirements and bonuses. See the [earlier CPU-constrained failure](docs/DEMO-AND-TESTS.md) and the [limits of these measurements](docs/EVALUATION.md#measurement-method).

## Rehearse the interview

Run `npm ci` once and `npm run rehearse` with Node 22.12+ and Docker. The [20-minute walkthrough](docs/WALKTHROUGH.md) maps eight local scenarios to their code, including a real 30-second expiry, a late lock acquisition, acceptance races, stale workers and surge routing. No deployment or model key is needed.

## Interactive dispatch demo

With Node.js 22.12+ and Docker running, run `npm ci` once, then `npm run dashboard`. Open [the local dashboard](http://127.0.0.1:3100/ops/) using the exact address shown. The first visit starts 20 orders and 14 riders in Surat. It uses a disposable PostGIS database, a loopback-only API, two worker processes and a temporary admin session. Stop it with Ctrl+C. Set DASHBOARD_PORT to change the port.

- Open an order for its live ETA, history, dispatch decision and remaining stops. The **Queue** tab shows waiting jobs, retries and pending offer deadlines. Select a rider to see active and reserved slots.
- Use **AI Support** to ask about a simulated order. Its tool trace identifies the router, tool and response time. The dashboard and evaluation host use the built-in intent classifier by default. To test the external router, check your provider billing plan first and explicitly run `npm run dashboard -- --groq` with GROQ_API_KEY in the ignored .env.
- Click **Running** to finish early, then **Run simulation** to try a shared route or a demand surge. [Follow the demo script](docs/DEMO-AND-TESTS.md) for what to check.
- Run `npm run test:ui` with Chrome installed for the isolated browser regression. This test blocks external tiles and disables Groq.

The regular API serves the same page at `/ops/` with [admin sign-in](#test-logins-and-checkout). Only the disposable launcher creates the local session endpoint. Admin JWTs last 15 minutes and stay in page memory. Reload the disposable demo or sign in again after expiry. Keep ENABLE_OPS_SIMULATION=false on the evaluator deployment. For an isolated demonstration instance only, enable both ENABLE_EVAL and ENABLE_OPS_SIMULATION, supply PAYMENT_WEBHOOK_SECRET and start a worker. Never expose the disposable launcher through a tunnel or proxy.

![Tomato Live dashboard with simulated dispatch in Surat](docs/dashboard.png)

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). All positions and orders in the screenshot are synthetic. See the [order list](docs/orders.png) and [shared route with assignment history](docs/order-demo.png) captured during the Chrome test. To refresh those two captures, run `DEMO_SCREENSHOTS="$PWD/docs" npm run test:ui` on the disposable fixture.

## One-command load demo

With Node.js 22.12+ and Docker running, use `npm ci` then `npm run simulate`. This starts a disposable PostgreSQL/PostGIS database, migrates it, launches the API and two worker processes, and exercises the HTTP endpoints with 200 orders, 100 moving riders and 200 customer streams. It checks assignments, capacity, route completion and queue cleanup before tearing down. No private keys or cloud account required.

| Command | Scenario |
| --- | --- |
| `npm run simulate -- --orders 300 --seconds 120` | Spread arrivals over two minutes, then drain outstanding deliveries |
| `npm run demo:dispatch` | Compare identical rider shortages with surge expansion off and on, and see the two resulting shared routes |
| `npm run test:burst` | Hold deliveries at capacity, verify 100 waiting orders, then release slots |
| `npm run test:db` | Database constraints, HTTP races, real 30-second expiry, tracking and rate limits |
| `npm run test:slow-rider` | Hold one rider poll for 8.5 seconds and verify the rest of the fleet keeps moving |
| `npm run test:release -- --load` | Build the Linux release and test HTTPS, recovery, restore and the two-minute workload locally |
| `npm run test:proxy` | Local HTTPS through Docker Desktop Nginx with a temporary certificate and reduced edge limit |

For a separate isolated deployment, set SIMULATOR_URL to its HTTPS origin and provide its PAYMENT_WEBHOOK_SECRET privately. Run `npm run simulate:api -- --orders 200 --riders 100 --streams 200`. The API-only driver uses the evaluation endpoints and leaves those test records in place. Use an empty test environment with ENABLE_EVAL=true and running workers. The database checks run only in the disposable harness. Movement uses synthetic coordinates, simplified pickup and delivery times and five-second GPS ticks.

## Run locally

Use Node.js 22.12+ and npm. From the project root run

```sh
npm ci
cp .env.example .env
npm test
npm start
```

The test command builds the TypeScript source first. Run `npm run build` after editing it. The HTTP port defaults to 3000. The health endpoint runs without a database.

Open [Swagger UI](http://localhost:3000/docs), download the [OpenAPI document](http://localhost:3000/docs-json) or call [GET /api/health](http://localhost:3000/api/health). Liveness only confirms the HTTP process responds. GET /api/health/ready additionally needs the database, at least one recent successful worker poll and no overdue unleased job beyond the 90-second threshold. It returns 503 with code NOT_READY when unavailable. A standalone API with no worker is expected to fail readiness.

## Database

Run `npm run test:db` with Docker running. This starts a disposable PostgreSQL 16/PostGIS 3.5 container bound to loopback, applies the migrations twice, runs SQL and HTTP integration tests and stops the container. The image uses linux/amd64, requiring emulation on Apple Silicon. It ignores your configured DATABASE_URL.

For persistent development, set DATABASE_URL in .env to a dedicated PostgreSQL database with PostGIS installed on the server. Run `npm run db:migrate` with permission to enable the extension, or have an administrator enable it first. Run `npm run db:generate` after editing src/db/schema.ts. Review generated SQL before applying it. Check geography type quoting and preserve the custom extension and trigger statements in the initial migration.

## Test logins and checkout

After migrating, set JWT_SECRET to a private random value of at least 32 bytes in .env. Generate one locally with `openssl rand -hex 32`. Set ENABLE_EVAL=true only for isolated test deployments. Restart the application. Keep real user data and funds off the evaluation service.

1. In [public Swagger UI](https://15.252.207.79/docs) or [local Swagger UI](http://localhost:3000/docs) call `POST /api/eval/actors` with the payload below. It returns one-hour bearer tokens for the three roles. Customers and restaurants receive id and token. Riders also receive capacity. Riders must send a location before becoming dispatch candidates.
2. Paste a customer token into Authorize. Call `GET /api/restaurants/{id}/menu` using an issued restaurant ID. Prices are in rupees.
3. Call `POST /api/orders` with a fresh Idempotency-Key and replace the IDs in the checkout example. Use the same key and payload to replay the original 201. A changed payload returns 409. Read current state with `GET /api/orders/{id}`.
4. To test an admin locally, supply ADMIN_LOGIN and ADMIN_PASSWORD (16–256 characters) to the one-time `npm run admin:create` command through a private process environment. Use `POST /api/auth/login` with login and password for a 15-minute admin token. No admin credentials are bundled.

### Actor request

```json
{"riders":2,"restaurants":1,"customers":2,"near":{"lat":21.17,"lng":72.83},"rider_capacity":2}
```

### Checkout request

```json
{
  "restaurant_id":"<restaurant UUID>",
  "dropoff":{"lat":21.18,"lng":72.84},
  "items":[{"menu_item_id":"<menu item UUID>","quantity":2}]
}
```

Only evaluation customers ordering from evaluation restaurants can replace the entire items field with a positive numeric total in INR, such as `"total":249.99`. The API rejects mixed pricing, unknown fields and duplicate menu IDs. Disabling evaluation invalidates evaluation tokens while it remains disabled.

## Payment and order walkthrough

Set PAYMENT_WEBHOOK_SECRET in .env to an independent local secret before starting the API. Use disposable orders only. After building, run `npm run pay:local -- <order-uuid> 249.99` with the actual total returned at checkout. The helper signs the outgoing JSON bytes and sends them to loopback. Pass the printed event ID as a third argument to reproduce a replay.

The mock provider sends `POST /api/payments/webhook` with JSON such as

```json
{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<order UUID>","amount":249.99}}
```

The X-Signature header is `t=<unix seconds>,v1=<hex digest>`. Compute HMAC-SHA256 over the timestamp, one dot and the exact request body bytes. Re-formatting JSON changes the signed bytes. A valid payment returns 200 and leaves the order PLACED. A bad signature or timestamp outside ±300 seconds returns 401. Amount mismatches return 400 and duplicate payments return 409.

Call `POST /api/orders/{id}/status` using the appropriate bearer token and a JSON body such as `{"status":"ACCEPTED"}`.

| Actor | Allowed change |
| --- | --- |
| Owning restaurant | Paid PLACED → ACCEPTED → READY |
| Assigned rider | READY → PICKED_UP → DELIVERED |
| Customer | PLACED → CANCELLED |
| Owning restaurant or admin | Cancel through READY with a nonblank reason, e.g. `{"status":"CANCELLED","reason":"Kitchen closed"}` |

READY persists a queue job. Paid cancellations and payments arriving after cancellation are flagged for refund review. The mock provider has no refund endpoint.

## Dispatch walkthrough

Run `npm run worker` in a second terminal after building and migrating. The API and worker must share DATABASE_URL. Set DISPATCH_RADIUS_METERS to the service ceiling (default 5000 metres). Both search radii respect this ceiling. Start more worker processes with the same command to exercise competing claims.

1. Using the rider token, send `POST /api/riders/{id}/location` with `{"lat":21.17,"lng":72.83}` every five seconds. Optional sampled_at accepts ISO timestamps with a timezone. Older samples, repeats and samples more than five seconds ahead return updated=false. The database uses server receipt time for presence and excludes riders silent for 60 seconds.
2. Create, pay, accept and mark an order READY at a restaurant near the rider. Poll `GET /api/riders/{id}/offers` with the rider token. The offers array contains offer_id and order_id.
3. Call `POST /api/riders/{id}/offers/{offerId}/accept` within 30 seconds. A successful retry returns the same receipt. For a timeout demo, keep two riders online and let the first offer expire. The next eligible rider receives a new offer. The previous offer returns 409.
4. With the assigned rider token, post PICKED_UP and then DELIVERED to the order status endpoint. The rider slot becomes free after delivery.

Run `npm run test:burst` with Docker for an isolated local 300-order stress test with 100 moving riders, signed payments, two workers and two waves of deliveries. The test inspects the database for invariant violations. It uses a separate temporary database and never needs deployment credentials.

## Batching and surge demo

Run `npm run demo:dispatch` with Docker. Four paid orders become READY together. The only two riders are about 3.8 and 4.2 km from pickup. The demo repeats the shortage with immediate expansion disabled and enabled. It prints the search decision, READY-to-offer timings and each rider’s stop sequence, then completes both shared routes. See [measured results](docs/DEMO-AND-TESTS.md).

- Dispatch normally checks 3 km. When waiting demand exceeds fresh free slots in that area, it immediately checks up to 5 km. Otherwise an unsuccessful search expands on retry after two seconds. Set SURGE_ENABLED=false to disable immediate expansion. The nearest eligible rider still wins. Prices and capacity never change.
- A second order must fit a shared route. BATCH_MAX_EXTRA_SECONDS defaults to 300 per customer relative to a solo trip. The worker checks provisional compatibility and acceptance recomputes the route. An incompatible second acceptance returns 409, releases its slot and requeues the order.
- A rider can read `GET /api/riders/{id}/route` for route_version and stops in travel order. Stops include order_id, kind, lat and lng. Refresh after assignment, cancellation and stop completion. The sequence guides travel. Status updates still validate each order independently.
- An admin can read `GET /api/admin/dispatch/{orderId}` for the latest recorded decision, attempts, demand, free slots, radius in metres, pickup distance and number of skipped candidates. The decision is available after the first completed search. The required offers and customer tracking responses do not expose the shared route.

## Live tracking

Use a customer token for the customer's own order. In a terminal with ORDER_ID and CUSTOMER_TOKEN set, run

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "http://localhost:3000/api/orders/$ORDER_ID/track"
```

The server sends a current JSON snapshot in an SSE data frame on connect and refreshes it on committed changes. The [streaming fetch client](scripts/track.mjs) demonstrates bearer authentication and automatic reconnect. On a lost connection, request a fresh snapshot. Historical pings are not replayed. A 401 requires a new token. The server closes at token expiry or terminal order status.

```json
{"order_id":"<uuid>","status":"PICKED_UP","timestamp":"2026-12-23T11:00:00.000Z","rider_id":"<uuid>","location":{"lat":21.17,"lng":72.83,"seen_at":"2026-12-23T11:00:00.000Z"},"stale":false,"stationary":false,"eta_seconds":500}
```

ETA is an approximate duration from the current position through the customer’s remaining stops. It uses PostGIS distance, ETA_DETOUR_FACTOR (default 1.25), a 5 m/s fallback and smoothed movement. Intermediate pickups add 120 seconds, other drop-offs add 60. It has no road or traffic feed. Missing or stale GPS removes position and ETA. Before assignment or after cancellation ETA is null. Delivery reports zero and removes rider details.

## Rate limits and proxy

Each API process limits traffic per IP to 500 requests/s with an initial burst of 1,000. [Nginx configuration](deploy/nginx.conf) supplies the matching edge policy and disables proxy buffering. It listens on HTTP port 8080. Configure TLS for deployment. Keep the API port private. The [deployed TLS proxy](deploy/runtime/https.conf) replaces any supplied forwarding chain with the actual client address. TRUSTED_PROXY=1 enables exactly one hop for this topology. Leave it unset for direct access, or use a trusted subnet for a different network. Forwarded headers are ignored by default.

Authenticated requests also use token buckets keyed by JWT identity and operation. GPS allows one update/s with five saved tokens. Offer polling allows five/s with ten saved tokens. Acceptance has an independent ten/s allowance. A customer may open five simultaneous streams. Public login and actor provisioning use IP buckets. Signed webhooks are checked before their specific quota. See [all limits](src/limits.ts). A 429 response includes the normal error object and Retry-After in seconds. Process-local counters reset on restart. The evaluation provisioning counters are also stored in PostgreSQL.

## AI support and delay classification

Run `npm run demo:support` with Docker for a local walkthrough. It creates a disposable order, asks for its location before payment, checks for delay at READY, and asks again after a real assignment and pickup. The same customer gets different answers as the order changes.

Use a customer bearer token for `POST /api/support/ask` and send

```json
{"order_id":"<order UUID>","question":"Why is it late?"}
```

Ask “Where is my order?” to run `get_order_tracking`. The response includes answer, status, location when fresh, eta_seconds, evidence timestamps and a trace with tool name, routing mode and latency. The delay tool `explain_order_delay` adds a structured delay report. An unclear request returns needs_clarification. Wrong-owner requests return 404 before any provider call. Order data failures return 503. Support allows five requests in a burst and replenishes one every five seconds per customer.

The offline classifier uses weighted nearest-neighbour matching. To enable [Groq tool calls](https://console.groq.com/docs/tool-use/local-tool-calling), explicitly set ENABLE_GROQ=true as well as GROQ_API_KEY privately and restart. A saved key alone cannot trigger a call. Leave external inference disabled for zero provider usage. Run `npm run demo:support -- --groq` to require live model routing on all three questions. Each clean demo database has its own quota counters. Provider limits apply across databases. Regular tests use simulated model responses or the local classifier. Only short questions built from known support words can leave the API. The model never receives the order, tokens or tool results. NestJS renders facts from the database.

An admin bearer token can query `GET /api/admin/delays`. The report covers active orders in pages of 100. Use the returned next_cursor as the next cursor query parameter. Each record includes stage, elapsed seconds, review threshold, expired offer count, and flags for stale tracking and a missed recorded estimate.

| Stage | Review after |
| --- | ---: |
| Waiting for restaurant after payment | 3 min |
| Restaurant preparation | 20 min |
| Ready without assigned rider | 1 min |
| Assigned without pickup | 10 min |
| Pickup to delivery | 30 min |

These are demo thresholds. Exceeding one flags the observed stage for investigation. It does not establish fault or prove a customer promise was missed. A missing payment has no threshold. The live ETA is a changing estimate. Only a stored promised_at value qualifies for the missed-estimate check, and current checkout does not set one. Stale GPS alone indicates a tracking gap.

## Implementation status

- Public evaluation — HTTP bootstrap, validation, common error format, liveness, worker and database readiness, and OpenAPI.
- Release checks — worker outage and recovery, database restart, dump restore, TLS streaming and JSON errors. The [compatible update](deploy/README.md#updating-an-existing-host) has fault-injection tests for automatic rollback.
- Tested locally — standalone dispatch worker, GPS ingestion, nearest-rider selection, acceptance, timeout, reassignment and delivery.
- Tested against PostgreSQL/PostGIS — schema, monetary representation, spatial search, concurrent claims, rollback and expiry checks.
- Tested over HTTP — JWT login, evaluation actors, restaurant menus, order creation, idempotency, scoped reads, signed payments and status transitions.
- Tested locally — SSE tracking, route-aware ETA, proxy and API limits, 200-order simulator.
- Tested locally — customer support tools, local intent model, admin delay report and simulated Groq failure cases.
- Earlier opt-in development test with live Groq, now disabled — [three tool calls](docs/DEMO-AND-TESTS.md) on one synthetic order using the local API.
- Tested locally — two-order route planning across restaurants, detour and deadline checks, surge-aware radius expansion and route following in the simulator.
- Tested in Chrome — the [operations dashboard](#interactive-dispatch-demo), simulation controls, queue, support traces, mobile layout and login.

The evaluation API runs in Mumbai on one AWS EC2 host with two worker processes. Public HTTPS and authenticated SSE were verified from outside AWS. Availability depends on the host, renewal automation and remaining Free Plan credits. Keep private configuration outside Git.

## Engineering notes

Read the [architecture](ARCHITECTURE.md), [decision history](docs/DECISIONS.md) and [demo and test plan](docs/DEMO-AND-TESTS.md).

## AI usage log

21–23 December 2026 — Codex helped compare deployment costs and design options, document decisions, scaffold the NestJS service and worker loop, and run the initial tests. The project owner selected the design through a stepwise review.

23 December 2026 — Codex implemented the Drizzle schema, SQL migration, money conversion and PostgreSQL tests. A fresh migration test caught an incorrectly quoted PostGIS type in generated SQL. The migration was corrected and retested.

23 December 2026 — Codex added JWT authentication, evaluation provisioning, menu pricing and order creation, then ran concurrent HTTP and database tests.

23 December 2026 — Codex implemented the payment webhook, lifecycle transactions and local payment helper, and exercised concurrent transitions and rollback with PostgreSQL.

23 December 2026 — Codex implemented rider pings, offer handling, lease recovery and the standalone worker. It ran timeout, concurrency and [300-order local burst tests](docs/DEMO-AND-TESTS.md).

23 December 2026 — Codex implemented the SSE gateway, ETA calculations, rate limits, Nginx example and simulator. It exercised local stream recovery, capacity, privacy and proxy behavior.

23 December 2026 — Codex implemented support routing, tool execution, operations reporting and the support demo. Tests caught and corrected negation handling and timestamp conversion.

23 December 2026 — Codex implemented shared-route enumeration, localized surge handling, rider and admin inspection endpoints and the dispatch walkthrough. The simulator now follows assigned stops and counts shared-route plans.

23 December 2026 — Codex built the admin dashboard, simulation driver, query indexes and browser checks. The demo drives synthetic orders and rider movement through the API.

23 December 2026 — Codex packaged the Linux release, fixed idle database connection recovery, deployed the Mumbai evaluation instance, and tested HTTPS, SSE, role separation, backups and live support routing. The [test log](docs/DEMO-AND-TESTS.md) includes the failed first public load attempt.

24 December 2026 — Codex separated simulator rider schedules, added a slow-rider regression, recorded the complete public retest and rebooted the host to verify recovery. The public deployment now runs support tools locally to avoid external inference charges.

24 December 2026 — Codex added dispatch readiness, fixed proxy trust, hardened error and cache behavior, made external inference opt-in, and tested a compatible single-host update. It wrote the local rehearsal and walkthrough, ran public smoke and timeout checks, and recorded the results. The operator must review the implementation and any personal attestation before submission.

25 December 2026 — Codex built a second HTTP client and history audit, checked the public workload, and reviewed concurrency, support and streaming. It reproduced a GPS age overflow with a month-old fixture and fixed it before rerunning the regression tests. It expanded OpenAPI responses, clarified the two checkout formats and improved classification of delay, proximity and unsupported action requests. External model calls stayed disabled throughout assessment.
