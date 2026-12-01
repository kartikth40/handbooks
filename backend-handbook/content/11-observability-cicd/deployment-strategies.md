# Deployment Strategies, Rollbacks and Release Safety

**Priority: Should know.** Most production incidents are caused by changes: code, configuration, schema or infrastructure. This chapter covers how to release changes safely: deployment strategies (rolling, blue-green, canary, shadow), feature flags, automated verification and rollback, database migrations with expand and contract, and compatibility rules for APIs and events during a rollout. Kubernetes rolling update mechanics are in [Scaling and Rolling Deployments](../10-docker-kubernetes/k8s-scaling-rollouts.md); the pipeline that produces the artifact is in [CI/CD Pipelines](cicd-pipelines.md).

## What it is

**Deployment** puts a new version on infrastructure. **Release** exposes behavior to users. Separating them is the main idea behind safe delivery: you can deploy code that's switched off, then release it gradually with feature flags or traffic shifting, and turn it off without redeploying.

## Why it matters

- During any rollout, **two versions run at the same time**: old and new pods, old and new consumers on the same Kafka topic, both against the same database schema. Every change must be safe in that mixed state.
- A bad change caught on 1% of traffic for 5 minutes is a minor event. The same change on 100% for 30 minutes is an outage, and in payments, potentially thousands of failed or duplicated transactions.
- Rollback must be fast and boring. If rolling back requires a schema restore, it isn't a real option.

## Deployment strategies

```mermaid
flowchart TB
  subgraph Rolling
    R1[v1 v1 v1 v1] --> R2[v2 v1 v1 v1] --> R3[v2 v2 v1 v1] --> R4[v2 v2 v2 v2]
  end
  subgraph BlueGreen[Blue-green]
    B1[Blue v1: 100% traffic<br/>Green v2: 0%, tested] --> B2[Switch router] --> B3[Green v2: 100%<br/>Blue v1 idle for rollback]
  end
  subgraph Canary
    C1[v2: 1%] --> C2[metrics OK?] --> C3[v2: 10%] --> C4[v2: 50%] --> C5[v2: 100%]
  end
```

| Strategy | How | Rollback | Cost | Risk exposure | Notes |
|---|---|---|---|---|---|
| **Recreate** | Stop all v1, start v2 | Redeploy v1 | Low | 100%, with downtime | Only when versions can't coexist (singleton jobs, incompatible schema in dev) |
| **Rolling** | Replace instances in batches (`maxSurge`, `maxUnavailable`) | Roll back the Deployment (another rolling update) | Low | Grows with each batch; readiness is the only gate | Kubernetes default. No traffic-level control |
| **Blue-green** | Run full v2 environment beside v1, switch the router (LB, Service selector, DNS) at once | Switch back: seconds | 2× capacity during release | 100% at switch, but tested in production infra first | Clean cutover. Watch DB schema, long-lived connections, caches, in-flight async work |
| **Canary** | Send a small share of traffic (1%, 5%, 25%...) to v2, compare metrics with v1, increase in steps | Shift traffic back to v1 | Small extra capacity | Limited to canary share | Needs traffic splitting (service mesh, ingress, Argo Rollouts/Flagger) and good metrics |
| **Shadow / dark launch** | Mirror real traffic to v2, discard its responses | None needed | Extra capacity | None to users | Great for performance and correctness comparisons. Side effects must be disabled (no real PSP calls, no Kafka publishes, no writes) |
| **A/B testing** | Route by user attributes to variants to measure business outcomes | Flag off | Low | Per segment | Product experimentation, not primarily a safety mechanism |

### Canary analysis

A canary is only as good as its verification. Compare **canary vs baseline** (not vs history) on:

- Error rate and latency (p99) of the canary pods.
- Business metrics: payment success rate by method, PSP decline rate, refund failures.
- Saturation: CPU, memory, GC, connection pool, consumer lag.
- Logs: new exception types.

Tools automate this: **Argo Rollouts** (`AnalysisTemplate` with Prometheus queries) and **Flagger** (with Istio, Linkerd, NGINX or Gateway API) promote or abort automatically.

