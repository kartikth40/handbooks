# Common Misconceptions

These are statements candidates often make confidently in interviews that are wrong or only partly true. Interviewers listen for them. Each entry gives the misconception, what's actually true, and where the handbook covers it.

## Fundamentals

| Misconception | Reality | Chapter |
|---|---|---|
| "PUT is for updates and POST is for creates." | The difference is idempotency and who chooses the URI. PUT replaces the resource at a known URI and is idempotent; POST is not idempotent and can do creates or actions | [REST, HTTP Methods and Status Codes](../01-fundamentals/rest-http.md) |
| "HTTP/2 solved head-of-line blocking." | It removed HTTP-level HOL blocking; TCP-level HOL blocking remains. HTTP/3 over QUIC addresses that | [HTTP/1.1, HTTP/2 and HTTP/3](../01-fundamentals/http-versions.md) |
| "TLS encryption makes the API secure." | TLS protects data in transit. Authentication, authorization, input validation and abuse protection are separate problems | [DNS and TLS](../01-fundamentals/dns-tls.md) |
| "A 200 response means success." | Many APIs return business failures in the body, and async APIs return 202 for accepted-but-not-done. Monitor business outcomes too | [REST, HTTP Methods and Status Codes](../01-fundamentals/rest-http.md) |
| "Rate limiting by IP is enough." | NAT and proxies share IPs; attackers rotate IPs. Limit per API key, user or merchant, with IP limits as a coarse layer | [Rate Limiting Algorithms](../01-fundamentals/rate-limiting.md) |
| "Async is always faster." | Async improves decoupling and throughput, but adds end-to-end latency, ordering and duplicate concerns | [Synchronous vs Asynchronous Communication](../01-fundamentals/sync-vs-async.md) |

## Java and JVM

| Misconception | Reality | Chapter |
|---|---|---|
| "`volatile` makes `count++` thread-safe." | It provides visibility and ordering, not atomicity of read-modify-write | [Java Memory Model](../02-java-jvm/java-memory-model.md) |
| "ConcurrentHashMap makes my code thread-safe." | Individual operations are atomic; check-then-act sequences aren't. Use `compute`, `merge`, `putIfAbsent` | [HashMap and ConcurrentHashMap Internals](../02-java-jvm/hashmap-internals.md) |
| "HashMap lookups are always O(1)." | Average O(1). With many collisions, a treeified bucket gives O(log n) when keys are `Comparable`; non-comparable keys with equal hashes can still degrade toward O(n), and before Java 8 colliding buckets were always linked lists (O(n)) | [HashMap and ConcurrentHashMap Internals](../02-java-jvm/hashmap-internals.md) |
| "Virtual threads make code faster." | They make blocking I/O concurrency cheap. CPU-bound work and per-request latency don't improve, and downstream limits still apply | [Virtual Threads (Java 21)](../02-java-jvm/virtual-threads.md) |
| "Calling `System.gc()` or setting a huge heap fixes memory problems." | Bigger heaps can mean longer pauses and hide leaks. Find the allocation or retention cause | [Garbage Collection and Tuning](../02-java-jvm/garbage-collection.md) |
| "ZGC is always better than G1." | ZGC lowers pause times but uses more CPU and memory headroom. G1 is a good default for most services | [Garbage Collection and Tuning](../02-java-jvm/garbage-collection.md) |
| "`parallelStream()` speeds things up." | It uses the shared common pool, has splitting overhead and is harmful for blocking work on servers | [Executors and Thread Pools](../02-java-jvm/executors-thread-pools.md) |
| "`ThreadPoolExecutor` grows to max threads before queueing." | It queues first after reaching core size, and only grows to max when the queue is full. With an unbounded queue, it never grows | [Executors and Thread Pools](../02-java-jvm/executors-thread-pools.md) |
| "`finally` always runs." | Not if the JVM halts (`System.exit`, kill -9, crash) | [Exception Handling](../02-java-jvm/exceptions.md) |

## Spring Boot

