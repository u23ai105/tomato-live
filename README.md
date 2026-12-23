# Tomato Live

Tomato Live is a food delivery backend for the India AI Open. The design separates customer requests from rider dispatch so an order can wait for capacity without holding an HTTP connection.

## Run locally

Use Node.js 22.12+ and npm. From the project root run

```sh
npm ci
cp .env.example .env
npm test
npm start
```

The test command builds the TypeScript source first. Run `npm run build` after editing it. The HTTP port defaults to 3000. The health endpoint runs without a database.

Open [Swagger UI](http://localhost:3000/docs), download the [OpenAPI document](http://localhost:3000/docs-json) or call [GET /api/health](http://localhost:3000/api/health). Liveness only confirms the HTTP process responds.

## Database

Run `npm run test:db` with Docker running. This starts a disposable PostgreSQL 16/PostGIS 3.5 container bound to loopback, applies the migrations twice, runs SQL and HTTP integration tests and stops the container. The image uses linux/amd64, requiring emulation on Apple Silicon. It ignores your configured DATABASE_URL.

For persistent development, set DATABASE_URL in .env to a dedicated PostgreSQL database with PostGIS installed on the server. Run `npm run db:migrate` with permission to enable the extension, or have an administrator enable it first. Run `npm run db:generate` after editing src/db/schema.ts. Review generated SQL before applying it. Check geography type quoting and preserve the custom extension and trigger statements in the initial migration.

## Test logins and checkout

After migrating, set JWT_SECRET to a private random value of at least 32 bytes in .env. Generate one locally with `openssl rand -hex 32`. Set ENABLE_EVAL=true only for isolated test deployments. Restart the application. Keep real user data and funds off the evaluation service.

1. In [Swagger UI](http://localhost:3000/docs) call `POST /api/eval/actors` with the payload below. It returns one-hour bearer tokens for the three roles. Customers and restaurants receive id and token. Riders also receive capacity. Riders must send a location before becoming dispatch candidates.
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

READY persists a queue job. Until the dispatch worker is connected, manual API demos stop here. Rider transitions are tested using database fixtures for assignments. Paid cancellations and payments arriving after cancellation are flagged for refund review. The mock provider has no refund endpoint.

## Implementation status

- Working locally — HTTP bootstrap, validation configuration, common error filter, liveness and OpenAPI.
- Tested in isolation — worker polling, interruption during backoff and shutdown during a job. No queue adapter or standalone worker command yet.
- Tested against PostgreSQL/PostGIS — schema, monetary representation, spatial search, concurrent claims, rollback and expiry checks.
- Tested over HTTP — JWT login, evaluation actors, restaurant menus, order creation, idempotency, scoped reads, signed payments and status transitions.
- Planned — location ingestion, dispatch, SSE, support tools, batching, surge handling, throttling and simulator.

No live deployment yet. Keep private configuration in the ignored .env file.

## Engineering notes

Read the [architecture](ARCHITECTURE.md), [decision history](docs/DECISIONS.md) and [demo and test plan](docs/DEMO-AND-TESTS.md).

## AI usage log

21–23 December 2026 — Codex helped compare deployment costs and design options, document decisions, scaffold the NestJS service and worker loop, and run the initial tests. The project owner selected the design through a stepwise review.

23 December 2026 — Codex implemented the Drizzle schema, SQL migration, money conversion and PostgreSQL tests. A fresh migration test caught an incorrectly quoted PostGIS type in generated SQL. The migration was corrected and retested.

23 December 2026 — Codex added JWT authentication, evaluation provisioning, menu pricing and order creation, then ran concurrent HTTP and database tests.

23 December 2026 — Codex implemented the payment webhook, lifecycle transactions and local payment helper, and exercised concurrent transitions and rollback with PostgreSQL.