```yaml
# Argo Rollouts canary (excerpt)
strategy:
  canary:
    steps:
      - setWeight: 5
      - pause: { duration: 10m }
      - analysis:
          templates: [{ templateName: payments-success-rate }]
      - setWeight: 25
      - pause: { duration: 10m }
      - setWeight: 50
      - pause: { duration: 10m }
```

Considerations:

- **Statistical significance**: at 1% of 50 requests per second, a canary sees 30 requests per minute. A 0.5% error-rate regression needs time to show. Low-traffic services need longer bake times or larger steps.
- **Sticky sessions** and per-user consistency: users bouncing between v1 and v2 may see inconsistent UI or behavior. Route by user or merchant hash when needed.
- **Async workloads** (Kafka consumers) don't split by HTTP traffic. Canary them by deploying one consumer instance with the new version (it gets a share of partitions) and comparing its metrics, or by routing a subset of messages via a separate topic.

## Feature flags

A **feature flag** (toggle) switches behavior at runtime without a deploy.

| Type | Purpose | Lifetime |
|---|---|---|
| **Release** | Hide unfinished or not-yet-launched code (trunk-based development) | Days to weeks; remove after launch |
| **Ops / kill switch** | Turn off an expensive or risky feature under load or during an incident (disable a new PSP route, disable recommendations) | Long-lived |
| **Experiment** | A/B tests | Duration of experiment |
| **Permission / entitlement** | Enable features for certain merchants or plans | Long-lived; arguably config, not a flag |

Practices:

- **Evaluate locally** from a cached ruleset (LaunchDarkly, Unleash, Flagsmith, OpenFeature-compatible SDKs) so a flag-service outage doesn't break requests. Define a safe default for every flag.
- **Target progressively**: internal users, then one merchant, then 1% by consistent hashing on merchant ID, then everyone.
- **Audit** flag changes like deployments: who changed what, when. A flag flip is a production change.
- **Remove release flags** after launch. Each flag doubles the code paths to test; flag debt causes incidents (the 2012 Knight Capital loss, more than $460 million in about 45 minutes, involved repurposing an old flag while one server ran obsolete code).
- **OpenFeature** is the CNCF vendor-neutral API for flag evaluation.

```java
boolean useNewRouting = flags.getBooleanValue(
    "payments.new-psp-routing", false,                   // safe default
    new MutableContext(merchantId).add("country", country));
```

## Rollback vs roll forward

| | Rollback | Roll forward |
|---|---|---|
| What | Redeploy the previous known-good version (or flip the flag off, or shift traffic back) | Fix the bug and deploy a new version |
| When | Default during an incident: fastest way to stop impact | When rollback isn't possible (irreversible migration, data format already written) or the fix is trivial and the pipeline is fast |
| Requirement | Previous version must work with current schema, config and data | A fast, trusted pipeline |

Rule: **mitigate first, then diagnose**. If a deploy correlates with an incident, roll back before investigating.

Make rollback always possible:

- Keep previous images and manifests available (Kubernetes `revisionHistoryLimit`, GitOps history).
- Keep schema changes backward compatible (next section).
- New versions must not write data the old version can't read (new enum values, new event fields that old consumers reject).
- **Automate** rollback on canary analysis failure or SLO burn after a deploy.

## Database migrations: expand and contract

The database is shared by old and new versions during rollout and after a rollback. A migration that breaks the old version (dropping or renaming a column, adding a NOT NULL column without default) makes the rollout itself an outage and rollback impossible.

**Expand and contract** (also called parallel change) splits a breaking change into backward-compatible steps, each deployed separately.

Example: rename `payments.amount` (decimal rupees) to `amount_minor` (bigint paise).

