# Fault Tolerance and Graceful Degradation

**Priority: Should know.** Beyond individual patterns ([Resilience Patterns](resilience-patterns.md)), interviewers ask how you design a *system* that keeps working when parts fail: classifying dependencies, redundancy, failover, degradation modes, blast-radius reduction, health checks, recovery objectives and chaos testing.

## Concepts

| Term | Meaning |
|---|---|
| **Fault** | One component deviating from its specification (a disk fails, a service times out) |
| **Failure** | The system as a whole stops providing the required service to users |
| **Fault tolerance** | Preventing faults from becoming failures |
| **Graceful degradation** | Continuing with reduced functionality instead of failing completely |
| **Blast radius** | The share of users or functionality affected by a fault |
| **RTO** (recovery time objective) | Maximum acceptable time to restore service |
| **RPO** (recovery point objective) | Maximum acceptable data loss, measured in time |
| **MTTR / MTBF** | Mean time to recovery / between failures. Availability ≈ MTBF / (MTBF + MTTR). Reducing MTTR is usually the more practical lever |

### Failure modes

| Mode | Example | Detection difficulty |
|---|---|---|
| Crash (fail-stop) | Process dies | Easy (connection refused, health check) |
| Omission | Messages dropped | Medium |
| **Timing / slowness** | Dependency at 10x latency, GC pauses | **Hard**: looks alive. Often the most damaging |
| Gray failure | Partially broken: some requests fail, health checks pass | Hard |
| Byzantine | Corrupted or malicious responses | Very hard (mostly out of scope for business systems, except validation) |
| Correlated failure | AZ outage, bad deploy everywhere, certificate expiry, leap second | Hard: redundancy doesn't help if all copies fail together |

## Availability arithmetic

| Availability | Downtime per year | Per 30 days |
|---|---|---|
| 99% | ~3.65 days | ~7.2 hours |
| 99.9% | ~8.77 hours | ~43 minutes |
| 99.95% | ~4.38 hours | ~22 minutes |
| 99.99% | ~52.6 minutes | ~4.3 minutes |

- **Serial dependencies multiply:** a request requiring 5 services at 99.9% each is at best 99.5%.
- **Redundant (parallel) components improve it:** two independent replicas at 99% each give 1 − 0.01² = 99.99%, **if failures are independent**, which correlated failures violate.

## Classify dependencies

For each dependency of a critical flow, decide its **criticality** and the behaviour when it fails:

| Dependency (checkout) | Criticality | When unavailable |
|---|---|---|
| Payments DB | Critical | Fail the request (no degraded mode for writing money) |
| PSP | Critical | Fail over to a secondary PSP, or fail clearly |
| Fraud scoring | Important | Rules-based scoring for low amounts, manual review for high |
| Inventory | Important | Accept the order with "confirm availability" if the business allows, otherwise fail |
| Loyalty points | Optional | Skip, award later via an event |
| Recommendations | Optional | Hide the widget |
| Email receipt | Optional (async) | Queue, retry later |

This exercise drives timeouts, fallbacks, synchronous vs asynchronous design, and what goes on the critical path. **Minimise the critical path**: move optional work to asynchronous events (see [Sync vs Async](../01-fundamentals/sync-vs-async.md)).

## Redundancy and failover

- **Stateless services:** multiple instances across availability zones behind a load balancer, with health-check-based removal.
- **Stateful systems:** replication with automatic failover (database primaries with standbys, Kafka ISR, Redis Sentinel/Cluster). Understand each system's data-loss window on failover (RPO) and failover time (RTO).
- **Active-passive vs active-active:**

| | Active-passive | Active-active |
|---|---|---|
| Normal operation | One site serves, the other is standby | All sites serve |
| Failover | Promote standby (minutes), risk of untested standby | Shift traffic (fast), capacity must absorb the loss |
| Data | Simpler (single writer) | Conflicts unless partitioned by home region |
| Cost | Standby capacity mostly idle | Capacity used, but needs headroom |

