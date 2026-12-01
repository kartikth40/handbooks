# Architecture Trade-off Questions

"Which would you choose and why?" questions test judgment. There's rarely one right answer. A strong answer:

1. States what the decision depends on (the criteria).
2. Compares the options on those criteria honestly, including costs of the option you prefer.
3. Picks one **for the given context** and says what would change the choice.

Each entry below lists the criteria, a comparison, a default recommendation for a typical fintech backend, and the conditions that flip it.

## Communication

<details>
<summary>REST vs gRPC vs messaging between internal services</summary>

| Criterion | REST/JSON | gRPC | Messaging (Kafka) |
|---|---|---|---|
| Coupling in time | Caller waits | Caller waits | Decoupled |
| Performance | Text, larger payloads | Binary, HTTP/2, streaming | High throughput, batched |
| Contracts | OpenAPI, loose | Protobuf, strict, code generation | Schemas via registry |
| Tooling and debugging | Universal (curl, browsers) | Needs tooling, harder through some proxies | Needs consumers, DLQ tooling |
| Failure handling | Caller handles retries | Same | Broker buffers, consumers retry |

**Default:** REST for external and most internal request/response; gRPC for high-volume internal calls between services owned by teams comfortable with it; Kafka for events and work that can complete later.

**Flips when:** strict latency or streaming needs (gRPC), many consumers or must-not-lose work (messaging), public APIs (REST). See [Synchronous vs Asynchronous Communication](../01-fundamentals/sync-vs-async.md).
</details>

<details>
<summary>Orchestration vs choreography for sagas</summary>

| | Orchestration | Choreography |
|---|---|---|
| Flow visibility | Central, explicit state machine | Spread across services' event handlers |
| Coupling | Orchestrator knows all steps | Services know only events |
| Change | Edit one place | Change several services |
| Failure handling | Centralized compensation, timeouts | Each service handles its part |
| Risk | Orchestrator becomes a "god service" | Cyclic, hard-to-trace event chains |

**Default:** orchestration (state machine, or Temporal/Camunda) for money flows where you need to know exactly where every payment is. Choreography for loosely related reactions (notifications, analytics). See [Distributed Transactions: 2PC and Sagas](../07-distributed-systems/distributed-transactions.md).
</details>

<details>
<summary>Polling vs webhooks vs streaming for status updates</summary>

Polling is simple and firewall-friendly but wastes requests and adds latency. Webhooks push updates immediately, but need signature verification, retries, idempotent handling and a reachable endpoint. Streaming (SSE, WebSocket) suits UIs that need live updates.

**Default:** webhooks to merchants plus a status API for polling as a fallback and for reconciliation.
</details>

## Data

<details>
<summary>PostgreSQL vs MySQL vs MongoDB for a new service</summary>

| Criterion | PostgreSQL | MySQL (InnoDB) | MongoDB |
|---|---|---|---|
| Transactions and constraints | Strong, rich constraints, serializable via SSI | Strong, mature | Multi-document transactions supported, but designs should minimize them |
| Query power | Rich SQL, CTEs, window functions, JSONB, partial indexes | Good SQL, simpler planner | Aggregation pipeline, document queries |
| Schema flexibility | JSONB for flexible parts | JSON type | Native |
| Horizontal scale | Extensions (Citus) or app sharding | Vitess or app sharding | Built-in sharding |
| Operations | Vacuum, bloat management | Replication well understood, online DDL tooling | Replica sets, shard balancing |

**Default:** PostgreSQL (or MySQL if that's the organization's standard) for transactional money data. MongoDB for document-shaped, evolving data with high write volume and simple access patterns (merchant configuration, event stores, catalogs). Team expertise and existing operations matter as much as features. See [SQL vs NoSQL](../04-databases/sql-vs-nosql.md).
</details>

<details>
<summary>Normalize vs denormalize</summary>

Normalization avoids update anomalies and keeps one source of truth, at the cost of joins. Denormalization speeds up reads at the cost of write complexity and possible inconsistency.

**Default:** normalized source of truth for transactional data; denormalized read models (materialized views, search indexes, caches, CQRS projections) built from events or CDC for heavy read paths.
</details>

<details>
<summary>Store balance as a column vs derive it from a ledger</summary>

A balance column is fast to read and simple, but history and audit are separate concerns and bugs silently corrupt it. A double-entry ledger of immutable entries is auditable and reconstructable, but reads need aggregation or a maintained snapshot.

**Default for fintech:** immutable ledger entries as the source of truth, plus a balance snapshot updated in the same transaction (with row locking) for fast reads and checks, and periodic verification that snapshot equals the sum of entries.
</details>

<details>
<summary>UUID vs sequential IDs as primary keys</summary>

Sequential IDs (bigint identity) are compact and insert at the end of the B+tree (good locality), but leak volume and need coordination across shards. Random UUIDv4 avoid coordination but scatter inserts across the index (page splits, cache misses). Time-ordered UUIDv7 or Snowflake-style IDs combine global uniqueness with insert locality.

**Default:** internal bigint or UUIDv7 primary key; expose an opaque public ID (prefixed like `pay_...`). See [Indexes and B+Trees](../04-databases/indexes-btree.md).
</details>

<details>
<summary>Read replicas vs cache for read scaling</summary>

Replicas serve full SQL with replication lag of milliseconds to seconds, and add load to the replication pipeline. A cache serves key lookups much faster but needs invalidation and has its own consistency issues.

**Default:** cache for hot, simple lookups that tolerate brief staleness (merchant config); replicas for heavier queries and reports; primary for anything that must read its own writes (balances right after a transfer).
</details>