| Misconception | Reality | Chapter |
|---|---|---|
| "`@Transactional` on any method works." | Proxy-based: self-invocation, private methods and non-Spring objects bypass it | [Transaction Management and Propagation](../03-spring-boot/transactions.md) |
| "`@Transactional` rolls back on any exception." | By default only on unchecked exceptions and errors | [Transaction Management and Propagation](../03-spring-boot/transactions.md) |
| "`@Transactional(readOnly = true)` prevents writes." | It's a hint (flush mode, driver/database read-only optimizations). Behavior depends on the stack | [Transaction Management and Propagation](../03-spring-boot/transactions.md) |
| "Spring beans are thread-safe." | Singletons are shared across threads; mutable state in them is a bug | [IoC, Dependency Injection and Bean Lifecycle](../03-spring-boot/ioc-di-beans.md) |
| "`FetchType.LAZY` everywhere solves performance." | Lazy loading causes N+1 queries and `LazyInitializationException`. Plan fetches per use case | [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md) |
| "`save()` executes an INSERT immediately." | The persistence context flushes later (commit or before queries). `save` on a detached entity with an ID merges | [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md) |
| "WebFlux is faster than MVC." | It handles more concurrent I/O with fewer threads. Individual requests aren't faster, and blocking calls ruin it | [WebFlux and Reactive Programming](../03-spring-boot/webflux.md) |

## Databases

| Misconception | Reality | Chapter |
|---|---|---|
| "Repeatable read is the same in PostgreSQL and MySQL." | PostgreSQL uses snapshot isolation (no phantoms, write skew possible, serialization errors on conflicts); InnoDB uses snapshots for plain reads and next-key locks for locking reads | [ACID and Transaction Isolation](../04-databases/acid-isolation.md) |
| "Serializable means transactions run one at a time." | It means the outcome equals some serial order. PostgreSQL uses SSI and aborts conflicting transactions, which you must retry | [ACID and Transaction Isolation](../04-databases/acid-isolation.md) |
| "More indexes make the database faster." | Each index slows writes, uses memory and storage. Index for actual query patterns | [Indexes and B+Trees](../04-databases/indexes-btree.md) |
| "An index on each column covers multi-column queries." | Composite indexes in the right column order (equality first, then range/sort) usually beat separate single-column indexes | [Indexes and B+Trees](../04-databases/indexes-btree.md) |
| "A bigger connection pool gives more throughput." | Beyond a small number per DB core, more connections add contention and latency | [Connection Pooling](../04-databases/connection-pooling.md) |
| "NoSQL means no schema and no transactions." | The schema lives in the application; MongoDB has multi-document ACID transactions and schema validation | [MongoDB Fundamentals and Internals](../04-databases/mongodb.md) |
| "Read replicas are always consistent with the primary." | Replication is usually asynchronous; replicas lag | [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md) |

## Redis and caching

| Misconception | Reality | Chapter |
|---|---|---|
| "Redis is single-threaded, so it's slow." | In-memory with an event loop, it handles very high throughput; the single command thread means slow commands block everyone | [Redis Internals](../05-redis-caching/redis-internals.md) |
| "Redis persistence means no data loss." | RDB loses writes since the last snapshot; AOF `everysec` up to about a second; async replication can lose writes on failover | [Persistence, Replication, Sentinel and Cluster](../05-redis-caching/persistence-replication.md) |
| "A Redis lock guarantees mutual exclusion." | Pauses, clock issues and failover can produce two holders. Use fencing tokens or DB constraints for correctness | [Distributed Locks](../05-redis-caching/distributed-locks.md) |
| "Update the cache on write to keep it fresh." | Concurrent updates can leave stale values; delete-on-write (after commit) is safer | [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md) |
| "Caching always reduces load." | Low hit ratios, stampedes and invalidation storms can increase load and complexity | [Caching Strategies](../05-redis-caching/caching-strategies.md) |

## Kafka

