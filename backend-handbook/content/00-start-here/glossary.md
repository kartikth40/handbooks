# Glossary

Short definitions of terms used across the handbook, with a link to the chapter that explains each one. Use the search box (`/`) to jump to a term.

## A

- **ABAC (attribute-based access control)**: authorization decided by policies over attributes of the user, resource, action and context. [RBAC and ABAC](../08-api-security/rbac-abac.md)
- **ACID**: atomicity, consistency, isolation, durability; the guarantees of a database transaction. [ACID and Transaction Isolation](../04-databases/acid-isolation.md)
- **acks**: Kafka producer setting for how many replicas must acknowledge a write (`0`, `1`, `all`). [Producers](../06-kafka/producers.md)
- **AOF (append-only file)**: Redis persistence that logs every write command. [Persistence, Replication, Sentinel and Cluster](../05-redis-caching/persistence-replication.md)
- **AOP (aspect-oriented programming)**: adding cross-cutting behavior (transactions, security, metrics) around methods, in Spring via proxies. [AOP and Proxies](../03-spring-boot/aop-proxies.md)
- **At-least-once / at-most-once / exactly-once**: delivery guarantees describing whether messages can be duplicated or lost. [Offsets and Delivery Semantics](../06-kafka/offsets-delivery.md)
- **Auto-configuration**: Spring Boot's conditional configuration of beans based on the classpath and properties. [Auto-Configuration and Startup Internals](../03-spring-boot/auto-configuration.md)

## B

- **Backpressure**: a consumer signalling a producer to slow down so it isn't overwhelmed. [WebFlux and Reactive Programming](../03-spring-boot/webflux.md)
- **Bean**: an object created and managed by the Spring container. [IoC, Dependency Injection and Bean Lifecycle](../03-spring-boot/ioc-di-beans.md)
- **Blue-green deployment**: running old and new environments side by side and switching all traffic at once. [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)
- **BOLA (broken object level authorization)**: an API returning or modifying objects the caller doesn't own; OWASP API #1. [OWASP API Security Top 10](../08-api-security/owasp-api-top10.md)
- **B+tree**: the balanced, high-fan-out tree used by most database indexes, with linked leaves for range scans. [Indexes and B+Trees](../04-databases/indexes-btree.md)
- **Bulkhead**: isolating resources (thread pools, connection pools) per dependency so one failure can't exhaust everything. [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)
- **Burn rate**: how fast an error budget is being consumed relative to the SLO. [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)

## C

