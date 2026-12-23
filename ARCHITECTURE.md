# Tomato Live architecture

The diagram shows the intended deployment. Only the HTTP bootstrap and the worker loop exist today.

```mermaid
flowchart LR
    Clients -->|HTTPS| Nginx --> API[NestJS API]
    API -->|transaction| DB[(PostgreSQL + PostGIS)]
    DB -->|due jobs| Worker[Dispatch worker]
    Worker -->|reserve and offer| DB
    DB -->|change hints| API
    API -->|SSE snapshots| Clients
```

## Planned data model

Actors own orders or participate as restaurants and riders. A customer and idempotency key identify a stored creation response. An order has a payment history, status events, offers and at most one active assignment. Each rider has one latest location, capacity counters and ordered route stops.

The READY transaction also creates a dispatch job. A separate process claims due jobs with expiring leases. A worker crash leaves the job recoverable. A stale lease holder must lose permission to commit. Pending offers reserve capacity, so two workers competing for the last slot cannot both consume it. Acceptance checks the database clock after acquiring locks and converts the reservation into an active assignment.

## Trade-offs

One database keeps order changes and queue writes atomic. Heavy GPS writes can compete with queue claims, so measure pool waits, queue age and time to first offer under combined load. A single host reduces costs but a host outage interrupts both processes. See the [decision record](docs/DECISIONS.md) for alternatives and recovery tests.
