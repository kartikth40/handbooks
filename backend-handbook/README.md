# Backend Engineering Handbook (SDE-2)

A self-contained study resource for SDE-2 backend interviews, presented as a static documentation website. It targets engineers with about 3 years of Java, Spring Boot, Kafka and MongoDB experience, with a payments/fintech focus.

## Running it

This handbook is one child of the parent hub in `../` (see [`../README.md`](../README.md)). The site is plain HTML, CSS and JavaScript with no build step. Browsers block `fetch` on `file://`, so serve the **parent** folder over HTTP:

```bash
cd handbooks
python -m http.server 8080
# hub:      http://localhost:8080
# handbook: http://localhost:8080/backend-handbook/
```

It also works unchanged on any static host. Markdown, highlight.js and Mermaid load from pinned CDN versions, so an internet connection is required.

## Layout

```
backend-handbook/
├── index.html          # app shell
├── data/manifest.js    # modules and chapters (structure, priority, published chapters)
├── assets/             # css and js
└── content/<module>/   # chapters in Markdown
```

### Adding or publishing a chapter

1. Write `content/<module-id>/<slug>.md`.
2. Add `'<module-id>/<slug>'` to the `READY` set in `data/manifest.js`.

Cross-references between chapters use relative Markdown links, for example `[Offsets](../06-kafka/offsets-delivery.md)`. The site rewrites them to routes.

Run `node tools/check-links.js` after editing content. It reports missing files, unpublished chapters and broken cross-references.

### Progress tracking

Chapter status is inferred from reading and can be overridden at any time:

- **In progress:** set after about 15 seconds of active reading.
- **Completed:** set when you scroll to the end and have spent a reasonable time on the chapter (25% of its estimated time, between 1 and 10 minutes; half that when revising). A toast offers Undo.
- **Needs revision:** set by you. Reading a revision chapter to the end again marks it completed.
- Manual changes always win: picking a status resets the reading timer for that chapter.

Change status from the status chip in the chapter header (shortcut `s`, then `1`-`4`), the coloured dot next to any chapter in the sidebar, or the card at the end of a chapter. Other shortcuts: `/` search, `[` toggle sidebar, `b` bookmark.

Callouts: `> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`, `> [!IMPORTANT]`, `> [!INTERVIEW]`, `> [!VERIFY]`.

## Priority labels

**M** Must know, **S** Should know, **A** Advanced, **W** Awareness.

## Modules and status

Chapter links are added here as each module is written.

| # | Module | Chapters | Status |
|---|---|---|---|
| 00 | Start Here | 2 | Written (2/2): [How to use](content/00-start-here/how-to-use.md), [Glossary](content/00-start-here/glossary.md) |
| 01 | Backend Fundamentals | 8 | Written (8/8) |
| 02 | Java and JVM | 11 | Written (11/11) |
| 03 | Spring Boot | 11 | Written (11/11) |
| 04 | Database Engineering (PostgreSQL, MySQL, MongoDB) | 10 | Written (10/10) |
| 05 | Redis and Caching | 5 | Written (5/5) |
| 06 | Kafka and Messaging | 9 | Written (9/9) |
| 07 | Distributed Systems | 9 | Written (9/9) |
| 08 | API Design and Security | 5 | Written (5/5) |
| 09 | Testing and Performance | 6 | Written (6/6) |
| 10 | Docker and Kubernetes | 6 | Written (6/6) |
| 11 | Observability and CI/CD | 6 | Written (6/6) |
| 12 | Interview Preparation | 8 | Written (8/8) |

## Module 01: Backend Fundamentals

| Chapter | Priority |
|---|---|
| [Client-Server and the Request Path](content/01-fundamentals/request-path.md) | M |
| [TCP/IP Essentials](content/01-fundamentals/tcp-ip.md) | M |
| [DNS and TLS](content/01-fundamentals/dns-tls.md) | M |
| [HTTP/1.1, HTTP/2 and HTTP/3](content/01-fundamentals/http-versions.md) | S |
| [REST, HTTP Methods and Status Codes](content/01-fundamentals/rest-http.md) | M |
| [API Design: Versioning, Pagination, Filtering](content/01-fundamentals/api-design.md) | M |
| [Rate Limiting Algorithms](content/01-fundamentals/rate-limiting.md) | M |
| [Synchronous vs Asynchronous Communication](content/01-fundamentals/sync-vs-async.md) | M |

## Module 02: Java and JVM