| Step | Schema | Application | Safe to roll back? |
|---|---|---|---|
| 1. Expand | `ALTER TABLE payments ADD COLUMN amount_minor BIGINT NULL` | Unchanged | Yes |
| 2. Dual write | — | Writes both `amount` and `amount_minor`, reads `amount` | Yes |
| 3. Backfill | Batched `UPDATE ... SET amount_minor = amount*100 WHERE amount_minor IS NULL AND id BETWEEN ...` | Unchanged | Yes |
| 4. Switch reads | Optionally add `NOT NULL` once backfilled (validated safely) | Reads `amount_minor`, still writes both | Yes |
| 5. Stop old writes | — | Writes only `amount_minor` | Yes, if old version is no longer needed for rollback (wait a release) |
| 6. Contract | `ALTER TABLE payments DROP COLUMN amount` | — | No, so do it last, after a bake period |

The same pattern applies to MongoDB documents (fields added, read both shapes, backfill lazily or in batch, remove later) and to Kafka event schemas.

### Safe DDL on large tables

Some DDL locks the table or rewrites it. On a large payments table, that's an outage.

| Database | Risky | Safer |
|---|---|---|
| PostgreSQL | `CREATE INDEX` (blocks writes), `ADD COLUMN ... DEFAULT volatile_expr` (rewrite), `ALTER COLUMN TYPE` (rewrite), adding a validated `FOREIGN KEY`/`CHECK` on a big table | `CREATE INDEX CONCURRENTLY` (outside a transaction), `ADD COLUMN` with a constant default (no rewrite since PG 11), `ADD CONSTRAINT ... NOT VALID` then `VALIDATE CONSTRAINT`. Set `lock_timeout` so a migration waiting for a lock doesn't block every query behind it |
| MySQL (InnoDB) | Operations that use `ALGORITHM=COPY` | `ALGORITHM=INSTANT` or `INPLACE, LOCK=NONE` where supported (MySQL 8.0 supports instant `ADD COLUMN`). For others, gh-ost or pt-online-schema-change |

Also: run backfills in small batches with pauses to avoid replication lag and lock contention; migrations that touch millions of rows don't belong in a startup Flyway script. See [Locks and MVCC](../04-databases/locks-mvcc.md) and [Indexes and B-Trees](../04-databases/indexes-btree.md).

## Compatibility during rollouts

