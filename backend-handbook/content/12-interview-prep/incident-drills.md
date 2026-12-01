# Debugging and Production Incident Drills

Interviewers use incident drills to see how you work under uncertainty: do you stabilize first, form hypotheses, use data, and communicate? This chapter gives a standard incident response method, then a set of drills. Try each drill before opening the walkthrough: write down your first three hypotheses and the first data you'd look at.

## Incident response method

```mermaid
flowchart LR
  D[Detect: alert, customer report] --> T[Triage: impact, severity, owner]
  T --> M[Mitigate: rollback, flag off, failover, scale, shed load]
  M --> DG[Diagnose: hypotheses, data, narrow down]
  DG --> F[Fix: permanent change]
  F --> PM[Postmortem: blameless, action items]
```

1. **Assess impact**: what's broken, for whom, since when? Payment success rate, error rate, affected merchants or methods.
2. **Declare and communicate**: incident channel, an incident commander, regular status updates to stakeholders.
3. **Mitigate before you understand**: if a deploy or config change correlates, roll it back. Fail over, disable the feature, scale out, shed non-critical load. Stopping customer impact comes first.
4. **Diagnose with data**: what changed (deploys, config, traffic, dependencies)? Which dimension isolates it (one pod, one zone, one PSP, one endpoint)? Form hypotheses and test the cheapest first.
5. **Fix** the root cause properly once stable.
6. **Postmortem**: timeline, impact, contributing factors (not "human error"), what went well, action items with owners. Blameless.

**First questions to ask in any drill:** What changed recently? Is it all traffic or a slice? Is it getting worse? What do the RED metrics, saturation metrics and dependency metrics show?

## Drill 1: Payment success rate dropped from 97% to 80%

<details>
<summary>Walkthrough</summary>

**Triage:** business metric drop with possibly normal HTTP metrics. Break down by PSP, payment method, bank, merchant, region and app version.

**Hypotheses:**

- One PSP or bank degraded (decline codes or timeouts concentrated on one PSP). Most common.
- A release changed request formation (wrong field, currency format), visible as a spike in a specific decline or validation code right after deploy.
- An expired certificate or credential for one integration (all calls to that PSP fail with TLS or 401 errors).
- Fraud rules or risk configuration changed.

**Mitigate:** route traffic away from the failing PSP (dynamic routing, kill switch), roll back a correlated release or config change.

**Verify:** success rate recovers on the dashboard. Reconcile payments stuck in pending during the incident.

**Prevent:** per-PSP success-rate SLOs and alerts, certificate expiry monitoring, automated PSP failover, canary analysis on business metrics.
</details>

## Drill 2: All pods are restarting in a loop after a deploy

<details>
<summary>Walkthrough</summary>

**Data:** `kubectl get pods` (CrashLoopBackOff? OOMKilled?), `kubectl describe pod` (exit code, events, probe failures), `kubectl logs --previous`.

**Hypotheses by evidence:**

| Evidence | Cause |
|---|---|
| Exit code 1, stack trace on startup | Missing config or secret, bean creation failure, failed Flyway migration |
| Exit 137 with OOMKilled | Memory limit too low for the new version, heap sized equal to limit |
| Liveness probe failed during startup | Slower startup (new warm-up step, migration), no startup probe |
| Readiness never passes, no restarts | Dependency not reachable from new config, wrong probe path or port |

**Mitigate:** roll back the Deployment (`kubectl rollout undo` or Git revert in GitOps). A rolling update with `maxUnavailable: 0` should have kept old pods serving; if not, check the strategy.

**Prevent:** startup probes, pre-deploy config validation, migrations as a separate job, staging that mirrors production config.
</details>

## Drill 3: Database CPU at 100% and API latency up across all endpoints

<details>
<summary>Walkthrough</summary>

**Data:** top queries by total time (`pg_stat_statements`, MySQL performance schema or slow log), active sessions and wait events (`pg_stat_activity`), recent deploys, traffic volume.

**Hypotheses:**

- A new or changed query without a suitable index (sequential scans), often from a release.
- A plan regression after statistics changed or data grew.
- Traffic spike or retry storm (clients retrying timeouts, multiplying load).
- A batch job or report running on the primary during peak.
- Connection storm: many new pods scaled out, each opening a full pool.