| Chapter | Priority |
|---|---|
| [JVM Architecture, Class Loading and JIT](content/02-java-jvm/jvm-architecture.md) | S |
| [Java Memory Model](content/02-java-jvm/java-memory-model.md) | M |
| [Garbage Collection and Tuning](content/02-java-jvm/garbage-collection.md) | M |
| [Collections Internals](content/02-java-jvm/collections-internals.md) | M |
| [HashMap and ConcurrentHashMap Internals](content/02-java-jvm/hashmap-internals.md) | M |
| [Threads, Synchronization, Locks and Atomics](content/02-java-jvm/threads-synchronization.md) | M |
| [Executors and Thread Pools](content/02-java-jvm/executors-thread-pools.md) | M |
| [CompletableFuture](content/02-java-jvm/completable-future.md) | M |
| [Virtual Threads (Java 21)](content/02-java-jvm/virtual-threads.md) | S |
| [Exception Handling](content/02-java-jvm/exceptions.md) | M |
| [JVM Performance and Diagnostic Tooling](content/02-java-jvm/jvm-performance.md) | S |

## Module 03: Spring Boot

| Chapter | Priority |
|---|---|
| [IoC, Dependency Injection and Bean Lifecycle](content/03-spring-boot/ioc-di-beans.md) | M |
| [Auto-Configuration and Startup Internals](content/03-spring-boot/auto-configuration.md) | M |
| [AOP and Proxies](content/03-spring-boot/aop-proxies.md) | M |
| [Spring MVC Request Lifecycle](content/03-spring-boot/mvc-lifecycle.md) | M |
| [Exception Handling and Validation](content/03-spring-boot/exceptions-validation.md) | M |
| [Spring Data JPA and Hibernate](content/03-spring-boot/jpa-hibernate.md) | M |
| [Transaction Management and Propagation](content/03-spring-boot/transactions.md) | M |
| [Spring Security](content/03-spring-boot/spring-security.md) | M |
| [Testing in Spring Boot](content/03-spring-boot/spring-testing.md) | M |
| [Spring Data MongoDB and Spring Kafka](content/03-spring-boot/spring-mongo-kafka.md) | S |
| [WebFlux and Reactive Programming](content/03-spring-boot/webflux.md) | W |

## Module 04: Database Engineering

| Chapter | Priority |
|---|---|
| [Relational Database Internals](content/04-databases/relational-internals.md) | S |
| [Indexes and B+Trees](content/04-databases/indexes-btree.md) | M |
| [Query Execution and Optimization](content/04-databases/query-optimization.md) | M |
| [ACID and Transaction Isolation](content/04-databases/acid-isolation.md) | M |
| [Locks, Deadlocks and MVCC](content/04-databases/locks-mvcc.md) | M |
| [Connection Pooling](content/04-databases/connection-pooling.md) | M |
| [Replication, Partitioning and Sharding](content/04-databases/replication-sharding.md) | M |
| [SQL vs NoSQL](content/04-databases/sql-vs-nosql.md) | M |
| [MongoDB Fundamentals and Internals](content/04-databases/mongodb.md) | M |
| [LSM Trees vs B-Trees](content/04-databases/lsm-vs-btree.md) | A |

## Module 05: Redis and Caching

| Chapter | Priority |
|---|---|
| [Redis Internals and Data Structures](content/05-redis-caching/redis-internals.md) | M |
| [Caching Strategies](content/05-redis-caching/caching-strategies.md) | M |
| [TTL, Eviction and Cache Invalidation](content/05-redis-caching/eviction-invalidation.md) | M |
| [Distributed Locks](content/05-redis-caching/distributed-locks.md) | S |
| [Persistence, Replication, Sentinel and Cluster](content/05-redis-caching/persistence-replication.md) | S |

## Module 06: Kafka and Messaging

| Chapter | Priority |
|---|---|
| [Kafka Architecture](content/06-kafka/architecture.md) | M |
| [Producers](content/06-kafka/producers.md) | M |
| [Consumers, Groups and Rebalancing](content/06-kafka/consumers-rebalancing.md) | M |
| [Offsets and Delivery Semantics](content/06-kafka/offsets-delivery.md) | M |
| [Ordering Guarantees](content/06-kafka/ordering.md) | M |
| [Retries, DLQs and Idempotent Consumers](content/06-kafka/retries-dlq-idempotency.md) | M |
| [Transactions and Exactly-Once Semantics](content/06-kafka/transactions-eos.md) | S |
| [Kafka vs RabbitMQ](content/06-kafka/kafka-vs-rabbitmq.md) | M |
| [KRaft, Log Compaction and Kafka Streams](content/06-kafka/kraft-compaction-streams.md) | A |

## Module 07: Distributed Systems