<details>
<summary>Sharding now vs later</summary>

Sharding adds permanent complexity: cross-shard queries and transactions, rebalancing, operational tooling. Vertical scaling, read replicas, partitioning tables by time, archiving and caching often go a long way.

**Default:** don't shard until measured growth requires it, but choose IDs and access patterns (tenant ID in every query) that make sharding possible later. See [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md).
</details>

## Consistency and reliability

<details>
<summary>Strong vs eventual consistency</summary>

Strong consistency simplifies reasoning but costs latency and availability during partitions. Eventual consistency scales and stays available but exposes stale reads and conflicts that the product must handle.

**Default:** strong consistency for money movement and balances within a service; eventual consistency between services via events, with UI states that tell users something is processing. See [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md).
</details>

<details>
<summary>Exactly-once vs at-least-once with idempotency</summary>

Kafka's exactly-once covers Kafka-to-Kafka processing only, with throughput and complexity costs. Side effects in databases or external APIs still need idempotency.

**Default:** at-least-once delivery with idempotent consumers (dedupe table or natural idempotency) for most flows; Kafka transactions for stream-processing pipelines that read and write Kafka. See [Transactions and Exactly-Once](../06-kafka/transactions-eos.md).
</details>

<details>
<summary>Retry vs fail fast</summary>

Retries hide transient failures but multiply load during real outages and can duplicate non-idempotent operations. Failing fast protects the system but surfaces more errors.

**Default:** retry only idempotent operations, a small number of times, with exponential back-off, jitter and a retry budget, at one layer of the stack, combined with a circuit breaker. See [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).
</details>

<details>
<summary>Distributed lock vs database constraint vs single-writer partition</summary>

A Redis lock is fast but can be violated by pauses and failovers; a database unique constraint or conditional update is correct by construction for single-database invariants; routing all work for a key to one Kafka partition (single writer) avoids locking.

**Default:** database constraints and conditional updates for correctness; locks only to reduce duplicate work; single-writer partitioning for high-throughput per-key processing. See [Distributed Locks](../05-redis-caching/distributed-locks.md).
</details>

## Application architecture

<details>
<summary>Monolith vs microservices</summary>

| | Modular monolith | Microservices |
|---|---|---|
| Deploy and operate | One unit, simple | Many pipelines, network, observability needs |
| Transactions | Local ACID | Sagas, eventual consistency |
| Team scaling | Contention in one codebase at large size | Independent teams and deploys |
| Failure isolation | One process | Isolated, but partial failures appear |
| Performance | In-process calls | Network latency, serialization |

**Default:** modular monolith for a small team or new product; extract services along clear domain boundaries when team size, scaling needs or release independence justify the cost.
</details>

<details>
<summary>MVC with virtual threads vs WebFlux</summary>

Virtual threads keep the simple blocking programming model while scaling concurrent I/O. WebFlux offers backpressure and streaming with a steeper learning curve and harder debugging.

**Default:** Spring MVC on Java 21 with virtual threads (after checking for pinning and pool limits); WebFlux for streaming, gateways or existing reactive stacks. See [Virtual Threads](../02-java-jvm/virtual-threads.md) and [WebFlux and Reactive Programming](../03-spring-boot/webflux.md).
</details>

<details>
<summary>JPA/Hibernate vs plain SQL (JdbcClient, jOOQ, MyBatis)</summary>

JPA speeds up CRUD and maps object graphs, but hides SQL (N+1, unexpected flushes, lazy loading surprises). Plain SQL gives full control and predictable performance with more code.

**Default:** JPA for simple aggregates with careful fetch planning; plain SQL or jOOQ for complex queries, reports, bulk operations and hot paths. Mixing both in one service is fine. See [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md).
</details>

<details>
<summary>Cache in-process (Caffeine) vs distributed (Redis)</summary>

In-process caches are nanoseconds away and survive Redis outages, but each pod has its own copy (inconsistent across pods, memory multiplied). Redis is shared and consistent across pods, at a network hop and an extra dependency.

**Default:** Redis for shared state and larger datasets; Caffeine for small, hot, rarely changing data (config, feature flags), sometimes as an L1 in front of Redis with short TTLs.
</details>

## Operations

<details>
<summary>Kubernetes vs managed PaaS / serverless</summary>

Kubernetes offers control and portability at significant operational cost. Managed platforms (ECS/Fargate, Cloud Run, Lambda) reduce operations but constrain runtime behavior (cold starts, execution time limits, networking options).

**Default:** whatever the platform team supports well. For JVM services with steady traffic, containers on Kubernetes or ECS; serverless for spiky, event-driven, short tasks (with SnapStart or native images for JVM cold starts).
</details>

<details>
<summary>Canary vs blue-green deployments</summary>

Canary limits blast radius and catches issues with real traffic gradually; blue-green gives an instant full switch and instant rollback at double capacity.

**Default:** canary with automated metric analysis for high-traffic services; blue-green where versions must not mix or traffic is too low for canary statistics. See [Deployment Strategies, Rollbacks and Release Safety](../11-observability-cicd/deployment-strategies.md).
</details>

<details>
<summary>Build vs buy (feature flags, observability, auth)</summary>

Building gives control and avoids vendor cost; buying gives maturity and frees engineers for core problems. Core differentiators (payment routing, risk) are worth building; commodity capabilities (identity provider, observability backend, flag service) usually aren't, unless compliance or data residency rules out vendors.
</details>

## Related

- [System Design Walkthroughs](system-design-walkthroughs.md)
- [Scenario-Based Questions](scenario-questions.md)