| Interface | Rule |
|---|---|
| REST APIs | Additive changes only (new optional fields, new endpoints). Clients must ignore unknown fields (Jackson `FAIL_ON_UNKNOWN_PROPERTIES=false`, Spring Boot's default). Breaking changes go to a new version. See [API Design](../01-fundamentals/api-design.md) |
| Kafka events | Schema Registry compatibility (`BACKWARD` default, `FULL` safer for long-lived topics). Upgrade consumers before producers start emitting new fields or types. New enum values break old consumers that use strict enum deserialization |
| Caches | Old and new versions share Redis entries. Version cache keys (`payment:v2:{id}`) when the serialized format changes. See [Caching Strategies](../05-redis-caching/caching-strategies.md) |
| Sessions and tokens | New token claims must be accepted by old services, and vice versa |
| Config | New required config must exist before the code that requires it is deployed |

**N-1 compatibility**: every version must work with the previous version of everything it talks to. That's what makes independent deploys and rollbacks safe.

## Release safety practices

- **Small changes**, deployed often. Smaller blast radius and easier diagnosis.
- **Progressive exposure**: one canary pod, one zone or cell, one region, then all. Large platforms use **cell-based architecture** so a bad deploy affects one cell.
- **Bake time** between stages so slow-burn problems (memory leaks, daily batch jobs) show up.
- **Deployment annotations** on dashboards; alerts include "recent deploys" context.
- **Change freezes** around peak events (festive sales, month-end settlement), with an exception process for fixes.
- **Config changes** follow the same path as code: reviewed, versioned, progressive. Many large outages were config pushes.
- **Payments specifics**:
  - In-flight requests during a rollout must be retry-safe. Clients retry with the same idempotency key, which must be honored by the new version. See [Idempotency](../07-distributed-systems/idempotency.md).
  - Consumer deploys cause rebalances; use cooperative rebalancing and static membership to limit pauses. See [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md).
  - Don't deploy during settlement or reconciliation windows unless needed.
  - Reconciliation jobs act as a safety net that catches what canary metrics missed.

## Failure scenarios

| Failure | Cause | Prevention |
|---|---|---|
| Errors on old pods mid-rollout | Migration dropped or renamed a column the old version uses | Expand and contract |
| Rollback fails | New version wrote data (enum values, JSON shape) the old version can't parse | Tolerant readers, ship read support one release before write support |
| Canary passed, full rollout failed | Canary traffic too small or not representative (no large merchants, no specific bank) | Longer bake, targeted canary cohorts, business metrics |
| Blue-green switch caused errors | Cold caches and JIT on green, connection pools not warmed, sessions lost | Warm up green with synthetic traffic, externalize sessions |
| Flag service outage broke checkout | Remote flag evaluation without local cache or defaults | Local evaluation, safe defaults |
| Migration locked the table | Non-concurrent index build or long `ALTER` | Online DDL, `lock_timeout`, run off-peak |

## Trade-offs

| Decision | Options |
|---|---|
| Rolling vs canary | Simple, built in vs controlled exposure with metric gates but needs traffic splitting and analysis |
| Blue-green vs canary | Instant full switch and instant rollback, 2× capacity vs gradual exposure with lower capacity cost |
| Feature flags vs deploys for release | Fast toggles and decoupled release vs code complexity and flag debt |
| Rollback vs roll forward | Fast mitigation vs necessary when rollback is unsafe |
| Expand/contract vs single migration | More releases and temporary dual writes vs simplicity with downtime or rollback risk |

## Common mistakes and misconceptions

- **"Rolling updates mean zero risk."** Readiness proves the pod started, not that the new logic is correct.
- **Renaming a column in one migration.**
- **No way to roll back** because the new version wrote incompatible data.
- **Canary without automated analysis**, or analysis only on HTTP 5xx.
- **Long-lived release flags** nobody removes.
- **Treating config and flag changes as safer than code.**
- **Shadow traffic with side effects** (real charges or emails from the shadow version).

## Interview questions

<details>
<summary>1. Compare rolling, blue-green and canary deployments.</summary>

Rolling replaces instances in batches with little extra capacity, but gives no traffic-level control and exposure grows with each batch. Blue-green runs a full new environment and switches all traffic at once, with instant rollback by switching back, at the cost of double capacity. Canary sends a small, increasing share of traffic to the new version while comparing metrics against the baseline, limiting blast radius, but needs traffic splitting and good automated analysis.
</details>

<details>
<summary>2. How do you rename a column with zero downtime?</summary>

Expand and contract: add the new column, deploy code that writes both and reads the old, backfill in batches, switch reads to the new column, stop writing the old one, and drop it only after a release when rollback to a version that needs it is no longer possible. Each step is backward compatible with the version running before it.
</details>

<details>
<summary>3. Deployment vs release?</summary>

Deployment installs a new version on infrastructure. Release exposes new behavior to users. Feature flags and traffic shifting separate them, so code can be deployed dark, released gradually, and turned off without a redeploy.
</details>

<details>
<summary>4. When would you roll forward instead of rolling back?</summary>

When rolling back is unsafe or impossible, for example after a contract migration or when the new version wrote data the old version can't read, or when the fix is tiny and the pipeline is fast enough to beat a rollback. The default during an incident is to roll back or disable the flag first.
</details>

<details>
<summary>5. What makes a Kafka event schema change safe during a rollout?</summary>

Compatible evolution enforced by Schema Registry (adding optional fields with defaults, not removing or retyping fields), consumers that tolerate unknown fields and enum values, and ordering the rollout so consumers that understand the new schema are deployed before producers emit it. Breaking changes go to a new topic or versioned event type.
</details>

<details>
<summary>6. What are the risks of feature flags?</summary>

Combinatorial code paths that aren't all tested, flag debt from release flags never removed, stale flags reused with unintended effects, outages if flag evaluation depends on a remote service without defaults, and unaudited production changes through flag flips. Mitigate with flag ownership and expiry, local evaluation with defaults, audit logs and removal as part of the definition of done.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Design the release process for a change to the payment routing logic that picks which PSP to use.</summary>

Deploy the new routing code behind a flag defaulting to off. Optionally run in shadow mode first: compute the new decision, log and compare it with the old one without acting. Enable for internal test merchants, then 1% of merchants by consistent hash, then increasing steps, watching success rate, latency and cost per PSP against the control group, with an automatic kill switch on success-rate drop. Keep the old path until the new one has run at 100% for a full business cycle, then remove the flag.
</details>

<details>
<summary>Scenario B: A deploy at 18:00 increased payment failures by 3%. The new version added a new value to the PaymentStatus enum stored in the database.</summary>

Mitigate first, but check whether rollback is safe: old pods may fail deserializing rows with the new enum value. If the new value has been written, a rollback could make things worse. Options: roll back with a hotfix of the old version that tolerates unknown values, or disable the code path writing the new value via a flag and roll forward with a fix. Long term: add read support for new values one release before writing them, and use tolerant enum mapping.
</details>

<details>
<summary>Scenario C: You need to add an index to a 400-million-row PostgreSQL payments table.</summary>

Use `CREATE INDEX CONCURRENTLY` in a migration that isn't wrapped in a transaction (Flyway supports per-script non-transactional execution), run it off-peak, monitor replication lag and I/O, and set `lock_timeout`. If it fails it leaves an invalid index that must be dropped and retried. Verify the index is valid and used (`EXPLAIN`) before deploying code that depends on it.
</details>

## What an SDE-2 should know

- Recreate, rolling, blue-green, canary, shadow and A/B, with their rollback and cost trade-offs.
- Canary analysis on technical and business metrics, and tools that automate it.
- Feature flag types, local evaluation with defaults, flag debt.
- Rollback vs roll forward and how to keep rollback possible.
- Expand and contract migrations, online DDL for PostgreSQL and MySQL.
- N-1 compatibility for APIs, events, caches and config.

## Quick revision summary

- Deploy ≠ release. Flags and traffic shifting separate them.
- Two versions always coexist during rollout. Design for the mixed state.
- Rolling (default), blue-green (switch, 2× cost, instant rollback), canary (small %, metric gates), shadow (no side effects).
- Flags: safe defaults, local evaluation, audit, remove release flags.
- Mitigate first: roll back or flag off, then debug.
- Expand → dual write → backfill → switch reads → stop old writes → contract (last).
- PG: `CREATE INDEX CONCURRENTLY`, `NOT VALID` + `VALIDATE`, `lock_timeout`. MySQL: `INSTANT`/`INPLACE`, gh-ost.
- Events: compatible schemas, consumers first. Read support before write support.

## Sources

- Martin Fowler, Blue-green deployment: https://martinfowler.com/bliki/BlueGreenDeployment.html
- Martin Fowler, Canary release: https://martinfowler.com/bliki/CanaryRelease.html
- Martin Fowler (Pete Hodgson), Feature toggles: https://martinfowler.com/articles/feature-toggles.html
- Martin Fowler (Danilo Sato), Parallel change: https://martinfowler.com/bliki/ParallelChange.html
- Google SRE Workbook, Canarying releases: https://sre.google/workbook/canarying-releases/
- Argo Rollouts documentation: https://argo-rollouts.readthedocs.io/
- Flagger documentation: https://docs.flagger.app/
- OpenFeature: https://openfeature.dev/
- PostgreSQL documentation, CREATE INDEX (building indexes concurrently): https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY
- PostgreSQL documentation, ALTER TABLE: https://www.postgresql.org/docs/current/sql-altertable.html
- MySQL documentation, Online DDL operations: https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html
- gh-ost: https://github.com/github/gh-ost
- SEC, Knight Capital order (2013): https://www.sec.gov/litigation/admin/2013/34-70694.pdf
- Confluent documentation, Schema evolution and compatibility: https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html