| Chapter | Priority |
|---|---|
| [CAP, PACELC and Consistency Models](content/07-distributed-systems/cap-consistency.md) | M |
| [Replication, Partitioning and Consistent Hashing](content/07-distributed-systems/replication-partitioning.md) | M |
| [Distributed Transactions: 2PC and Saga](content/07-distributed-systems/distributed-transactions.md) | M |
| [Outbox, Inbox and CDC](content/07-distributed-systems/outbox-cdc.md) | M |
| [Idempotency](content/07-distributed-systems/idempotency.md) | M |
| [Retries, Timeouts, Circuit Breakers and Bulkheads](content/07-distributed-systems/resilience-patterns.md) | M |
| [Fault Tolerance and Graceful Degradation](content/07-distributed-systems/fault-tolerance.md) | S |
| [Service Discovery, Load Balancing and API Gateway](content/07-distributed-systems/discovery-load-balancing.md) | S |
| [Consensus, Clocks and Leader Election](content/07-distributed-systems/consensus-time.md) | A |

## Module 08: API Design and Security

| Chapter | Priority |
|---|---|
| [Authentication, Authorization and Sessions vs Tokens](content/08-api-security/authn-authz.md) | M |
| [OAuth2, OIDC and JWT](content/08-api-security/oauth2-jwt.md) | M |
| [RBAC and ABAC](content/08-api-security/rbac-abac.md) | S |
| [OWASP API Security Top 10](content/08-api-security/owasp-api-top10.md) | M |
| [Secure Payment API Design](content/08-api-security/secure-payment-api.md) | M |

## Module 09: Testing and Performance

| Chapter | Priority |
|---|---|
| [Test Strategy, JUnit 5 and Mockito](content/09-testing-performance/test-strategy-junit-mockito.md) | M |
| [Integration Testing and Testcontainers](content/09-testing-performance/integration-testcontainers.md) | M |
| [Contract Testing](content/09-testing-performance/contract-testing.md) | S |
| [Latency, Throughput and Scalability](content/09-testing-performance/latency-throughput.md) | M |
| [Load and Stress Testing](content/09-testing-performance/load-testing.md) | S |
| [Profiling and Bottleneck Analysis](content/09-testing-performance/profiling-bottlenecks.md) | S |

## Module 10: Docker and Kubernetes

| Chapter | Priority |
|---|---|
| [Containers vs Virtual Machines](content/10-docker-kubernetes/containers-vs-vms.md) | S |
| [Docker: Images, Layers, Networking, Volumes, Compose](content/10-docker-kubernetes/docker.md) | S |
| [Kubernetes Architecture](content/10-docker-kubernetes/k8s-architecture.md) | S |
| [Pods, Deployments, Services and Ingress](content/10-docker-kubernetes/k8s-workloads.md) | S |
| [ConfigMaps, Secrets, Probes and JVM in Containers](content/10-docker-kubernetes/k8s-config-probes.md) | S |
| [Scaling and Rolling Deployments](content/10-docker-kubernetes/k8s-scaling-rollouts.md) | S |

## Module 11: Observability and CI/CD

| Chapter | Priority |
|---|---|
| [Logging, Metrics and Tracing](content/11-observability-cicd/three-pillars.md) | M |
| [Micrometer, Prometheus, Grafana, Alerting and SLOs](content/11-observability-cicd/prometheus-grafana-slo.md) | S |
| [OpenTelemetry](content/11-observability-cicd/opentelemetry.md) | S |
| [Health Checks and Actuator](content/11-observability-cicd/health-checks.md) | S |
| [CI/CD Pipelines](content/11-observability-cicd/cicd-pipelines.md) | S |
| [Deployment Strategies, Rollbacks and Release Safety](content/11-observability-cicd/deployment-strategies.md) | S |

## Module 12: Interview Preparation

| Chapter | Use it for |
|---|---|
| [Master Question Bank](content/12-interview-prep/master-question-bank.md) | Core questions for every module with short answers and deep-dive links |
| [Scenario-Based Questions](content/12-interview-prep/scenario-questions.md) | Cross-module "what would you do" questions |
| [Debugging and Production Incident Drills](content/12-interview-prep/incident-drills.md) | Incident response method and 12 drills |
| [Architecture Trade-off Questions](content/12-interview-prep/architecture-tradeoffs.md) | "Which would you choose" comparisons with defaults |
| [Common Misconceptions](content/12-interview-prep/misconceptions.md) | Confident-but-wrong statements to avoid |
| [System Design Walkthroughs](content/12-interview-prep/system-design-walkthroughs.md) | Payment gateway, wallet and ledger, notifications, rate limiter, URL shortener |
| [Revision Checklists](content/12-interview-prep/revision-checklists.md) | Per-module last-week checklists |
| [Final SDE-2 Readiness Checklist](content/12-interview-prep/readiness-checklist.md) | Self-assessment before interviews |

The full chapter list with priorities and time estimates is in [`data/manifest.js`](data/manifest.js).

## Recommended study sequence

01 → 02 → 04 → 03 → 05 → 06 → 07 → 08 → 09 → 10 → 11 → 12. See [How to use](content/00-start-here/how-to-use.md) for the reasoning and a 10-week plan.