**Mitigate:** kill the runaway query or job, roll back the release, rate-limit or shed the expensive endpoint, temporarily route reads to replicas.

**Fix:** add the index (`CREATE INDEX CONCURRENTLY`), rewrite the query, move reports to a replica or warehouse.

**Prevent:** query review, `EXPLAIN` in PR for new queries on large tables, retry budgets, DB-level alerts on CPU and slow queries. See [Query Execution and Optimization](../04-databases/query-optimization.md).
</details>

## Drill 4: Intermittent "Connection is not available, request timed out after 30000ms"

<details>
<summary>Walkthrough</summary>

This is HikariCP pool exhaustion: all connections are in use and requests waited `connectionTimeout`.

**Hypotheses:**

- Long transactions holding connections: a slow external call (PSP, HTTP) **inside** `@Transactional`. Very common.
- Connection leak: connections not returned (manual JDBC without try-with-resources). Enable `leakDetectionThreshold`.
- Slow queries or lock waits holding connections longer.
- Pool too small for concurrency after a traffic increase, or `REQUIRES_NEW` nested transactions requiring two connections per request (deadlock under load).
- Open Session in View keeping connections during view rendering.

**Data:** Hikari metrics (active, idle, pending, usage time), thread dumps showing where threads wait, DB-side lock waits.

**Fix:** move external calls out of transactions, fix leaks, set `spring.jpa.open-in-view=false`, tune pool size with evidence, lower `connectionTimeout` to fail fast. See [Connection Pooling](../04-databases/connection-pooling.md) and [Transaction Management and Propagation](../03-spring-boot/transactions.md).
</details>

## Drill 5: Memory grows steadily and pods are OOM-killed every 6 hours

<details>
<summary>Walkthrough</summary>

**First distinguish heap from non-heap:** compare JVM heap-after-GC metrics with container RSS.

- **Heap after GC trends upward**: a heap leak. Take two heap dumps hours apart (`jcmd <pid> GC.heap_dump`) and compare dominators in Eclipse MAT. Usual culprits: unbounded caches (a `HashMap` used as a cache, Caffeine without max size), static collections, listeners never removed, ThreadLocals on pooled threads, high-cardinality metric tags.
- **Heap stable but RSS grows**: native memory. Thread count growth (thread leak), direct buffers (Netty), metaspace (class loader leak from dynamic proxies or scripting), glibc arenas. Use Native Memory Tracking (`-XX:NativeMemoryTracking=summary`, `jcmd VM.native_memory`).

**Mitigate:** increase memory temporarily or schedule restarts while investigating, roll back if a recent release.

See [JVM Performance and Diagnostic Tooling](../02-java-jvm/jvm-performance.md) and [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md).
</details>

## Drill 6: The service is up, CPU is low, but requests hang

<details>
<summary>Walkthrough</summary>

Low CPU plus hanging requests means threads are **waiting**, not working.

**Data:** take thread dumps (`jcmd <pid> Thread.print`, or `/actuator/threaddump`) two or three times a few seconds apart.

**Patterns:**

- All Tomcat threads `WAITING` on Hikari `getConnection`: pool exhaustion (Drill 4).
- Threads blocked on `SocketInputStream.read` to one host: a downstream without read timeout. Add timeouts everywhere.
- Threads `BLOCKED` on the same monitor: lock contention or deadlock (the dump reports Java-level deadlocks).
- Threads waiting on `CompletableFuture.get()` with no timeout, or a common ForkJoinPool saturated by blocking tasks.
- Virtual threads pinned in `synchronized` blocks around I/O on Java 21 (check with `jdk.VirtualThreadPinned` JFR events).

**Fix** per cause. The general rule: every network call needs a connect and read timeout shorter than the caller's budget.
</details>

## Drill 7: Kafka consumer lag spikes and duplicates appear downstream

<details>
<summary>Walkthrough</summary>

**Likely chain:** processing a batch takes longer than `max.poll.interval.ms` (a slow dependency), so the consumer is kicked from the group, a rebalance happens, the partitions move to another consumer, which re-reads from the last committed offset, producing duplicates, then the same slow processing repeats.

**Data:** consumer logs for rebalance and "leaving group" messages, rebalance rate metrics, processing time per batch, downstream latency.

