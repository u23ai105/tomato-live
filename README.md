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

Run `npm run test:db` with Docker running. This starts a disposable PostgreSQL 16/PostGIS 3.5 container bound to loopback, applies the migrations twice, runs SQL integration tests and stops the container. The image uses linux/amd64, requiring emulation on Apple Silicon. It ignores your configured DATABASE_URL.

For persistent development, set DATABASE_URL in .env to a dedicated PostgreSQL database with PostGIS installed on the server. Run `npm run db:migrate` with permission to enable the extension, or have an administrator enable it first. Run `npm run db:generate` after editing src/db/schema.ts. Review generated SQL before applying it. Check geography type quoting and preserve the custom extension and trigger statements in the initial migration.

## Implementation status

- Working locally — HTTP bootstrap, validation configuration, common error filter, liveness and OpenAPI.
- Tested in isolation — worker polling, interruption during backoff and shutdown during a job. No queue adapter or standalone worker command yet.
- Tested against PostgreSQL/PostGIS — schema, monetary representation, spatial search, concurrent claims, rollback and expiry checks.
- Planned — authentication, evaluation actors, payments, orders, location ingestion, dispatch, SSE, support tools, batching, surge handling, throttling and simulator.

No live deployment or test accounts yet. Keep private configuration in the ignored .env file.

## Engineering notes

Read the [architecture](ARCHITECTURE.md), [decision history](docs/DECISIONS.md) and [demo and test plan](docs/DEMO-AND-TESTS.md).

## AI usage log

21–23 December 2026 — Codex helped compare deployment costs and design options, document decisions, scaffold the NestJS service and worker loop, and run the initial tests. The project owner selected the design through a stepwise review.

23 December 2026 — Codex implemented the Drizzle schema, SQL migration, money conversion and PostgreSQL tests. A fresh migration test caught an incorrectly quoted PostGIS type in generated SQL. The migration was corrected and retested.
