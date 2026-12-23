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

## Decisions to take next

| Topic | Question to settle | Evidence needed |
| --- | --- | --- |
| Runtime and framework | Which stack can the owner explain and debug under pressure? | Familiarity, transaction control, validation, OpenAPI and streaming support |
| Repository | Which public repo name should we use under u23ai105? | Correct owner, creation timestamp, history and public reachability |
| API and permissions | Which actor can perform each action, and what do unspecified payloads mean? | Contract examples, negative role tests, money units, cancellation policy and replay responses |
| Persistence and concurrency | How do we enforce one assignment per order and capacity across orders? | Database invariants, lock order, conflicting transactions and rollback tests |
| Queue and timeouts | How does READY survive a crash, and whose clock decides expiry? | Recovery tests at commit, enqueue, delivery and acknowledgement boundaries |
| Rider location | How do we find the nearest fresh rider under sustained writes? | Query plan, freshness boundary, out-of-order pings and write latency |
| Tracking and ETA | What events and estimates can we defend when a connection or GPS signal drops? | Authorized stream, reconnect test, location freshness and known-distance examples |
| Payments and support | How do we verify raw events and keep tool calls scoped to the customer? | Forgery, duplicate event, amount mismatch, tool failure and cross-customer tests |
| Bonus and demo | Which features improve the score without weakening mandatory behavior? | Baseline race report, measured bonus behavior and repeatable live demo |

## What to capture for each decision

1. Date, requirement, constraints and the question being answered.
2. Viable options and what each gains or gives up.
3. Recommendation, owner's choice and the reason for choosing it.
4. Failure modes, detection, recovery and conditions for revisiting the choice.
5. Code and test references, observed results and a short walkthrough question.