| Misconception | Reality | Chapter |
|---|---|---|
| "Kafka guarantees ordering." | Only within a partition, for records sent in order by a producer | [Ordering Guarantees](../06-kafka/ordering.md) |
| "Exactly-once means my DB write happens once." | Kafka EOS covers Kafka reads and writes in a transaction. External side effects need idempotency or outbox | [Transactions and Exactly-Once](../06-kafka/transactions-eos.md) |
| "`acks=all` alone prevents data loss." | Needs `min.insync.replicas` ≥ 2 with replication factor ≥ 3, and unclean leader election disabled | [Producers](../06-kafka/producers.md) |
| "More consumers means faster consumption." | Parallelism is capped by partitions in a group; extra consumers sit idle | [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md) |
| "Messages are deleted after they're consumed." | Retention is time- or size-based (or compaction), independent of consumption | [Kafka Architecture](../06-kafka/architecture.md) |
| "Adding partitions is harmless." | It changes key-to-partition mapping for new records, breaking per-key ordering across the change | [Ordering Guarantees](../06-kafka/ordering.md) |

## Distributed systems

| Misconception | Reality | Chapter |
|---|---|---|
| "CAP means pick two of three." | Partitions happen anyway; the choice is between consistency and availability during a partition | [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md) |
| "A timeout means the request failed." | The outcome is unknown; it might have succeeded | [Fault Tolerance and Failure Modes](../07-distributed-systems/fault-tolerance.md) |
| "Retries make systems more reliable." | Unbounded or layered retries cause retry storms and duplicates | [Resilience Patterns](../07-distributed-systems/resilience-patterns.md) |
| "Sagas give you ACID across services." | They give eventual consistency with compensation; isolation is lost (other transactions see intermediate states) | [Distributed Transactions: 2PC and Sagas](../07-distributed-systems/distributed-transactions.md) |
| "Timestamps order events across servers." | Clock skew breaks that; use sequences, logical clocks or a single writer | [Consensus, Leader Election and Time](../07-distributed-systems/consensus-time.md) |
| "Idempotency keys alone make an API idempotent." | You also need atomic storage with the result, payload matching and handling of concurrent in-flight duplicates | [Idempotency](../07-distributed-systems/idempotency.md) |

## Security

| Misconception | Reality | Chapter |
|---|---|---|
| "JWTs are encrypted." | Signed JWTs (JWS) are only base64url-encoded; anyone can read the claims | [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md) |
| "OAuth 2.0 is an authentication protocol." | It's for delegated authorization; OIDC adds authentication on top | [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md) |
| "Logging out invalidates the JWT." | Not without a denylist or short expiry; the token stays valid until `exp` | [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md) |
| "UUIDs in URLs prevent unauthorized access." | They make guessing harder but IDs leak; authorization checks are still required | [OWASP API Security Top 10](../08-api-security/owasp-api-top10.md) |
| "Kubernetes Secrets are encrypted." | Base64 encoded; encryption at rest must be configured | [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md) |

## Testing, performance and operations

| Misconception | Reality | Chapter |
|---|---|---|
| "High code coverage means good tests." | Coverage shows what ran, not what's asserted | [Test Strategy, JUnit 5 and Mockito](../09-testing-performance/test-strategy-junit-mockito.md) |
| "H2 is good enough for repository tests." | Dialect, locking and isolation differ from production databases | [Integration Testing with Testcontainers](../09-testing-performance/integration-testcontainers.md) |
| "Average latency is a good SLI." | Averages hide the tail; use percentiles or threshold ratios | [Latency, Throughput and Percentiles](../09-testing-performance/latency-throughput.md) |
| "You can average p99 across pods." | Percentiles don't average; merge histograms | [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md) |
| "Liveness probes should check dependencies." | That causes restart storms when a dependency fails | [Health Checks and Actuator](../11-observability-cicd/health-checks.md) |
| "Rolling updates are zero risk." | They prove pods start, not that the change is correct | [Deployment Strategies, Rollbacks and Release Safety](../11-observability-cicd/deployment-strategies.md) |
| "Containers are as isolated as VMs." | They share the host kernel | [Containers vs Virtual Machines](../10-docker-kubernetes/containers-vs-vms.md) |
| "CPU limits are harmless." | CFS throttling causes latency spikes, especially for multithreaded JVMs | [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md) |
