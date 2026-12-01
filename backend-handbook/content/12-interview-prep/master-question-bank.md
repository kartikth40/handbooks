# Master Question Bank

This is the full set of core interview questions, grouped by module. Each answer is the short version you'd give in the first 30–60 seconds of an interview. The **Deep dive** link goes to the chapter with internals, edge cases and follow-ups.

How to use it:

1. Read the question and answer it **out loud** before opening the answer.
2. Compare. If you missed the mechanism (not just the wording), mark the chapter **Needs revision**.
3. Expect a follow-up on every answer: "why?", "what breaks?", "how would you measure it?". The deep-dive chapters cover those.

Priority markers: **[M]** must know, **[S]** should know, **[G]** good to know.

## Module 01: Backend Fundamentals

<details>
<summary>[M] What happens when a client calls <code>POST /payments</code> on your service?</summary>

DNS resolves the host. The client opens a TCP connection (or reuses a pooled one), performs a TLS handshake, and sends the HTTP request. It passes a CDN or WAF, a load balancer, often an API gateway (authentication, rate limiting), and the Kubernetes ingress/Service to a pod. Tomcat accepts the connection, a worker thread runs the filter chain and `DispatcherServlet`, the controller calls services that hit the database, cache and Kafka, and the response travels back. Each hop adds latency and a failure mode with its own timeout.

**Deep dive:** [Client-Server and the Request Path](../01-fundamentals/request-path.md)
</details>

<details>
<summary>[M] Which HTTP methods are idempotent, and why does it matter?</summary>

GET, HEAD, PUT, DELETE and OPTIONS are idempotent by specification: repeating them leaves the same server state. POST and PATCH aren't. It matters because clients, proxies and retry libraries retry on timeouts. For non-idempotent operations like creating a payment, the server needs an idempotency key to make retries safe.

**Deep dive:** [REST, HTTP Methods and Status Codes](../01-fundamentals/rest-http.md), [Idempotency](../07-distributed-systems/idempotency.md)
</details>

<details>
<summary>[M] 401 vs 403, 409 vs 422, 502 vs 503 vs 504?</summary>

401: not authenticated (missing or invalid credentials). 403: authenticated but not allowed. 409: conflicts with current state (duplicate, version mismatch). 422: well-formed but semantically invalid. 502: the gateway got an invalid response from upstream. 503: service unavailable (overloaded, no healthy backends). 504: the gateway timed out waiting for upstream.

**Deep dive:** [REST, HTTP Methods and Status Codes](../01-fundamentals/rest-http.md)
</details>

<details>
<summary>[S] What did HTTP/2 and HTTP/3 change?</summary>

HTTP/2 multiplexes many streams over one TCP connection with binary framing and HPACK header compression, removing HTTP-level head-of-line blocking. TCP-level head-of-line blocking remains: one lost packet stalls all streams. HTTP/3 runs over QUIC (UDP), with per-stream loss recovery, TLS 1.3 built in, faster connection setup and connection migration.

**Deep dive:** [HTTP/1.1, HTTP/2 and HTTP/3](../01-fundamentals/http-versions.md)
</details>

<details>
<summary>[S] What is TIME_WAIT and when does it cause problems?</summary>

The side that closes a TCP connection first stays in TIME_WAIT for 2×MSL so delayed packets don't corrupt a new connection with the same 4-tuple. Services that open and close many short outbound connections can exhaust ephemeral ports. The fix is connection pooling and keep-alive, not kernel hacks.

**Deep dive:** [TCP/IP Essentials](../01-fundamentals/tcp-ip.md)
</details>

<details>
<summary>[S] What does a TLS handshake do, and what is mTLS?</summary>

The client and server agree on a cipher suite, the server proves its identity with a certificate chain to a trusted CA, and both derive session keys with ephemeral key exchange (forward secrecy). TLS 1.3 needs one round trip. mTLS additionally requires the client to present a certificate, used for service-to-service and partner/bank integrations.

**Deep dive:** [DNS and TLS](../01-fundamentals/dns-tls.md)
</details>

<details>
<summary>[M] Compare token bucket, leaky bucket, fixed window and sliding window rate limiting.</summary>

Token bucket allows bursts up to the bucket size with a sustained refill rate. Leaky bucket smooths output to a constant rate. Fixed window is simple but allows up to 2× the limit at window boundaries. Sliding window log is exact but memory-heavy; sliding window counter approximates it cheaply. Distributed limits usually live in Redis with atomic Lua scripts.

**Deep dive:** [Rate Limiting Algorithms](../01-fundamentals/rate-limiting.md)
</details>

<details>
<summary>[M] Offset vs cursor pagination?</summary>

Offset pagination (`LIMIT 20 OFFSET 10000`) is simple and allows jumping to a page, but gets slower with depth (the database reads and discards the skipped rows) and shows duplicates or gaps when data changes. Cursor (keyset) pagination uses an opaque token encoding the last seen sort key (`WHERE (created_at, id) < (?, ?)`), using the index directly with stable results. Use cursors for large or changing datasets like transaction histories.

**Deep dive:** [API Design: Versioning, Pagination, Filtering](../01-fundamentals/api-design.md)
</details>

<details>
<summary>[M] When should communication be synchronous vs asynchronous?</summary>

Synchronous when the caller needs the result to continue and the latency budget allows it (authorize a payment). Asynchronous when work can complete later, must survive the callee being down, or fans out to many consumers (notifications, ledger updates, analytics). Async adds eventual consistency, ordering and duplicate handling, and harder debugging.

**Deep dive:** [Synchronous vs Asynchronous Communication](../01-fundamentals/sync-vs-async.md)
</details>