- **Cache-aside**: the application reads from the cache, loads from the database on a miss and fills the cache. [Caching Strategies](../05-redis-caching/caching-strategies.md)
- **Cache stampede**: many requests rebuilding the same expired cache entry at once. [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md)
- **Canary release**: sending a small, increasing share of traffic to a new version while comparing metrics. [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)
- **CAP theorem**: during a network partition, a system must choose consistency or availability. [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md)
- **Cardinality (metrics)**: the number of unique label combinations, each a separate time series. [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
- **CAS (compare-and-swap)**: an atomic CPU instruction that updates a value only if it still equals the expected one. [Threads, Synchronization, Locks and Atomics](../02-java-jvm/threads-synchronization.md)
- **CDC (change data capture)**: streaming database changes from the transaction log (for example with Debezium). [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md)
- **cgroups**: Linux feature limiting a process group's CPU, memory and I/O; the basis of container limits. [Containers vs Virtual Machines](../10-docker-kubernetes/containers-vs-vms.md)
- **Circuit breaker**: stops calls to a failing dependency for a while so callers fail fast. [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)
- **Compaction (Kafka)**: retaining at least the latest record per key in a topic. [KRaft, Compaction and Kafka Streams](../06-kafka/kraft-compaction-streams.md)
- **Compensating transaction**: an action that semantically undoes a completed saga step. [Distributed Transactions](../07-distributed-systems/distributed-transactions.md)
- **Consistent hashing**: mapping keys and nodes onto a ring so adding or removing a node moves few keys. [Replication and Partitioning](../07-distributed-systems/replication-partitioning.md)
- **Consumer group**: Kafka consumers that share a topic's partitions, each partition read by one member. [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)
- **Consumer lag**: how far a consumer group's committed offset is behind the latest offset. [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)
- **Contract test**: verifies that a provider meets the expectations recorded by its consumers. [Contract Testing](../09-testing-performance/contract-testing.md)
- **Coordinated omission**: a load-testing flaw where a slow system causes the tool to send fewer requests, hiding latency. [Load and Stress Testing](../09-testing-performance/load-testing.md)
- **CORS**: browser mechanism controlling which origins can call an API from JavaScript. [Spring Security](../03-spring-boot/spring-security.md)
- **Cursor (keyset) pagination**: paging by the last seen sort key instead of an offset. [API Design](../01-fundamentals/api-design.md)

## D

- **Deadlock**: two or more transactions or threads each waiting for a lock the other holds. [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)
- **Dirty checking**: Hibernate detecting changes to managed entities and writing them at flush. [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)
- **DLQ / DLT (dead letter queue / topic)**: where messages go after processing fails permanently or retries are exhausted. [Retries, DLQ and Idempotency](../06-kafka/retries-dlq-idempotency.md)
- **DORA metrics**: deployment frequency, lead time, change failure rate and recovery time. [CI/CD Pipelines](../11-observability-cicd/cicd-pipelines.md)
- **Double-entry ledger**: accounting where every transaction has entries that sum to zero. [System Design Walkthroughs](../12-interview-prep/system-design-walkthroughs.md)
- **Dual write**: writing to two systems (database and broker) without a shared transaction, risking inconsistency. [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md)

## E

- **Error budget**: 1 − SLO; the amount of unreliability allowed in a window. [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
- **Escape analysis**: JIT analysis that lets objects not escaping a method be scalar-replaced instead of heap-allocated. [JVM Architecture, Class Loading and JIT](../02-java-jvm/jvm-architecture.md)
- **Eventual consistency**: replicas converge if updates stop, but reads may be stale meanwhile. [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md)
- **Exemplar**: a sample trace ID attached to a metric data point. [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
- **Expand and contract**: splitting a breaking schema change into backward-compatible steps. [Deployment Strategies](../11-observability-cicd/deployment-strategies.md#database-migrations-expand-and-contract)

## F

- **Feature flag**: a runtime switch that enables or disables behavior without a deploy. [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)
- **Fencing token**: a monotonically increasing number checked by a resource to reject stale lock holders. [Distributed Locks](../05-redis-caching/distributed-locks.md)
- **Flame graph**: visualization of sampled stack traces showing where CPU or allocation time goes. [Profiling and Bottleneck Analysis](../09-testing-performance/profiling-bottlenecks.md)

## G

- **G1 / ZGC / Parallel GC**: HotSpot garbage collectors balancing pause time, throughput and memory. [Garbage Collection and Tuning](../02-java-jvm/garbage-collection.md)
- **Gap lock / next-key lock**: InnoDB locks on index ranges that prevent phantom inserts. [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)
- **GitOps**: Git holds the desired state of environments, and a controller reconciles clusters to it. [CI/CD Pipelines](../11-observability-cicd/cicd-pipelines.md)
- **Graceful shutdown**: stopping new work and finishing in-flight requests before exiting. [Health Checks and Actuator](../11-observability-cicd/health-checks.md)

## H

- **Happens-before**: the Java Memory Model ordering relation that guarantees visibility between threads. [Java Memory Model](../02-java-jvm/java-memory-model.md)
- **Head-of-line blocking**: one stalled item delaying everything queued behind it. [HTTP/1.1, HTTP/2 and HTTP/3](../01-fundamentals/http-versions.md)
- **HikariCP**: Spring Boot's default JDBC connection pool. [Connection Pooling](../04-databases/connection-pooling.md)
- **Histogram (metrics)**: bucketed counts of observations, used to compute aggregatable percentiles. [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
- **HPA (Horizontal Pod Autoscaler)**: Kubernetes controller that scales replicas based on metrics. [Scaling and Rolling Deployments](../10-docker-kubernetes/k8s-scaling-rollouts.md)

## I

- **Idempotency**: performing an operation more than once has the same effect as once. [Idempotency](../07-distributed-systems/idempotency.md)
- **Idempotency key**: a client-supplied unique key that lets a server recognize retries. [Idempotency](../07-distributed-systems/idempotency.md)
- **Idempotent producer**: Kafka producer mode using producer IDs and sequence numbers to prevent duplicates from retries. [Producers](../06-kafka/producers.md)
- **Ingress**: Kubernetes resource routing external HTTP traffic to Services. [Pods, Deployments, Services and Ingress](../10-docker-kubernetes/k8s-workloads.md)
- **IoC (inversion of control)**: the container creates and wires objects instead of the objects creating their dependencies. [IoC, Dependency Injection and Bean Lifecycle](../03-spring-boot/ioc-di-beans.md)
- **ISR (in-sync replicas)**: Kafka replicas caught up with the partition leader. [Kafka Architecture](../06-kafka/architecture.md)
- **Isolation level**: how much concurrent transactions can see of each other's uncommitted or recent changes. [ACID and Transaction Isolation](../04-databases/acid-isolation.md)

## J

- **JIT compiler**: compiles hot bytecode to optimized machine code at runtime (C1, C2). [JVM Architecture, Class Loading and JIT](../02-java-jvm/jvm-architecture.md)
- **JFR (Java Flight Recorder)**: low-overhead built-in profiling and event recording. [JVM Performance and Diagnostic Tooling](../02-java-jvm/jvm-performance.md)
- **JWT (JSON Web Token)**: a signed, base64url-encoded set of claims used as a bearer token. [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
- **JWKS**: a JSON set of public keys used to verify JWT signatures. [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)

## K

- **KEDA**: Kubernetes event-driven autoscaler (for example on Kafka lag). [Scaling and Rolling Deployments](../10-docker-kubernetes/k8s-scaling-rollouts.md)
- **KRaft**: Kafka's built-in Raft-based metadata quorum that replaced ZooKeeper. [KRaft, Compaction and Kafka Streams](../06-kafka/kraft-compaction-streams.md)
- **kubelet**: the node agent that runs pods and probes. [Kubernetes Architecture](../10-docker-kubernetes/k8s-architecture.md)

## L

- **Linearizability**: every operation appears to take effect atomically at one point between its start and end; the strongest single-object consistency. [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md)
- **Little's law**: concurrency = throughput × latency. [Latency, Throughput and Percentiles](../09-testing-performance/latency-throughput.md)
- **Liveness / readiness / startup probe**: Kubernetes checks for restart, traffic eligibility and start completion. [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md)
- **Load shedding**: rejecting excess requests early to keep the system responsive for the rest. [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)
- **LSM tree**: write-optimized storage structure of in-memory buffers flushed to sorted files and compacted. [LSM Trees vs B-Trees](../04-databases/lsm-vs-btree.md)

## M

- **MDC (Mapped Diagnostic Context)**: thread-local key-values added to every log line. [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
- **Micrometer**: vendor-neutral metrics and observation facade for the JVM. [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
- **mTLS (mutual TLS)**: TLS where both client and server present certificates. [DNS and TLS](../01-fundamentals/dns-tls.md)
- **MVCC (multi-version concurrency control)**: keeping row versions so readers see snapshots without blocking writers. [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)

## N

- **N+1 problem**: one query for a list plus one per item for related data. [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)
- **Namespaces (Linux)**: isolate what a process can see (PIDs, network, mounts). [Containers vs Virtual Machines](../10-docker-kubernetes/containers-vs-vms.md)

## O

- **OAuth 2.0**: delegated authorization framework issuing access tokens. [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
- **Observation API**: Micrometer API producing metrics and trace spans from one instrumentation point. [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
- **OIDC (OpenID Connect)**: identity layer on OAuth 2.0 with ID tokens. [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
- **Offset (Kafka)**: a record's position in a partition; consumers commit offsets to track progress. [Offsets and Delivery Semantics](../06-kafka/offsets-delivery.md)
- **OpenTelemetry (OTel)**: vendor-neutral standard and tooling for traces, metrics and logs. [OpenTelemetry](../11-observability-cicd/opentelemetry.md)
- **Optimistic locking**: detecting conflicting updates with a version column instead of holding locks. [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)
- **Outbox pattern**: writing events to a table in the business transaction and publishing them separately. [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md)

## P

- **PACELC**: extension of CAP: else (no partition), choose latency or consistency. [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md)
- **Partition (Kafka)**: an ordered, append-only log; the unit of parallelism and ordering. [Kafka Architecture](../06-kafka/architecture.md)
- **PCI DSS**: security standard for systems that store, process or transmit card data. [Building a Secure Payment API](../08-api-security/secure-payment-api.md)
- **Percentile (p99)**: the value below which 99% of observations fall. [Latency, Throughput and Percentiles](../09-testing-performance/latency-throughput.md)
- **Persistence context**: JPA's first-level cache of managed entities within a transaction. [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)
- **Pinning (virtual threads)**: a virtual thread unable to unmount from its carrier while blocked. [Virtual Threads (Java 21)](../02-java-jvm/virtual-threads.md)
- **PKCE**: OAuth extension binding the authorization code to a client-generated secret. [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
- **Propagation (transactions)**: how a `@Transactional` method relates to an existing transaction (REQUIRED, REQUIRES_NEW, NESTED...). [Transaction Management and Propagation](../03-spring-boot/transactions.md)
- **PSP (payment service provider)**: a third party that processes payments with card networks and banks.

## Q

- **QoS class (Kubernetes)**: Guaranteed, Burstable or BestEffort, derived from requests and limits; decides eviction order. [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md)
- **Quorum**: the minimum number of nodes (usually a majority) that must agree for an operation. [Replication and Partitioning](../07-distributed-systems/replication-partitioning.md)

## R

- **Raft**: a consensus algorithm based on leader election and log replication. [Consensus, Leader Election and Time](../07-distributed-systems/consensus-time.md)
- **Rate limiting**: capping how many requests a client can make in a period. [Rate Limiting Algorithms](../01-fundamentals/rate-limiting.md)
- **RBAC (role-based access control)**: permissions granted to roles assigned to users. [RBAC and ABAC](../08-api-security/rbac-abac.md)
- **RDB**: Redis point-in-time snapshot persistence. [Persistence, Replication, Sentinel and Cluster](../05-redis-caching/persistence-replication.md)
- **Read-your-writes**: a guarantee that a client sees its own completed writes. [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md)
- **Rebalance**: reassigning Kafka partitions among consumers in a group. [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)
- **RED method**: rate, errors, duration metrics for services. [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
- **Replication lag**: how far a replica is behind its primary. [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md)

## S

- **Saga**: a sequence of local transactions with compensations, replacing a distributed transaction. [Distributed Transactions](../07-distributed-systems/distributed-transactions.md)
- **Sampling (tracing)**: recording only some traces, decided at the start (head) or after completion (tail). [OpenTelemetry](../11-observability-cicd/opentelemetry.md)
- **SBOM (software bill of materials)**: a list of components and versions in an artifact. [CI/CD Pipelines](../11-observability-cicd/cicd-pipelines.md)
- **Schema Registry**: service storing event schemas and enforcing compatibility. [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)
- **Sharding**: splitting data across independent database nodes by a key. [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md)
- **SLI / SLO / SLA**: service level indicator (measurement), objective (target) and agreement (contract). [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
- **Snapshot isolation**: each transaction reads a consistent snapshot as of its start; allows write skew. [ACID and Transaction Isolation](../04-databases/acid-isolation.md)
- **Span**: one timed operation within a distributed trace. [OpenTelemetry](../11-observability-cicd/opentelemetry.md)
- **SSI (serializable snapshot isolation)**: PostgreSQL's serializable implementation, aborting dangerous transaction patterns. [ACID and Transaction Isolation](../04-databases/acid-isolation.md)
- **Static membership**: Kafka consumers with a stable `group.instance.id` that can restart without triggering a rebalance. [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)
- **Stop-the-world pause**: a GC phase during which application threads are halted. [Garbage Collection and Tuning](../02-java-jvm/garbage-collection.md)

## T

- **Testcontainers**: library running real dependencies in Docker for tests. [Integration Testing with Testcontainers](../09-testing-performance/integration-testcontainers.md)
- **Thundering herd**: many clients acting simultaneously (reconnecting, retrying, rebuilding a cache). [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md)
- **TIME_WAIT**: TCP state held by the side that closes first, to absorb delayed packets. [TCP/IP Essentials](../01-fundamentals/tcp-ip.md)
- **Token bucket**: rate-limiting algorithm allowing bursts up to a capacity with a steady refill rate. [Rate Limiting Algorithms](../01-fundamentals/rate-limiting.md)
- **Tokenization**: replacing sensitive data (card numbers) with non-sensitive tokens. [Building a Secure Payment API](../08-api-security/secure-payment-api.md)
- **traceparent**: W3C header carrying trace ID, parent span ID and sampling flags. [OpenTelemetry](../11-observability-cicd/opentelemetry.md)
- **Two-phase commit (2PC)**: atomic commit protocol across participants via a coordinator. [Distributed Transactions](../07-distributed-systems/distributed-transactions.md)

## U–Z

- **USE method**: utilization, saturation, errors for resources. [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
- **VACUUM**: PostgreSQL process reclaiming dead row versions. [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)
- **Virtual thread**: lightweight JVM-scheduled thread (Java 21). [Virtual Threads (Java 21)](../02-java-jvm/virtual-threads.md)
- **WAL (write-ahead log)**: log of changes written before data pages, for durability, recovery and replication. [Relational Database Internals](../04-databases/relational-internals.md)
- **Write concern / read concern**: MongoDB settings for write acknowledgement and read consistency. [MongoDB Fundamentals and Internals](../04-databases/mongodb.md)
- **Write skew**: an anomaly where two transactions read overlapping data and write disjoint rows, together violating an invariant. [ACID and Transaction Isolation](../04-databases/acid-isolation.md)