- **N+1 or N+2 capacity:** survive losing an instance or an AZ without overload. If three AZs each run at 50% capacity, losing one pushes the others to 75%. At 80% each, they'd be overloaded.
- **Static stability** (AWS Builders' Library term): design so that during a failure, the system keeps working **without needing to make changes** (no scaling up, no reconfiguration, no calls to a control plane that may itself be impaired). For example, pre-provision capacity in each AZ rather than relying on autoscaling during an AZ outage.

## Graceful degradation techniques

| Technique | Example |
|---|---|
| **Fallback responses** | Cached FX rates within a maximum age, default recommendations |
| **Feature flags / kill switches** | Disable an expensive feature (search suggestions, analytics writes) during incidents |
| **Serve stale** | Stale-while-revalidate from caches (see [Eviction and Invalidation](../05-redis-caching/eviction-invalidation.md)) |
| **Asynchronous deferral** | Accept a payout request and process it when the bank API recovers (`202 Accepted`) |
| **Read-only mode** | Allow viewing balances and history while writes are paused during maintenance or DB failover |
| **Brownout** | Deliberately reduce optional work under load (lower result counts, skip enrichments) |
| **Load shedding and prioritisation** | Drop analytics and batch traffic before payment traffic |
| **Queue-based levelling** | Kafka or SQS buffers bursts so consumers process at a sustainable rate |

The user experience should reflect degradation honestly: "payment processing, we'll notify you" beats a spinner that never ends, and an error beats a fake success.

## Reducing blast radius

- **Bulkheads at every level:** per-dependency pools, separate deployments per critical function, separate clusters for batch vs online workloads.
- **Cell-based architecture:** split the system into independent cells (each with its own services and data) serving a subset of customers. A bad deploy or a poison request affects one cell. Large SaaS and payment platforms use this.
- **Shuffle sharding:** assign each customer to a random subset of workers, so a noisy or malicious customer affects few others.
- **Progressive delivery:** canaries, gradual rollouts and fast rollback reduce the blast radius of bad changes, the most common cause of outages (see [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)).
- **Limits and quotas** per tenant (rate limits, payload sizes, query complexity).

## Health checks

| Check | Question | Use |
|---|---|---|
| **Liveness** | Is this process stuck beyond recovery? | Restart it (Kubernetes liveness probe). Keep it **shallow**: if it checks the database, a DB outage restarts every pod and makes things worse |
| **Readiness** | Should this instance receive traffic now? | Remove from load balancing during startup, warm-up, shutdown or overload. May check critical local dependencies |
| **Deep / dependency health** | Are dependencies working? | Dashboards and alerts, not automatic restarts |

Details in [Health Checks and Actuator](../11-observability-cicd/health-checks.md) and [ConfigMaps, Secrets and Probes](../10-docker-kubernetes/k8s-config-probes.md).

## Recovery and data safety

- **Backups** with tested restores. Replication isn't a backup, because it replicates mistakes instantly.
- **Point-in-time recovery** (WAL archiving, binlog retention) for accidental deletes.
- **Reconciliation jobs:** compare your records with external sources of truth (PSP settlement files, bank statements) daily to detect discrepancies that any distributed design will occasionally produce.
- **Idempotent replays:** the ability to reprocess events (Kafka offsets, outbox) safely after fixes.
- **Runbooks** for known failure modes, and incident drills.

## Chaos engineering

Deliberately inject failures in controlled experiments to verify that the system degrades as designed: kill instances, add latency to dependencies, drop network traffic, fail an AZ, expire certificates in staging. Start in non-production environments, define a steady-state hypothesis and abort conditions, and keep the blast radius small. Tools: Chaos Monkey, Gremlin, AWS Fault Injection Service, Chaos Mesh and Litmus (Kubernetes), Toxiproxy (network faults in tests).

## Real-world backend examples

- **Payment platform across three AZs:** stateless services in all AZs at about 60% capacity, PostgreSQL primary with a synchronous standby in another AZ, Kafka RF 3 with rack awareness, PSP failover between two providers with per-PSP circuit breakers.
- **Degraded checkout:** fraud service down → small payments proceed with rules-only scoring, large ones go to manual review. Loyalty and emails deferred via Kafka.
- **Read-only mode during DB failover:** balance and history pages served from replicas with a banner, while new payments return 503 with `Retry-After`.
- **Daily reconciliation** of captured payments against the PSP settlement file catches events lost or duplicated anywhere in the pipeline.

## Common mistakes and misconceptions

- **Treating every dependency as critical**, so any failure fails the request.
- **Deep liveness checks** causing restart storms.
- **Assuming redundancy helps against correlated failures** (bad config pushed everywhere, shared certificate).
- **Untested failover and backups.**
- **Fallbacks that hide failures** by pretending success.
- **Capacity planning without accounting for losing an AZ.**

## Interview questions

<details>
<summary>1. How do you design a service to degrade gracefully?</summary>

Classify each dependency as critical, important or optional for each flow. Keep only critical ones on the synchronous path with timeouts, circuit breakers and bulkheads. Define fallbacks for important ones (cached data, simplified logic, manual review) and move optional work to asynchronous processing. Add feature flags to switch off expensive features, load shedding to prioritise core traffic, and clear user-facing messages for degraded states.
</details>

<details>
<summary>2. Liveness vs readiness checks?</summary>

Liveness answers "is this process broken beyond recovery, so restart it?" and should be shallow, so dependency outages don't cause restart storms. Readiness answers "should this instance get traffic now?" and fails during startup, warm-up, shutdown or local overload, removing the instance from load balancing without restarting it.
</details>

<details>
<summary>3. What are RTO and RPO and how do they influence design?</summary>

RTO is the maximum acceptable downtime and RPO the maximum acceptable data loss. A low RPO requires synchronous or quorum replication and frequent backups or log archiving. A low RTO requires automated failover, pre-provisioned capacity (static stability), and practised runbooks. For payment ledgers, the RPO is typically zero for committed transactions.
</details>

<details>
<summary>4. What is a cell-based architecture?</summary>

Partitioning the whole system (services and data) into independent cells, each serving a subset of customers, with a thin routing layer in front. Failures, bad deploys or abusive traffic are contained within one cell, reducing blast radius, and capacity scales by adding cells.
</details>

<details>
<summary>5. What is static stability?</summary>

A design property where the system continues operating during a failure without needing to take any action, such as scaling up, reconfiguring or calling a control plane. For example, running enough capacity in each availability zone so that losing one AZ doesn't require launching new instances during the incident.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Define how checkout behaves when each dependency fails.</summary>

Payments DB or PSP (critical): fail fast with a clear error or fail over to a secondary PSP, never fake success. Fraud (important): rules-based decisions for low risk, manual review above a threshold. Inventory (important): depends on business policy, either block or accept with later confirmation. Loyalty, recommendations, email (optional): skip or defer via events. Each has timeouts, breakers and metrics, and reconciliation catches anything that slipped.
</details>

<details>
<summary>Scenario B: An AZ outage caused a full outage even though services ran in three AZs.</summary>

Likely capacity: the remaining AZs couldn't absorb the traffic and autoscaling couldn't launch fast enough, or the control plane it depended on was impaired. Or a hidden single point of failure lived in the lost AZ (database primary without fast failover, a NAT gateway, a cache cluster). Fix with N+1 AZ capacity (static stability), AZ-redundant stateful components with tested failover, and regular AZ evacuation game days.
</details>

## What an SDE-2 should know

- Fault vs failure, failure modes (especially slowness and gray failures), availability arithmetic.
- Dependency classification and minimising the critical path.
- Redundancy, failover, active-active vs active-passive, N+1 capacity, static stability.
- Degradation techniques and safe user experience.
- Blast-radius reduction: bulkheads, cells, shuffle sharding, progressive delivery.
- Liveness vs readiness, backups, reconciliation, chaos experiments.

## Quick revision summary

- Faults are inevitable. Prevent them from becoming failures.
- Slowness and correlated failures are the hardest.
- Classify dependencies. Keep only critical ones synchronous. Defer optional work.
- Redundancy across AZs with N+1 capacity. Static stability over reactive scaling.
- Degrade honestly: cached data, flags, read-only mode, 202 + async.
- Shallow liveness, meaningful readiness. Test backups and failover. Reconcile with external truth.

## Sources

- AWS Builders' Library, "Static stability using Availability Zones": https://aws.amazon.com/builders-library/static-stability-using-availability-zones/
- AWS Builders' Library, "Workload isolation using shuffle-sharding": https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/
- AWS Well-Architected, Reducing scope of impact with cell-based architecture: https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html
- Google SRE Book, "Embracing Risk" (availability and error budgets): https://sre.google/sre-book/embracing-risk/
- Google SRE Book, "Addressing Cascading Failures": https://sre.google/sre-book/addressing-cascading-failures/
- Huang et al., "Gray Failure: The Achilles' Heel of Cloud-Scale Systems" (HotOS 2017): https://www.microsoft.com/en-us/research/publication/gray-failure-achilles-heel-cloud-scale-systems/
- Principles of Chaos Engineering: https://principlesofchaos.org/
- Kubernetes documentation, Liveness, readiness and startup probes: https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/