## Module 02: Java and JVM

<details>
<summary>[M] How does HashMap work internally?</summary>

An array of buckets indexed by `(n - 1) & (h ^ (h >>> 16))`. Collisions form a linked list, converted to a red-black tree when a bucket exceeds 8 entries and the table has at least 64 buckets. It resizes (doubles) when size exceeds capacity × load factor (0.75), splitting each bucket into two. Keys need consistent `equals` and `hashCode` and shouldn't be mutated while in the map.

**Deep dive:** [HashMap and ConcurrentHashMap Internals](../02-java-jvm/hashmap-internals.md)
</details>

<details>
<summary>[M] How is ConcurrentHashMap thread-safe without locking the whole map?</summary>

In Java 8+, it uses CAS to insert into empty bins and synchronizes on the first node of a bin for updates, so contention is per bin. Reads are lock-free via volatile reads. Resizing is cooperative across threads. Compound operations should use `compute`, `merge` or `putIfAbsent` rather than get-then-put.

**Deep dive:** [HashMap and ConcurrentHashMap Internals](../02-java-jvm/hashmap-internals.md)
</details>

<details>
<summary>[M] What does <code>volatile</code> guarantee, and what doesn't it?</summary>

Visibility and ordering: a write to a volatile field happens-before every subsequent read of it, so readers see the latest value and the writes before it. It doesn't make compound actions like `count++` atomic. Use `AtomicLong`, `LongAdder` or locks for that.

**Deep dive:** [Java Memory Model](../02-java-jvm/java-memory-model.md)
</details>

<details>
<summary>[M] synchronized vs ReentrantLock?</summary>

Both give mutual exclusion and memory visibility. `ReentrantLock` adds `tryLock` with timeout, interruptible locking, optional fairness and multiple `Condition`s, but must be released in `finally`. `synchronized` is simpler and released automatically. Since JDK 24, virtual threads no longer pin their carrier inside `synchronized` (JEP 491); on Java 21 they do.

**Deep dive:** [Threads, Synchronization, Locks and Atomics](../02-java-jvm/threads-synchronization.md), [Virtual Threads](../02-java-jvm/virtual-threads.md)
</details>

<details>
<summary>[M] How do you size a thread pool, and what happens when it's full?</summary>

CPU-bound: about the number of cores. I/O-bound: cores × (1 + wait time / compute time), validated by load testing and capped by downstream limits such as the DB pool. `ThreadPoolExecutor` grows to core size, then queues, then grows to max size only when the queue is full, then applies the rejection policy. Use bounded queues and an explicit policy; unbounded queues hide overload until memory runs out.

**Deep dive:** [Executors and Thread Pools](../02-java-jvm/executors-thread-pools.md)
</details>

<details>
<summary>[M] What are virtual threads good and bad for?</summary>

They're cheap JVM-managed threads that unmount from carrier threads when they block on I/O, so thread-per-request code scales to many concurrent blocking calls. They don't speed up CPU-bound work, and the real limit becomes downstream resources (connection pools), so use semaphores. Pinning on `synchronized` (before JDK 24) and native calls, and heavy `ThreadLocal` use, are the pitfalls. Don't pool them.

**Deep dive:** [Virtual Threads (Java 21)](../02-java-jvm/virtual-threads.md)
</details>

<details>
<summary>[M] How does garbage collection work, and which collector would you choose?</summary>

Generational collectors exploit the observation that most objects die young: allocate in the young generation, copy survivors, and promote long-lived objects. G1 (default) splits the heap into regions and targets a pause goal. ZGC (generational mode from JDK 21 with a flag, the only mode from JDK 24) does almost all work concurrently with sub-millisecond pauses, at some throughput and memory cost. Choose G1 for most services, ZGC for strict tail-latency needs with larger heaps, Parallel for batch throughput.

**Deep dive:** [Garbage Collection and Tuning](../02-java-jvm/garbage-collection.md)
</details>

<details>
<summary>[S] How does class loading and JIT compilation work?</summary>

Class loaders follow parent delegation (bootstrap, platform, application) to load, link (verify, prepare, resolve) and initialize classes. Code starts interpreted. Hot methods are compiled by C1 and then C2 (tiered compilation) using profiling data for inlining, escape analysis and speculative optimizations, with deoptimization if assumptions break. That's why services need warm-up.

**Deep dive:** [JVM Architecture, Class Loading and JIT](../02-java-jvm/jvm-architecture.md)
</details>

<details>
<summary>[S] How would you investigate high CPU or a memory leak in a Java service?</summary>

High CPU: find the hot threads (`top -H`, `jcmd Thread.print`) or better, take an async-profiler or JFR CPU profile and read the flame graph. Check GC CPU first. Memory leak: watch heap after GC trending up, take heap dumps and compare dominators in Eclipse MAT. Typical culprits are unbounded caches, static collections, ThreadLocals and listeners.

**Deep dive:** [JVM Performance and Diagnostic Tooling](../02-java-jvm/jvm-performance.md)
</details>

<details>
<summary>[S] thenApply vs thenCompose, and which executor runs the callbacks?</summary>

`thenApply` maps the result synchronously; `thenCompose` flat-maps to another `CompletableFuture`. Non-async callbacks run on the thread that completed the previous stage (or the caller if already complete). `*Async` variants without an executor use the common ForkJoinPool, which you shouldn't use for blocking I/O; pass a dedicated executor and add timeouts with `orTimeout`.

**Deep dive:** [CompletableFuture](../02-java-jvm/completable-future.md)
</details>

<details>
<summary>[S] Checked vs unchecked exceptions, and how should a service handle them?</summary>

