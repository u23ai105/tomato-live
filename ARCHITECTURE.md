# Tomato Live architecture

The diagram shows the intended deployment. The API uses PostgreSQL for logins, actor provisioning, menus, orders, payment confirmation and queue insertion. The worker loop still needs a database adapter.

```mermaid
flowchart LR
    Clients -->|HTTPS| Nginx --> API[NestJS API]
    API -->|transaction| DB[(PostgreSQL + PostGIS)]
    DB -->|due jobs| Worker[Dispatch worker]
    Worker -->|reserve and offer| DB
    DB -->|change hints| API
    API -->|SSE snapshots| Clients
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
| quota_windows | Shared usage counters keyed by scope and time window. |

Database checks alone cannot ensure every offer reserves a slot. A transaction must update counts and offers together. A 30-second window uses a single start timestamp for both bounds. Pass the timestamp explicitly for both columns. Check the database wall clock after lock acquisition. The SQL tests exercise these patterns directly, before integration into the API.

## Concurrent order changes

Both payment and status transactions lock the order first. A successful payment commits a payment row and an audit event. The restaurant separately checks for that row under the same lock. If cancellation arrives first, a later payment records refund review. If payment arrives first, cancellation flags that payment. Neither path reopens a cancelled order.

READY inserts a dispatch job in the order transaction. An insert failure rolls the status back to ACCEPTED. Cancellation closes active work, clears leases and releases any live claim. Pickup and delivery operate on the assigned rider's stops and increment the route version. Other orders on the same route retain their slots. See [HTTP race tests](test/lifecycle.integration.cjs) for the failure injections and fixture boundaries.