**Fix:** reduce `max.poll.records` or increase `max.poll.interval.ms` to fit processing time, fix the slow dependency (timeouts, circuit breakers), use cooperative-sticky assignment and static membership, and make processing idempotent so duplicates are harmless. See [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md).
</details>

## Drill 8: 502 errors spike for 30 seconds during every deploy

<details>
<summary>Walkthrough</summary>

Old pods receive traffic after they stop accepting connections, because endpoint removal propagates asynchronously after SIGTERM, or new pods are marked ready before they can serve.

**Fix:** `preStop` sleep (5–10 s), `server.shutdown=graceful`, a grace period longer than both, readiness that reflects warm-up, `maxUnavailable: 0`, and check load balancer keep-alive idle timeouts (the LB's should be shorter than the app's to avoid reusing closed connections). See [Health Checks and Actuator](../11-observability-cicd/health-checks.md).
</details>

## Drill 9: Users see stale balances after a top-up

<details>
<summary>Walkthrough</summary>

**Hypotheses:**

- Reads go to a lagging read replica right after a write (replication lag).
- Cache not invalidated or invalidated before the DB commit (a reader refills the cache with the old value between delete and commit).
- The top-up is processed asynchronously and the UI reads before the consumer finishes.

**Fix:** read-your-writes for balances (read from primary for that user after a write, or for balances always), invalidate cache **after** commit (`@TransactionalEventListener(phase = AFTER_COMMIT)`) or via CDC, and show pending state in the UI for async processing. See [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md) and [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md).
</details>

## Drill 10: Deadlock errors appear in logs during peak

<details>
<summary>Walkthrough</summary>

The database detects a cycle (transaction A holds row 1 and waits for row 2; B holds 2 and waits for 1) and aborts one (PostgreSQL `deadlock detected`, MySQL error 1213).

**Data:** PostgreSQL logs the involved queries; MySQL `SHOW ENGINE INNODB STATUS` shows the latest deadlock. Look for transfers that lock accounts in request order (A→B and B→A concurrently), or gap locks under repeatable read in MySQL from range updates.

**Fix:** lock rows in a consistent order (sort account IDs before locking), keep transactions short, add the index the update uses (to avoid locking more rows), and retry the aborted transaction (it's safe if the operation is idempotent). See [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md).
</details>

## Drill 11: The TLS certificate for a partner bank integration expired

<details>
<summary>Walkthrough</summary>

**Symptoms:** all calls to one bank fail with `PKIX path validation failed` or `certificate expired` (if their cert expired) or the bank rejects our mTLS client certificate (if ours expired).

**Mitigate:** route around the bank if possible, renew and deploy the certificate (from the secret store, with a rollout), confirm the chain is complete.

**Prevent:** inventory of certificates with expiry metrics and alerts at 30/14/7 days, automated renewal (cert-manager) where possible, and a runbook for manual partner certificates. See [DNS and TLS](../01-fundamentals/dns-tls.md).
</details>

## Drill 12: Latency doubled only in one availability zone

<details>
<summary>Walkthrough</summary>

**Data:** split metrics by zone and node. Check node-level CPU steal, noisy neighbors, network errors, a degraded dependency replica in that zone, or cross-zone traffic after a failover (pods in zone A now calling a database primary in zone B).

**Mitigate:** drain the zone (cordon nodes, shift traffic at the load balancer), scale the healthy zones.

**Prevent:** zone-aware alerting, topology spread constraints, zone-aware routing for dependencies.
</details>

## Postmortem template

| Section | Content |
|---|---|
| Summary | One paragraph: what happened, impact, duration |
| Impact | Users, merchants, failed or delayed payments, money at risk, SLO budget consumed |
| Timeline | Detection, key decisions, mitigation, resolution (with timestamps) |
| Root cause and contributing factors | Technical and process factors. Why it wasn't caught earlier |
| What went well / poorly | Detection, response, tooling |
| Action items | Specific, owned, dated. Prevent, detect faster, mitigate faster |

## Related

- [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
- [Scenario-Based Questions](scenario-questions.md)
- [Google SRE book, Managing incidents](https://sre.google/sre-book/managing-incidents/) and [Postmortem culture](https://sre.google/sre-book/postmortem-culture/)