Checked exceptions must be declared or caught; unchecked (`RuntimeException`) needn't be. Modern Spring code mostly uses unchecked exceptions, translates low-level exceptions to domain ones at boundaries with the cause preserved, logs once where handled, and maps them to HTTP responses centrally.

**Deep dive:** [Exception Handling](../02-java-jvm/exceptions.md)
</details>

## Module 03: Spring Boot

<details>
<summary>[M] How does dependency injection work in Spring and why constructor injection?</summary>

The container reads bean definitions (component scanning, `@Bean` methods, auto-configuration), instantiates beans, resolves dependencies by type (qualifiers for ambiguity) and manages their lifecycle. Constructor injection makes dependencies explicit and final, allows testing without Spring, and fails fast on missing beans. Circular dependencies become visible as a design smell.

**Deep dive:** [IoC, Dependency Injection and Bean Lifecycle](../03-spring-boot/ioc-di-beans.md)
</details>

<details>
<summary>[M] How does auto-configuration work?</summary>

Spring Boot loads candidate configuration classes listed in `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`. Each is guarded by conditions (`@ConditionalOnClass`, `@ConditionalOnMissingBean`, `@ConditionalOnProperty`), so it only applies when the library is present and you haven't defined your own bean. `--debug` or the `conditions` actuator endpoint shows the evaluation report.

**Deep dive:** [Auto-Configuration and Startup Internals](../03-spring-boot/auto-configuration.md)
</details>

<details>
<summary>[M] Why does <code>@Transactional</code> sometimes not work?</summary>

It's applied through a proxy, so it doesn't work on self-invocation (calling another method of the same bean), on private methods, or on objects not managed by Spring. By default it rolls back only on unchecked exceptions and errors, not checked ones. Catching an exception inside the method also prevents rollback.

**Deep dive:** [Transaction Management and Propagation](../03-spring-boot/transactions.md), [AOP and Proxies](../03-spring-boot/aop-proxies.md)
</details>

<details>
<summary>[M] REQUIRED vs REQUIRES_NEW vs NESTED?</summary>

REQUIRED joins the current transaction or starts one, so an inner failure marks the whole transaction rollback-only. REQUIRES_NEW suspends the outer one and runs independently on a separate connection (useful for audit logs that must persist, but beware pool exhaustion). NESTED uses a savepoint inside the same transaction, so the inner part can roll back alone; it needs JDBC savepoint support (not JPA).

**Deep dive:** [Transaction Management and Propagation](../03-spring-boot/transactions.md)
</details>

<details>
<summary>[M] What is the N+1 problem in JPA and how do you fix it?</summary>

Loading N parents then lazily loading a child collection for each issues 1 + N queries. Fix with fetch joins or `@EntityGraph` for the specific use case, `@BatchSize`/`default_batch_fetch_size` to load in batches, or DTO projections. Detect it with SQL logging or Hibernate statistics in tests.

**Deep dive:** [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)
</details>

<details>
<summary>[M] Walk through the Spring MVC request lifecycle.</summary>

