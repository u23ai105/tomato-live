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

The test command builds the TypeScript source first. Run `npm run build` after editing it. The only current setting is `PORT`, defaulting to 3000.

Open [Swagger UI](http://localhost:3000/docs), download the [OpenAPI document](http://localhost:3000/docs-json) or call [GET /api/health](http://localhost:3000/api/health). Liveness only confirms the HTTP process responds.

## Implementation status

- Working locally — HTTP bootstrap, validation configuration, common error filter, liveness and OpenAPI.
- Tested in isolation — worker polling, interruption during backoff and shutdown during a job. No queue adapter or standalone worker command yet.
- Planned — PostgreSQL/PostGIS, authentication, evaluation actors, payments, orders, location ingestion, dispatch, SSE, support tools, batching, surge handling, throttling and simulator.

No live deployment or test accounts yet. Keep private configuration in the ignored .env file.

## Engineering notes

Read the [architecture](ARCHITECTURE.md), [decision history](docs/DECISIONS.md) and [demo and test plan](docs/DEMO-AND-TESTS.md).

## AI usage log

21–23 December 2026 — Codex helped compare deployment costs and design options, document decisions, scaffold the NestJS service and worker loop, and run the initial tests. The project owner selected the design through a stepwise review.
