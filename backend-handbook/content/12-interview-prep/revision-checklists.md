# Revision Checklists

One checklist per module for the last days before an interview. For each item, you should be able to explain it out loud in under two minutes, including one failure mode or trade-off. If you can't, open the linked chapter and mark it **Needs revision** in the status chip.

The checkboxes here are for reading only. Track your progress with each chapter's status.

## Module 01: Backend Fundamentals

- [ ] Request path from browser to pod, with a timeout and failure mode at each hop. [Request Path](../01-fundamentals/request-path.md)
- [ ] TCP handshake, TIME_WAIT, keep-alive, Nagle and why connection pooling matters. [TCP/IP](../01-fundamentals/tcp-ip.md)
- [ ] DNS resolution and TTL caching (including JVM DNS caching); TLS 1.3 handshake; mTLS. [DNS and TLS](../01-fundamentals/dns-tls.md)
- [ ] HTTP/1.1 vs 2 vs 3 and head-of-line blocking at each level. [HTTP Versions](../01-fundamentals/http-versions.md)
- [ ] Method semantics (safe, idempotent), status codes for common situations. [REST and HTTP](../01-fundamentals/rest-http.md)
- [ ] Versioning, cursor pagination, filtering, error format (RFC 9457). [API Design](../01-fundamentals/api-design.md)
- [ ] Token bucket vs sliding window; distributed limiting in Redis. [Rate Limiting](../01-fundamentals/rate-limiting.md)
- [ ] When to choose sync vs async. [Sync vs Async](../01-fundamentals/sync-vs-async.md)

## Module 02: Java and JVM

- [ ] JVM memory areas, class loading, tiered JIT and warm-up. [JVM Architecture](../02-java-jvm/jvm-architecture.md)
- [ ] G1 vs ZGC vs Parallel; reading GC logs; heap sizing in containers. [Garbage Collection](../02-java-jvm/garbage-collection.md)
- [ ] Happens-before, `volatile`, safe publication, double-checked locking. [Java Memory Model](../02-java-jvm/java-memory-model.md)
- [ ] `synchronized` vs `ReentrantLock`, atomics vs `LongAdder`, deadlock conditions. [Threads and Synchronization](../02-java-jvm/threads-synchronization.md)
- [ ] ThreadPoolExecutor growth order, bounded queues, rejection policies, sizing. [Executors](../02-java-jvm/executors-thread-pools.md)
- [ ] CompletableFuture composition, executors, timeouts, exception handling. [CompletableFuture](../02-java-jvm/completable-future.md)
- [ ] Virtual threads: mounting, pinning, when they help, semaphores for downstream limits. [Virtual Threads](../02-java-jvm/virtual-threads.md)
- [ ] HashMap internals (hashing, treeification, resize) and ConcurrentHashMap. [HashMap](../02-java-jvm/hashmap-internals.md)
- [ ] ArrayList vs LinkedList, fail-fast iterators, concurrent collections. [Collections](../02-java-jvm/collections-internals.md)
- [ ] Exception design, log-once, translation at boundaries. [Exceptions](../02-java-jvm/exceptions.md)
- [ ] Diagnosing CPU, memory and thread problems with JFR, async-profiler, jcmd, MAT. [JVM Performance](../02-java-jvm/jvm-performance.md)

## Module 03: Spring Boot

- [ ] Bean lifecycle, scopes, constructor injection, circular dependencies. [IoC and DI](../03-spring-boot/ioc-di-beans.md)
- [ ] Auto-configuration conditions and the startup sequence. [Auto-Configuration](../03-spring-boot/auto-configuration.md)
- [ ] JDK vs CGLIB proxies and the self-invocation problem. [AOP and Proxies](../03-spring-boot/aop-proxies.md)
- [ ] Propagation levels, rollback rules, transaction pitfalls. [Transactions](../03-spring-boot/transactions.md)
- [ ] Persistence context, dirty checking, N+1, fetch strategies, Open Session in View. [JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)
- [ ] DispatcherServlet flow, filters vs interceptors, argument resolution. [MVC Lifecycle](../03-spring-boot/mvc-lifecycle.md)
- [ ] `@ControllerAdvice`, ProblemDetail, Bean Validation. [Exceptions and Validation](../03-spring-boot/exceptions-validation.md)
- [ ] SecurityFilterChain, JWT resource server, method security. [Spring Security](../03-spring-boot/spring-security.md)
- [ ] Spring Kafka error handling, DLT, listener concurrency; Spring Data MongoDB basics. [Mongo and Kafka](../03-spring-boot/spring-mongo-kafka.md)
- [ ] WebFlux model, backpressure, when not to use it. [WebFlux](../03-spring-boot/webflux.md)
- [ ] Slice tests, context caching, Testcontainers with `@ServiceConnection`. [Spring Testing](../03-spring-boot/spring-testing.md)

