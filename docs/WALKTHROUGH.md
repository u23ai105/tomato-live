# Tomato Live · 20-minute engineering walkthrough

## How scoring works

Checked on 24 December 2026 against the [Round 2 dashboard and FAQ](https://indiaaiopen.acciojob.com/aiopen/) for the backend Build track. The project has 100 core points and up to 30 bonus points, capped at 100. Each requirement is assessed individually. Mandatory features must work through the public deployment. The brief specifies automated API tests. The [rules](https://acciojob.com/aiopen/rules) also describe reviewing commit history. The organizer has not specified how much of the repository review is automated.

Project and AI walkthrough each contribute half the final score. For example, 90 core plus 20 bonus yields a project score of 100. An 80 on the walkthrough then gives 90 overall. This example is illustrative. The walkthrough starts from the three-line summary and covers the submitted code. Be ready to explain AI assistance, a mistake you caught and how you verified the correction. Check the [submission timing and locked links](DEMO-AND-TESTS.md#submission-checks) before submitting.

## Before the call

Run `node test/public-check.mjs` to make six anonymous GET requests. This checks the documented routes, process liveness, dispatch readiness and admin protection without creating any orders. If it fails, capture the HTTP status and keep the local rehearsal available.

Open [Swagger](https://15.252.207.79/docs), [dispatch readiness](https://15.252.207.79/api/health/ready), the [architecture](../ARCHITECTURE.md) and the [test log](DEMO-AND-TESTS.md). Start Docker and install dependencies once with `npm ci` on Node 22.12+. Run these commands from the repository root in separate terminals.

```sh
npm run dashboard
```

```sh
npm run rehearse
```

The [dashboard](http://127.0.0.1:3100/ops/) and rehearsal each use their own disposable database. Their orders will differ. The eight rehearsal tests run locally without cloud credentials or an external model. Budget about a minute plus the initial Docker pull. Keep the output for questions. Never share the operator password, tokens, environment files or cloud console. Run failure drills locally.

## Opening in your own words

“A customer retry, a duplicate payment and two workers competing for the last slot are different races. I use PostgreSQL transactions to decide who wins each one. Let me follow an order from a paid checkout to a rider, then show a case where the system has to refuse an acceptance.”

| Minutes | Show | What to explain |
| --- | --- | --- |
| 0–2 | Public docs, readiness, diagram | One API and two separate workers. A successful HTTP request can leave work queued. |
| 2–5 | [Order creation](../src/orders.ts), [payment](../src/payments.ts), first rehearsal result | Lost responses, signed bytes, replay protection, role and owner checks. |
| 5–9 | [Lifecycle](../src/lifecycle.ts), [queue](../src/dispatch/queue.ts), race output | Commit READY and its job together. Prove assignment uniqueness and capacity separately. |
| 9–12 | [Acceptance](../src/dispatch/riders.ts), lock wait and timeout output | Show why arriving one millisecond before the deadline can still lose. |
| 12–15 | Dashboard → Run simulation → select a rider and an order | Fresh pings, nearest eligible rider, route feasibility, SSE snapshots, changing ETA. |
| 15–17 | AI Support, then the two shortage results in the terminal | Compare owner-scoped tools, operational diagnosis and what the data cannot prove. |
| 17–20 | [Public run](DEMO-AND-TESTS.md), [health probe](../src/dispatch/health.ts) and [rollback](../deploy/runtime/activate.sh) | Describe the first failed run, the limits of a successful retest and how to recover safely. |

## How to defend a result

Open [the assessment](EVALUATION.md) and [one real demo timeline](order-demo.png). Explain the difference between the restaurant accepting an order and the rider accepting an offer. On this timeline the order is READY, the restaurant accepted it after payment, and a rider has accepted the shared route. The order stays READY until pickup. Two pickups and two deliveries remain on the rider's route. Explain why a second customer can change the ETA without learning the first customer's address.

If asked about a bug, start with the 31-day-old GPS fixture. Tracking tried to fit a large negative time difference in a signed integer. The support tool correctly refused to invent an answer, but it returned 503 even though the order was available. The fix clamps expired lifetimes before casting. The regression now checks a stale indication, hidden coordinates and an unknown ETA in both views.

## Three questions to answer without notes

### How do you prevent double assignment?

There are two independent guarantees. For the **same order**, workers lock the order, then recheck the lease token and current state. The [partial unique index](../migrations/0000_dispatch.sql) named `one_live_claim` allows at most one PENDING or ACCEPTED offer per order. An expired offer stays in history.

For **different orders targeting one rider**, an order lock alone cannot help. Both transactions have to lock the same rider. The conditional update only reserves a slot if `active + reserved < least(capacity, 2)` and the rider is still fresh and in range. The reservation, offer and expiry job commit together. The database also checks nonnegative counters and physical capacity. Acceptance moves one reservation into active use. A repeated acceptance of the same accepted or completed offer returns the receipt.

Point to the rehearsal's race. Eight READY orders compete for four slots. Twelve concurrent polls and twenty HTTP accepts produce four assignments and two full riders. The test also counts assignment events and remaining stops before cancelling the fixtures. Zero duplicates alone would be meaningless if nothing got assigned.

### What happens when a rider accepts too late?

| Clock | Meaning | Consequence |
| --- | --- | --- |
| 10 seconds | Dispatch job lease | A crashed claimant can be replaced. A reclaimed job has a new token. |
| 30 seconds | Rider offer window | Acceptance requires a pending offer and a database wall clock strictly before expiry. |
| 60 seconds | GPS freshness | A silent rider is excluded, even if the location row still exists. |

The transaction locks the affected orders in ID order, then the offer and rider. It checks `clock_timestamp()` in the update after lock waits. A transaction-start timestamp could allow a late write. At the deadline a first acceptance loses with 409, even with the worker stopped. Expiry cleanup releases the reservation and requeues the order. Untried riders rank first. With no eligible candidate the worker retries after two seconds. A worker outage can delay reassignment but cannot extend the acceptance window.

Show **both** timeout cases. One deliberately shortens a fixture deadline while holding a lock. The other runs a standalone worker, waits the full 30 seconds, checks the next offer against the stored expiry and accepts it.

### How do location writes scale?

At one ping per five seconds, 100 online riders generate about **20 writes/s** and 10,000 generate **2,000 writes/s**. The latter is arithmetic, not a benchmark. One upsert per rider keeps the latest point separate from the frequently locked capacity row. PostGIS uses a GiST index for the radius filter. Eligible candidates are ordered by prior attempts, distance to pickup and ID. The reservation rechecks the freshness and radius.

The table has one logical row per rider. Updates still create index churn, old row versions and write-ahead log traffic. Measure write latency, vacuum lag, queue age and time to first offer together. If GPS traffic starts starving dispatch, evaluate a separate spatial cache with a freshness check before reservation. That adds another system and a consistency problem.

## Follow-up questions

**A checkout succeeded but the phone lost the response.** Retry with the same customer and Idempotency-Key. A transaction-scoped advisory lock serializes the first writer even before the key row exists. A matching normalized request returns the saved creation response. A different body conflicts. GET returns the current order.

**What if a valid payment arrives twice or after cancellation?** Verify the timestamp within five minutes and HMAC over timestamp, dot and raw bytes. Check amount in paise and reject duplicate event IDs or a second payment for the order. A valid payment enables restaurant acceptance. Customers can cancel PLACED orders. Restaurant and admin cancellation needs a reason and must precede pickup. A paid cancellation or a payment arriving after cancellation flags refund review. There is no real refund provider.

**Why a database queue?** It removes the crash window between committing READY and publishing a message. Workers use SKIP LOCKED for jobs, then a separate transaction for reservation. Processing can repeat. The database constrains the committed effect. Polling and contention share the order database's capacity.

**What happens on a broken stream?** [SSE](../src/tracking/gateway.ts) sends current state, with database notifications as wake-ups. A reconnect gets a new snapshot. A 15-second refresh covers missed notifications. Slow consumers are disconnected. Stale GPS hides location and ETA. [ETA](../src/tracking/snapshot.ts) sums remaining legs to this customer's stop, applies a 1.25 detour factor, divides by smoothed speed or 5 m/s, and adds service time. It can rise after a reroute. No traffic feed is involved.

**What does AI control?** Ask “Where is my order?” and “Why is it late?” The local nearest-neighbour classifier routes to `get_order_tracking` or `explain_order_delay`. The [tools](../src/support/tools.ts) recheck ownership and read actual data. An unconfirmed cause stays unknown. A tool outage returns 503. The exercise advances one test order's READY timestamp by 65 seconds to demonstrate WAITING_FOR_RIDER. Do not attribute it to traffic. External inference is disabled on the evaluation host.

**Can surge violate capacity?** No. When waiting demand exceeds fresh slots within 3 km, search expands immediately to at most 5 km. Otherwise it expands on retry. Compare the rehearsal's two p95 values on just four orders each. The [planner](../src/dispatch/routes.ts) tests legal stop sequences, extra time and promises. GPS can change, so acceptance rechecks the shared route. An infeasible pairing releases the reservation and requeues it.

**What failed under load?** The first public attempt encountered an expired offer while the host was CPU constrained and the simulator waited on other riders. Polling now progresses independently. The first successful retest also had more idle time to recover CPU credits, so the experiment cannot isolate either factor. Say “300 orders submitted over two minutes, all delivered in 131.44 seconds” for the latest public run. Do not claim 300 completed in two minutes, sustained 50,000/day or guaranteed uptime.

**Can the API be green while dispatch is down?** Yes. Liveness only checks the process. Readiness needs PostgreSQL, a worker poll within 20 seconds and no unleased job over 90 seconds overdue. An empty poll is progress. Scheduled retries for scarce riders are different from a stalled queue. One healthy worker can mask reduced throughput. Check both workers, oldest READY wait and disk separately.

## Three-line submission draft

> Tomato Live uses NestJS, PostgreSQL and PostGIS for payment-gated orders and asynchronous nearest-rider dispatch.<br>
> Reservations, expiring offers and row locks protect rider capacity. SSE shows live movement and ETA, and support tools read the same order data.<br>
> In a public test with 100 riders, 300 orders were submitted over two minutes and all were delivered in 131.44 seconds with zero double assignments.

Review the [AI usage log](../README.md#ai-usage-log) before any authorship declaration. Explain the code you understand and describe the help you used accurately.