Servlet filters (including Spring Security's filter chain) run first, then `DispatcherServlet` finds the handler via `HandlerMapping`, runs interceptors' `preHandle`, resolves arguments (message converters for `@RequestBody`, validation), invokes the controller, converts the return value, runs `postHandle`/`afterCompletion`, and routes exceptions to `@ControllerAdvice` handlers.

**Deep dive:** [Spring MVC Request Lifecycle](../03-spring-boot/mvc-lifecycle.md)
</details>

<details>
<summary>[M] How does Spring Security authenticate a JWT request?</summary>

The `SecurityFilterChain` includes a bearer token filter that extracts the token, a `JwtDecoder` that validates signature (using the issuer's JWKS), expiry, issuer and audience, and a converter that maps claims to authorities. The resulting `Authentication` goes in the `SecurityContext`, and authorization rules (`authorizeHttpRequests`, `@PreAuthorize`) are evaluated.

**Deep dive:** [Spring Security](../03-spring-boot/spring-security.md), [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
</details>

<details>
<summary>[S] When would you use WebFlux instead of MVC?</summary>

For high-concurrency I/O-bound workloads end to end non-blocking (gateways, streaming, many slow downstream calls) where a team is comfortable with reactive programming. With Java 21 virtual threads, MVC covers most of these cases with simpler code. Never block on an event-loop thread.

**Deep dive:** [WebFlux and Reactive Programming](../03-spring-boot/webflux.md)
</details>

<details>
<summary>[S] How does Spring Kafka handle errors in a listener?</summary>

`DefaultErrorHandler` retries the record in memory with a back-off (default 9 retries with no delay, so 10 attempts), seeking back so later records aren't processed out of order, then calls a recoverer such as `DeadLetterPublishingRecoverer`. Some exceptions (deserialization, conversion) are not retried. For non-blocking retries, use `@RetryableTopic` with retry topics.

**Deep dive:** [Spring Data MongoDB and Spring Kafka](../03-spring-boot/spring-mongo-kafka.md), [Retries, DLQ and Idempotency](../06-kafka/retries-dlq-idempotency.md)
</details>

<details>
<summary>[S] @SpringBootTest vs slice tests?</summary>

`@SpringBootTest` starts the full context: slow, used for integration tests. Slice tests (`@WebMvcTest`, `@DataJpaTest`, `@JsonTest`) load only one layer. Context caching across tests matters: avoid unnecessary `@MockitoBean`/`@DirtiesContext` variations that force new contexts.

**Deep dive:** [Testing in Spring Boot](../03-spring-boot/spring-testing.md)
</details>

## Module 04: Databases

<details>
<summary>[M] Explain the isolation levels and the anomalies they prevent.</summary>

Read uncommitted allows dirty reads. Read committed prevents dirty reads but allows non-repeatable reads and phantoms. Repeatable read prevents non-repeatable reads; in PostgreSQL it's snapshot isolation (no phantoms, but write skew possible), and in MySQL InnoDB it uses consistent snapshots plus next-key locks for locking reads. Serializable prevents all anomalies, via SSI in PostgreSQL (retry on serialization failure) or locking in MySQL. Defaults: PostgreSQL read committed, MySQL repeatable read.

**Deep dive:** [ACID and Transaction Isolation](../04-databases/acid-isolation.md)
</details>

<details>
<summary>[M] How does MVCC work?</summary>

Writers create new row versions instead of overwriting in place, and readers see a consistent snapshot based on transaction visibility rules, so readers don't block writers. PostgreSQL stores versions in the table (cleaned up by VACUUM); InnoDB keeps undo logs to reconstruct older versions (purged later). Long-running transactions keep old versions alive and cause bloat.

**Deep dive:** [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)
</details>

<details>
<summary>[M] How does a B+tree index work and when isn't it used?</summary>

Sorted keys in a balanced tree with high fan-out, so lookups take 3–4 page reads even for very large tables; leaves are linked for range scans. Composite indexes follow the leftmost prefix rule. The planner skips an index for low-selectivity predicates, functions on the column, leading wildcards, implicit type conversions, or when statistics say a sequential scan is cheaper.

**Deep dive:** [Indexes and B+Trees](../04-databases/indexes-btree.md)
</details>

<details>
<summary>[M] How do you debug a slow query?</summary>

Get the actual plan with `EXPLAIN (ANALYZE, BUFFERS)` in PostgreSQL or `EXPLAIN ANALYZE` in MySQL. Look for sequential scans on large tables, bad row estimates (stale statistics), expensive sorts, nested loops over many rows and lock waits. Fix with the right composite index, rewritten queries, updated statistics or keyset pagination. Find candidates with `pg_stat_statements` or the slow query log.

**Deep dive:** [Query Execution and Optimization](../04-databases/query-optimization.md)
</details>

<details>
<summary>[M] Optimistic vs pessimistic locking?</summary>

Pessimistic locking (`SELECT ... FOR UPDATE`) blocks other writers for the duration of the transaction: good for high contention on hot rows like wallet balances. Optimistic locking uses a version column and fails the update if the version changed (`@Version` in JPA), with a retry: good for low contention and long user think-time.

**Deep dive:** [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)
</details>

<details>
<summary>[M] How should you size a HikariCP pool?</summary>

Smaller than people expect: the database can only run a limited number of queries in parallel (roughly a few per core). Start with about 10, measure pool wait time and DB CPU, and remember total connections = pool size × instances must stay below the database's limit. Set `connectionTimeout` low so overload fails fast.

**Deep dive:** [Connection Pooling](../04-databases/connection-pooling.md)
</details>

<details>
<summary>[S] What's the WAL and why does it matter?</summary>

The write-ahead log records changes before data pages are flushed, so commits only need a sequential log flush to be durable, and crash recovery replays the log. It's also the basis of replication, point-in-time recovery and change data capture.

**Deep dive:** [Relational Database Internals](../04-databases/relational-internals.md)
</details>

<details>
<summary>[S] Replication lag: what problems does it cause and how do you handle them?</summary>

Reads from replicas can be stale: a user creates a payment and doesn't see it. Mitigations: read-your-writes by routing a user's reads to the primary for a short time after a write, or reading critical data from the primary, or waiting for the replica to reach a position. Monitor lag and remove lagging replicas from rotation.

**Deep dive:** [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md)
</details>

<details>
<summary>[S] How do you choose a shard key?</summary>

High cardinality, even distribution of data and traffic, and present in most queries so they hit one shard. Avoid monotonically increasing keys with range sharding (hot last shard). For payments, merchant ID or user ID with hashing, while watching for very large merchants (hot shards).

**Deep dive:** [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md)
</details>

<details>
<summary>[S] When would you choose MongoDB over PostgreSQL?</summary>

When data is naturally document-shaped and accessed as a whole, the schema varies or evolves quickly, and you need built-in horizontal scaling. PostgreSQL is better when you need multi-entity transactions, joins and strict constraints, which is why ledgers usually live in a relational database. MongoDB supports multi-document transactions, but designs that rely on them heavily fit a relational store better.

**Deep dive:** [SQL vs NoSQL](../04-databases/sql-vs-nosql.md), [MongoDB Fundamentals and Internals](../04-databases/mongodb.md)
</details>

<details>
<summary>[S] What do MongoDB write concern and read concern control?</summary>

Write concern sets how many replica set members must acknowledge a write (`w: "majority"` is the default since 5.0 for most deployments), trading latency for durability across failover. Read concern sets the consistency of data read (`local`, `majority`, `linearizable`, `snapshot`). Combine majority reads and writes with causal sessions for read-your-writes.

**Deep dive:** [MongoDB Fundamentals and Internals](../04-databases/mongodb.md)
</details>

<details>
<summary>[G] LSM tree vs B-tree?</summary>

LSM trees buffer writes in memory and flush sorted immutable files, merged by compaction: high write throughput, but reads may check several levels (bloom filters help) and compaction adds write amplification. B-trees update in place: predictable reads, more random write I/O. Cassandra and RocksDB use LSM; PostgreSQL, InnoDB and WiredTiger by default use B-trees.

**Deep dive:** [LSM Trees vs B-Trees](../04-databases/lsm-vs-btree.md)
</details>

## Module 05: Redis and Caching

<details>
<summary>[M] Why is Redis fast even though command execution is single-threaded?</summary>

Data is in memory, data structures are efficient, the event loop uses I/O multiplexing (epoll), and a single thread avoids lock overhead. Since Redis 6, I/O threads can handle socket reads and writes. The consequence: one slow command (`KEYS *`, a huge `HGETALL`, a heavy Lua script) blocks everyone.

**Deep dive:** [Redis Internals](../05-redis-caching/redis-internals.md)
</details>

<details>
<summary>[M] Cache-aside vs write-through vs write-behind?</summary>

Cache-aside: the app reads from the cache, on a miss loads from the DB and populates the cache, and on writes updates the DB then deletes the cache entry. Write-through: writes go through the cache to the DB synchronously. Write-behind: writes go to the cache and are flushed to the DB asynchronously (fast, risk of loss). Cache-aside is the most common.

**Deep dive:** [Caching Strategies](../05-redis-caching/caching-strategies.md)
</details>

<details>
<summary>[M] What are cache stampede, penetration and avalanche, and their fixes?</summary>

Stampede: a hot key expires and many requests rebuild it at once; fix with request coalescing or a lock, early probabilistic refresh, or stale-while-revalidate. Penetration: requests for non-existent keys always hit the DB; cache negative results and use bloom filters. Avalanche: many keys expire together or the cache fails; add TTL jitter, redundancy and circuit breakers.

**Deep dive:** [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md)
</details>

<details>
<summary>[M] Why delete the cache entry instead of updating it on writes?</summary>

Concurrent writers can apply cache updates in a different order from DB commits, leaving a stale value indefinitely. Deleting means the next read loads the committed value. A small race remains (a slow reader writes an old value after the delete), mitigated by TTLs, delayed double delete or CDC-driven invalidation.

**Deep dive:** [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md)
</details>

<details>
<summary>[S] RDB vs AOF?</summary>

RDB takes point-in-time snapshots via fork: compact, fast restarts, but loses writes since the last snapshot. AOF logs every write, with `appendfsync everysec` losing at most about a second, larger files and rewrite overhead. Production often uses both. Redis replication is asynchronous, so a failover can lose acknowledged writes.

**Deep dive:** [Persistence, Replication, Sentinel and Cluster](../05-redis-caching/persistence-replication.md)
</details>

<details>
<summary>[M] How do you implement a distributed lock with Redis, and what's wrong with it?</summary>

`SET key token NX PX 30000`, then release with a Lua script that deletes only if the token matches. Problems: a GC pause or slow process can outlive the lease so two holders act at once, and async replication can lose the lock on failover. For correctness, the protected resource must check a fencing token (or a DB constraint/version). Use Redis locks for efficiency, not as the only correctness guarantee.

**Deep dive:** [Distributed Locks](../05-redis-caching/distributed-locks.md)
</details>

## Module 06: Kafka

<details>
<summary>[M] Explain Kafka's architecture.</summary>

Topics are split into partitions, each an append-only, ordered log replicated across brokers with one leader and followers. Producers write to leaders; consumers in a group split partitions among themselves and track offsets. The in-sync replica set and `acks` decide durability. Modern clusters use KRaft controllers for metadata instead of ZooKeeper.

**Deep dive:** [Kafka Architecture](../06-kafka/architecture.md)
</details>

<details>
<summary>[M] How does Kafka guarantee ordering?</summary>

Only within a partition. Records with the same key go to the same partition (as long as the partition count doesn't change), so use the entity ID (payment ID, account ID) as the key. With idempotent producers, retries don't reorder. On the consumer side, parallel processing within a partition or async retries can break ordering.

**Deep dive:** [Ordering Guarantees](../06-kafka/ordering.md)
</details>

<details>
<summary>[M] At-most-once, at-least-once, exactly-once: how do you get each?</summary>

At-most-once: commit offsets before processing. At-least-once: process, then commit; duplicates are possible after failures, so consumers must be idempotent. Exactly-once within Kafka (consume-transform-produce): idempotent, transactional producers with `sendOffsetsToTransaction` and consumers using `read_committed`. Side effects outside Kafka (DB writes, API calls) still need idempotency or the outbox pattern.

**Deep dive:** [Offsets and Delivery Semantics](../06-kafka/offsets-delivery.md), [Transactions and Exactly-Once](../06-kafka/transactions-eos.md)
</details>

<details>
<summary>[M] What do acks, min.insync.replicas and idempotence do on the producer?</summary>

`acks=all` waits for all in-sync replicas, and `min.insync.replicas=2` (with replication factor 3) rejects writes if fewer replicas are in sync, so acknowledged writes survive a broker loss. Idempotence (default on since Kafka 3.0) adds producer IDs and sequence numbers so broker-side deduplication prevents duplicates and reordering from retries.

**Deep dive:** [Producers](../06-kafka/producers.md)
</details>

<details>
<summary>[M] What triggers a consumer group rebalance and how do you reduce its impact?</summary>

Consumers joining or leaving, missing heartbeats (`session.timeout.ms`), exceeding `max.poll.interval.ms` between polls, and partition changes. Reduce impact with cooperative-sticky assignment, static membership (`group.instance.id`) for rolling restarts, keeping processing per poll within limits, and the new consumer protocol (KIP-848) on Kafka 4.x.

**Deep dive:** [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)
</details>

<details>
<summary>[M] How do you design retries and a DLQ?</summary>

Separate transient from permanent errors. Retry transient errors with bounded back-off, either in place (blocking, preserves order) or via retry topics (non-blocking, breaks per-key ordering). Send poison and exhausted messages to a DLQ with headers describing the error, alert on it, and provide a replay tool. Consumers must be idempotent because retries and replays create duplicates.

**Deep dive:** [Retries, DLQ and Idempotency](../06-kafka/retries-dlq-idempotency.md)
</details>

<details>
<summary>[S] What is consumer lag and what do you do when it grows?</summary>

The difference between the latest offset and the committed offset per partition. Check whether consumers are slow (downstream latency, GC, a poison message retrying) or input rate spiked. Scale consumers up to the partition count, optimize processing or batch, and fix the stuck partition. Alert on lag in time, not only in messages.

**Deep dive:** [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)
</details>

<details>
<summary>[S] What is log compaction used for?</summary>

Compacted topics keep at least the latest record per key, deleting older ones (tombstones delete a key). They're used for changelogs, state restoration and "latest value per entity" topics like Kafka Streams state and `__consumer_offsets`.

**Deep dive:** [KRaft, Compaction and Kafka Streams](../06-kafka/kraft-compaction-streams.md)
</details>

<details>
<summary>[S] Kafka vs RabbitMQ?</summary>

Kafka is a replicated log: high throughput, retention and replay, ordering per partition, consumer-managed offsets. RabbitMQ is a broker with flexible routing (exchanges), per-message acknowledgement, priorities and TTLs, where messages are typically deleted after consumption. Kafka suits event streaming and multiple independent consumers; RabbitMQ suits task queues and complex routing.

**Deep dive:** [Kafka vs RabbitMQ](../06-kafka/kafka-vs-rabbitmq.md)
</details>

## Module 07: Distributed Systems

<details>
<summary>[M] Explain CAP and PACELC.</summary>

CAP: during a network partition, a system must choose between consistency (linearizability) and availability. PACELC extends it: else (no partition), choose between latency and consistency. Real systems pick per operation: a ledger debit favors consistency; a product catalog favors availability.

**Deep dive:** [CAP, PACELC and Consistency Models](../07-distributed-systems/cap-consistency.md)
</details>

<details>
<summary>[M] How do you make a payment API idempotent?</summary>

Require an `Idempotency-Key` header. Store the key with a hash of the request and the result in the same transaction as the business write (or with a unique constraint). On a repeat with the same key and payload, return the stored response; with a different payload, return an error; if the first request is still in progress, return 409 or wait. Expire keys after a defined window.

**Deep dive:** [Idempotency](../07-distributed-systems/idempotency.md)
</details>

<details>
<summary>[M] What is the transactional outbox pattern?</summary>

Write the business change and an event row to an outbox table in the same database transaction. A relay (polling or CDC with Debezium) publishes outbox rows to Kafka. This avoids the dual-write problem where the DB commit succeeds and the publish fails (or vice versa). Delivery is at-least-once, so consumers must be idempotent.

**Deep dive:** [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md)
</details>

<details>
<summary>[M] 2PC vs saga?</summary>

Two-phase commit gives atomicity across participants via a coordinator, but blocks if the coordinator fails and couples availability; it's rare across microservices. A saga is a sequence of local transactions with compensating actions on failure, coordinated by orchestration or choreography. It gives eventual consistency and needs idempotent steps, compensations and handling of semantic anomalies.

**Deep dive:** [Distributed Transactions: 2PC and Sagas](../07-distributed-systems/distributed-transactions.md)
</details>

<details>
<summary>[M] What resilience patterns do you apply to an outbound PSP call?</summary>

A timeout smaller than the caller's budget, retries only for safe (idempotent or idempotency-keyed) operations with exponential back-off and jitter and a retry budget, a circuit breaker to fail fast when the PSP is down, a bulkhead so the PSP can't exhaust all threads, and a fallback (route to another PSP, or accept and process asynchronously).

**Deep dive:** [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)
</details>

<details>
<summary>[S] Why can't you rely on wall-clock time across machines?</summary>

Clocks drift and NTP corrections can jump time forwards or backwards, so timestamps from different machines can't order events reliably. Use monotonic clocks for durations, logical or hybrid clocks or database sequences for ordering, and fencing tokens or consensus for leadership.

**Deep dive:** [Consensus, Leader Election and Time](../07-distributed-systems/consensus-time.md)
</details>

<details>
<summary>[S] How does Raft elect a leader?</summary>

Followers that don't hear heartbeats within a randomized election timeout become candidates, increment the term and request votes. A candidate with votes from a majority (and an up-to-date log) becomes leader for that term. Majorities ensure at most one leader per term and that committed entries survive.

**Deep dive:** [Consensus, Leader Election and Time](../07-distributed-systems/consensus-time.md)
</details>

<details>
<summary>[S] Client-side vs server-side load balancing?</summary>

Server-side: a proxy or load balancer distributes requests (simple clients, extra hop). Client-side: the client gets the instance list from discovery and picks one (no extra hop, smarter algorithms, logic in every client). Service meshes move client-side balancing into a sidecar. Algorithms: round robin, least requests, power of two choices, consistent hashing.

**Deep dive:** [Service Discovery and Load Balancing](../07-distributed-systems/discovery-load-balancing.md)
</details>

<details>
<summary>[S] What is consistent hashing?</summary>

Keys and nodes map onto a hash ring, and each key belongs to the next node clockwise, so adding or removing a node moves only about 1/N of the keys. Virtual nodes even out the distribution. It's used in caches, Cassandra/Dynamo-style stores and sticky load balancing.

**Deep dive:** [Replication and Partitioning in Distributed Systems](../07-distributed-systems/replication-partitioning.md)
</details>

<details>
<summary>[S] What failure modes must a distributed system handle?</summary>

Crashes, network partitions, slow nodes (often worse than dead ones), message loss, duplication and reordering, clock skew, and partial failure where a request's outcome is unknown. The design must handle the unknown outcome: timeouts don't mean the operation failed.

**Deep dive:** [Fault Tolerance and Failure Modes](../07-distributed-systems/fault-tolerance.md)
</details>

## Module 08: API Security

<details>
<summary>[M] Authentication vs authorization?</summary>

Authentication establishes who the caller is (password, OAuth token, mTLS certificate). Authorization decides what they may do with which resource. Most API breaches are authorization failures: authenticated users accessing other users' objects (BOLA).

**Deep dive:** [Authentication vs Authorization](../08-api-security/authn-authz.md)
</details>

<details>
<summary>[M] Explain the OAuth 2.0 authorization code flow with PKCE.</summary>

The client redirects the user to the authorization server with a code challenge (hash of a random verifier). After login and consent, the server redirects back with a short-lived code. The client exchanges the code plus the verifier for tokens at the token endpoint. PKCE prevents intercepted codes from being used. OIDC adds an ID token about the user. Machine-to-machine uses the client credentials flow.

**Deep dive:** [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
</details>

<details>
<summary>[M] What must you validate in a JWT, and why are JWTs hard to revoke?</summary>

Signature with an allowed algorithm (never `none`, no algorithm confusion) and a trusted key, `exp`/`nbf`, `iss`, `aud`, and then scopes or roles. JWTs are self-contained, so a resource server doesn't call anyone to validate them; revocation therefore needs short lifetimes plus refresh tokens, a denylist by `jti`, or introspection for sensitive operations.

**Deep dive:** [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)
</details>

<details>
<summary>[M] What is BOLA and how do you prevent it?</summary>

Broken object level authorization: the API accepts an object ID and doesn't check that the caller owns or may access it (`GET /payments/{id}` returns someone else's payment). Prevent it with ownership checks in every data access path (query scoped by tenant or user), not only at the controller, plus tests for cross-tenant access. Unguessable IDs help but aren't a fix.

**Deep dive:** [OWASP API Security Top 10](../08-api-security/owasp-api-top10.md)
</details>

<details>
<summary>[S] RBAC vs ABAC?</summary>

RBAC grants permissions to roles assigned to users: simple and auditable, but suffers role explosion with fine-grained rules. ABAC evaluates policies on attributes of the user, resource, action and context (amount, merchant, time, country). Many systems use RBAC for coarse access and ABAC or relationship-based checks for fine rules, often with a policy engine.

**Deep dive:** [RBAC and ABAC](../08-api-security/rbac-abac.md)
</details>

<details>
<summary>[M] How would you secure a payment API end to end?</summary>

TLS everywhere and mTLS for partners, OAuth2 client credentials or signed requests (HMAC) with timestamps and nonces against replay, idempotency keys, strict input validation, object-level authorization, rate limiting per client, tokenization so raw card data never touches most services (PCI DSS scope reduction), secrets in a vault, audit logs, and webhook signatures for callbacks.

**Deep dive:** [Building a Secure Payment API](../08-api-security/secure-payment-api.md)
</details>

## Module 09: Testing and Performance

<details>
<summary>[M] How do you structure tests for a Spring Boot service?</summary>

Many fast unit tests for domain logic (JUnit 5, Mockito only at boundaries), slice tests for web and persistence layers, integration tests with real dependencies via Testcontainers, contract tests for service boundaries, and a few end-to-end tests. Test behavior, not implementation, and keep tests deterministic.

**Deep dive:** [Test Strategy, JUnit 5 and Mockito](../09-testing-performance/test-strategy-junit-mockito.md)
</details>

<details>
<summary>[S] Why Testcontainers instead of H2 or embedded Kafka?</summary>

H2 behaves differently from PostgreSQL or MySQL (SQL dialect, locking, isolation, JSON types), so tests pass while production fails. Testcontainers runs the real database and broker versions in Docker, with modest startup cost reduced by reusing containers per test suite.

**Deep dive:** [Integration Testing with Testcontainers](../09-testing-performance/integration-testcontainers.md)
</details>

<details>
<summary>[S] What is consumer-driven contract testing?</summary>

Consumers define the interactions they rely on (requests and expected responses, or message schemas). Those contracts are verified against the provider in its pipeline, so a provider change that breaks a consumer fails before deployment, without running both services together. Pact and Spring Cloud Contract are common tools.

**Deep dive:** [Contract Testing](../09-testing-performance/contract-testing.md)
</details>

<details>
<summary>[M] Latency vs throughput, and why look at p99?</summary>

Latency is the time for one request; throughput is requests completed per unit of time. Averages hide the slow tail. In fan-out systems, most user requests encounter some backend's tail latency, so p99 and p99.9 drive user experience. Little's law (concurrency = throughput × latency) links them.

**Deep dive:** [Latency, Throughput and Percentiles](../09-testing-performance/latency-throughput.md)
</details>

<details>
<summary>[S] How do you run a meaningful load test?</summary>

Define goals (target RPS, latency SLO, error rate), use a production-like environment and data volume, use an open workload model (arrival rate) to avoid coordinated omission, ramp up, hold steady, and measure server-side saturation (CPU, pools, GC, DB) along with client-side latency. Run load, stress, spike and soak tests for different questions.

**Deep dive:** [Load and Stress Testing](../09-testing-performance/load-testing.md)
</details>

<details>
<summary>[S] p99 latency doubled after a release. How do you find the bottleneck?</summary>

Compare versions on dashboards, then find where time is spent: traces for slow spans, saturation metrics (pool wait, thread pool queue, GC pauses, CPU throttling), and CPU, allocation and lock profiles with async-profiler or JFR. Common culprits are a new query without an index, an N+1, a smaller pool, extra synchronous calls, or more allocation causing GC.

**Deep dive:** [Profiling and Bottleneck Analysis](../09-testing-performance/profiling-bottlenecks.md)
</details>

## Module 10: Docker and Kubernetes

<details>
<summary>[S] Containers vs VMs?</summary>

Containers share the host kernel and are isolated with namespaces (what a process can see) and cgroups (what it can use), so they start in milliseconds and are small, with weaker isolation than VMs, which each run a full guest kernel on a hypervisor.

**Deep dive:** [Containers vs Virtual Machines](../10-docker-kubernetes/containers-vs-vms.md)
</details>

<details>
<summary>[S] How do you build a good Docker image for a Spring Boot app?</summary>

Multi-stage build, a slim JRE base image, layered JAR (dependencies in a separate layer that rarely changes) for cache reuse, non-root user, no secrets in layers, pinned base image versions, and scanning. Buildpacks or Jib produce good images without a Dockerfile.

**Deep dive:** [Docker: Images, Layers, Networking, Volumes, Compose](../10-docker-kubernetes/docker.md)
</details>

<details>
<summary>[S] What happens when you run <code>kubectl apply</code> for a Deployment?</summary>

The API server authenticates, authorizes and admits the request, stores the object in etcd. The Deployment controller creates a ReplicaSet, which creates Pods. The scheduler assigns Pods to nodes, the kubelet starts the containers via the container runtime, and once readiness passes, the endpoints controller adds Pod IPs to Services.

**Deep dive:** [Kubernetes Architecture](../10-docker-kubernetes/k8s-architecture.md)
</details>

<details>
<summary>[S] Liveness vs readiness vs startup probes?</summary>

Startup: wait until the app has started, suspending other probes. Readiness: whether the pod should receive traffic now; failing removes it from endpoints. Liveness: whether it's broken beyond recovery; failing restarts it. Liveness must not check external dependencies.

**Deep dive:** [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md), [Health Checks and Actuator](../11-observability-cicd/health-checks.md)
</details>

<details>
<summary>[S] What happens when a container exceeds its CPU or memory limit?</summary>

CPU over the limit is throttled by CFS quotas (latency spikes, not death). Memory over the limit is OOM-killed (exit code 137). For Java, size the heap as a percentage of the limit (`MaxRAMPercentage`) leaving room for non-heap memory.

**Deep dive:** [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md)
</details>

<details>
<summary>[S] How does HPA work and what are its limits?</summary>

The Horizontal Pod Autoscaler periodically computes desired replicas = current × (current metric / target) and scales within min/max, with stabilization windows to avoid flapping. It reacts in tens of seconds to minutes, JVM warm-up delays new capacity, and scaling out can overload the database. Use KEDA for event-driven metrics like Kafka lag (capped by partition count).

**Deep dive:** [Scaling and Rolling Deployments](../10-docker-kubernetes/k8s-scaling-rollouts.md)
</details>

## Module 11: Observability and CI/CD

<details>
<summary>[M] Logs vs metrics vs traces?</summary>

Metrics are cheap aggregates for dashboards and alerts: something is wrong, and how much. Traces show one request's path and timings across services: where. Logs give event detail: why. Link them with a shared trace ID.

**Deep dive:** [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md)
</details>

<details>
<summary>[S] SLI, SLO, SLA and error budget?</summary>

SLI: measured ratio of good to valid events. SLO: target for it over a window (99.9% per 30 days). SLA: contract with penalties, looser than the SLO. Error budget: 1 − SLO, used to balance releases against reliability and alert on burn rate.

**Deep dive:** [Micrometer, Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md)
</details>

<details>
<summary>[S] How does trace context cross services?</summary>

Instrumentation injects the W3C `traceparent` header (trace ID, parent span ID, sampled flag) into outgoing HTTP requests or Kafka record headers; the receiver extracts it and creates child spans. Inside a process, the context is thread-local and must be propagated across executors and reactive pipelines.

**Deep dive:** [OpenTelemetry](../11-observability-cicd/opentelemetry.md)
</details>

<details>
<summary>[S] Canary vs blue-green?</summary>

Blue-green switches all traffic from the old environment to a fully deployed new one, with instant rollback by switching back, at double capacity. Canary shifts a small, growing share of traffic while comparing metrics, limiting blast radius but needing traffic splitting and automated analysis.

**Deep dive:** [Deployment Strategies, Rollbacks and Release Safety](../11-observability-cicd/deployment-strategies.md)
</details>

<details>
<summary>[S] How do you change a database schema without downtime?</summary>

Expand and contract: add new structures, deploy code that writes both and reads old, backfill, switch reads, stop old writes, then remove old structures later. Each step stays compatible with the previous app version so rollouts and rollbacks are safe. Use online DDL (concurrent index builds, instant column adds).

**Deep dive:** [Deployment Strategies, Rollbacks and Release Safety](../11-observability-cicd/deployment-strategies.md#database-migrations-expand-and-contract)
</details>

<details>
<summary>[S] What should a CI/CD pipeline for a payments service include?</summary>

Build and unit tests, static analysis, SAST, dependency and secret scanning, integration and contract tests, a single image build with scanning, SBOM and signing, promotion by digest through staging with smoke tests, approval for production, and progressive rollout with automated verification and rollback.

**Deep dive:** [CI/CD Pipelines](../11-observability-cicd/cicd-pipelines.md)
</details>

## Next steps

- Scenario versions of these topics: [Scenario-Based Questions](scenario-questions.md).
- Production debugging practice: [Debugging and Production Incident Drills](incident-drills.md).
- End-to-end design practice: [System Design Walkthroughs](system-design-walkthroughs.md).