## Module 04: Databases

- [ ] Pages, buffer pool, WAL, checkpoints, crash recovery. [Relational Internals](../04-databases/relational-internals.md)
- [ ] Isolation levels and anomalies, PostgreSQL vs MySQL differences. [ACID and Isolation](../04-databases/acid-isolation.md)
- [ ] MVCC in PostgreSQL and InnoDB, row locks, gap locks, deadlocks, optimistic vs pessimistic. [Locks and MVCC](../04-databases/locks-mvcc.md)
- [ ] B+tree structure, composite index order, covering indexes, when indexes aren't used. [Indexes](../04-databases/indexes-btree.md)
- [ ] Reading EXPLAIN ANALYZE, join algorithms, statistics, keyset pagination. [Query Optimization](../04-databases/query-optimization.md)
- [ ] Pool sizing, timeouts, leak detection. [Connection Pooling](../04-databases/connection-pooling.md)
- [ ] Replication modes and lag, read-your-writes, partitioning vs sharding, shard keys. [Replication and Sharding](../04-databases/replication-sharding.md)
- [ ] MongoDB document modeling, indexes, write/read concerns, transactions. [MongoDB](../04-databases/mongodb.md)
- [ ] SQL vs NoSQL decision criteria. [SQL vs NoSQL](../04-databases/sql-vs-nosql.md)
- [ ] LSM vs B-tree trade-offs. [LSM vs B-Tree](../04-databases/lsm-vs-btree.md)

## Module 05: Redis and Caching

- [ ] Single-threaded event loop, data structure encodings, slow commands. [Redis Internals](../05-redis-caching/redis-internals.md)
- [ ] Cache-aside, read-through, write-through, write-behind; what to cache. [Caching Strategies](../05-redis-caching/caching-strategies.md)
- [ ] TTLs, eviction policies, invalidation races, stampede/penetration/avalanche. [Eviction and Invalidation](../05-redis-caching/eviction-invalidation.md)
- [ ] RDB vs AOF, replication, Sentinel vs Cluster, hash slots. [Persistence and Replication](../05-redis-caching/persistence-replication.md)
- [ ] Redis locks, Redlock debate, fencing tokens. [Distributed Locks](../05-redis-caching/distributed-locks.md)

## Module 06: Kafka

- [ ] Topics, partitions, replication, ISR, KRaft. [Architecture](../06-kafka/architecture.md)
- [ ] Producer acks, idempotence, batching, partitioner. [Producers](../06-kafka/producers.md)
- [ ] Consumer groups, rebalancing protocols, static membership, poll loop timeouts. [Consumers](../06-kafka/consumers-rebalancing.md)
- [ ] Offset commits and delivery semantics. [Offsets and Delivery](../06-kafka/offsets-delivery.md)
- [ ] Ordering per partition, keys, what breaks ordering. [Ordering](../06-kafka/ordering.md)
- [ ] Retry topics vs blocking retries, DLQ design, idempotent consumers. [Retries and DLQ](../06-kafka/retries-dlq-idempotency.md)
- [ ] Transactions, EOS scope and limits. [Transactions and EOS](../06-kafka/transactions-eos.md)
- [ ] Compaction, tombstones, Kafka Streams basics. [KRaft, Compaction, Streams](../06-kafka/kraft-compaction-streams.md)
- [ ] Kafka vs RabbitMQ. [Kafka vs RabbitMQ](../06-kafka/kafka-vs-rabbitmq.md)

## Module 07: Distributed Systems

- [ ] CAP, PACELC, consistency models (linearizable to eventual). [CAP and Consistency](../07-distributed-systems/cap-consistency.md)
- [ ] Leader-based vs leaderless replication, quorums, consistent hashing. [Replication and Partitioning](../07-distributed-systems/replication-partitioning.md)
- [ ] Raft basics, leader election, clocks and fencing. [Consensus and Time](../07-distributed-systems/consensus-time.md)
- [ ] Failure modes, partial failure, unknown outcomes. [Fault Tolerance](../07-distributed-systems/fault-tolerance.md)
- [ ] Timeouts, retries with jitter, circuit breakers, bulkheads, load shedding. [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)
- [ ] Idempotency key design end to end. [Idempotency](../07-distributed-systems/idempotency.md)
- [ ] 2PC vs sagas, compensation, orchestration vs choreography. [Distributed Transactions](../07-distributed-systems/distributed-transactions.md)
- [ ] Outbox, CDC, Debezium, inbox/dedup. [Outbox and CDC](../07-distributed-systems/outbox-cdc.md)
- [ ] Service discovery, load balancing algorithms. [Discovery and Load Balancing](../07-distributed-systems/discovery-load-balancing.md)

## Module 08: API Security

- [ ] Authentication vs authorization, sessions vs tokens. [AuthN vs AuthZ](../08-api-security/authn-authz.md)
- [ ] OAuth2 flows, PKCE, OIDC, JWT validation and revocation. [OAuth2 and JWT](../08-api-security/oauth2-jwt.md)
- [ ] RBAC vs ABAC, multi-tenant authorization. [RBAC and ABAC](../08-api-security/rbac-abac.md)
- [ ] OWASP API Top 10, especially BOLA and mass assignment. [OWASP API Top 10](../08-api-security/owasp-api-top10.md)
- [ ] Payment API hardening: signatures, replay protection, tokenization, PCI scope. [Secure Payment API](../08-api-security/secure-payment-api.md)

## Module 09: Testing and Performance

- [ ] Test pyramid, JUnit 5 features, Mockito pitfalls. [Test Strategy](../09-testing-performance/test-strategy-junit-mockito.md)
- [ ] Testcontainers setup and speed. [Testcontainers](../09-testing-performance/integration-testcontainers.md)
- [ ] Consumer-driven contracts. [Contract Testing](../09-testing-performance/contract-testing.md)
- [ ] Percentiles, Little's law, queueing and utilization. [Latency and Throughput](../09-testing-performance/latency-throughput.md)
- [ ] Load test types, open vs closed models, coordinated omission. [Load Testing](../09-testing-performance/load-testing.md)
- [ ] Profiling workflow and common bottlenecks. [Profiling](../09-testing-performance/profiling-bottlenecks.md)

## Module 10: Docker and Kubernetes

- [ ] Namespaces, cgroups, container vs VM isolation. [Containers vs VMs](../10-docker-kubernetes/containers-vs-vms.md)
- [ ] Image layers, multi-stage builds, Spring Boot layered JARs. [Docker](../10-docker-kubernetes/docker.md)
- [ ] Control plane and node components, what happens on `kubectl apply`. [K8s Architecture](../10-docker-kubernetes/k8s-architecture.md)
- [ ] Pods, Deployments, Services, Ingress, StatefulSets. [Workloads](../10-docker-kubernetes/k8s-workloads.md)
- [ ] ConfigMaps, Secrets, probes, requests/limits, JVM sizing. [Config and Probes](../10-docker-kubernetes/k8s-config-probes.md)
- [ ] HPA, KEDA, PDBs, rolling update parameters. [Scaling and Rollouts](../10-docker-kubernetes/k8s-scaling-rollouts.md)

## Module 11: Observability and CI/CD

- [ ] Logs vs metrics vs traces, MDC, cardinality, sampling. [Three Pillars](../11-observability-cicd/three-pillars.md)
- [ ] Micrometer, PromQL, SLOs, burn-rate alerts. [Prometheus and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
- [ ] OTel components, propagation through HTTP and Kafka, Collector. [OpenTelemetry](../11-observability-cicd/opentelemetry.md)
- [ ] Liveness vs readiness design, graceful shutdown, Actuator security. [Health Checks](../11-observability-cicd/health-checks.md)
- [ ] Pipeline stages, build once, OIDC secrets, supply chain, DORA. [CI/CD](../11-observability-cicd/cicd-pipelines.md)
- [ ] Canary, blue-green, feature flags, expand/contract migrations. [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)

## Last-day plan

1. Skim the **Quick revision summary** of every chapter marked Must know.
2. Do five questions from the [Master Question Bank](master-question-bank.md) per module, out loud.
3. Do one [system design walkthrough](system-design-walkthroughs.md) and two [incident drills](incident-drills.md) against a timer.
4. Re-read [Common Misconceptions](misconceptions.md).
5. Prepare two stories from your own work: a production incident you handled and a design trade-off you made, each with numbers.
