# Caching Strategies

**Priority: Must know.** "How would you add caching to this service?" needs more than "put Redis in front". You should compare cache-aside, read-through, write-through and write-behind, explain the race condition that makes cache-aside serve stale data, choose between local and distributed caches, and know what must **not** be cached in a payments system. Expiry, eviction and invalidation are in [TTL, Eviction and Cache Invalidation](eviction-invalidation.md).

## What a cache is and why it exists

A cache stores copies of data in a faster or closer place so later reads avoid an expensive source (database, remote service, computation).

Benefits:

- **Latency:** memory access (nanoseconds locally, sub-millisecond in Redis) instead of a query (milliseconds) or a remote call (tens of milliseconds).
- **Throughput and cost:** offloads the database or a metered third-party API.
- **Resilience:** can serve data (possibly stale) while the source is slow or down.

Costs:

- **Staleness and consistency:** the cache is a second copy that can disagree with the source.
- **Complexity:** invalidation, failure modes (stampedes, avalanches), extra infrastructure.
- **Memory**, and serialization overhead.

The value depends on the **hit ratio**: average latency ≈ `hit_ratio × cache_latency + (1 − hit_ratio) × (cache_latency + source_latency)`. With a 1 ms Redis lookup, a 20 ms database query and a 50% hit ratio, the average is 11 ms. A cache with a low hit ratio can *add* latency and load.

## Where to cache

```mermaid
flowchart LR
    U[Client / browser cache] --> CDN[CDN / edge cache]
    CDN --> GW[API gateway cache]
    GW --> APP[Application]
    APP --> L1[(Local cache<br/>Caffeine, per instance)]
    APP --> L2[(Distributed cache<br/>Redis, shared)]
    APP --> DB[(Database<br/>buffer pool)]
```

| Layer | Example | Good for |
|---|---|---|
| HTTP client / CDN | `Cache-Control`, `ETag` (see [REST](../01-fundamentals/rest-http.md)) | Public, cacheable responses |
| **Local in-process** | Caffeine | Very hot, small, rarely changing data. Nanosecond reads |
| **Distributed** | Redis | Shared data across instances, larger datasets, counters |
| Database | Buffer pool, materialised views | Automatic page caching, precomputed aggregates |

### Local vs distributed

| | Local (Caffeine) | Distributed (Redis) |
|---|---|---|
| Latency | ~nanoseconds to microseconds | ~0.2–1 ms network round trip |
| Consistency across instances | Each instance has its own copy, so they diverge | One shared copy |
| Capacity | Limited by heap (and adds GC pressure) | Large, scalable |
| Failure mode | Dies with the instance, cold after deploy | Separate dependency that can fail |
| Invalidation | Hard across instances (needs broadcast) | One delete |

**Two-level caching** (L1 Caffeine + L2 Redis) is common for hot reference data: check local, then Redis, then the source. Keep L1 TTLs short, or broadcast invalidations (Redis pub/sub, Kafka) to clear L1 everywhere.

## The patterns

### Cache-aside (lazy loading)

The application owns the logic: read the cache, and on a miss read the source and populate the cache. On writes, update the source and **invalidate** (delete) the cache entry.

```mermaid
sequenceDiagram
    participant A as Application
    participant C as Cache
    participant D as Database
    A->>C: GET merchant:42
    alt hit
        C-->>A: value
    else miss
        C-->>A: nil
        A->>D: SELECT ... WHERE id = 42
        D-->>A: row
        A->>C: SET merchant:42 value EX 300
    end
    Note over A,D: Write path
    A->>D: UPDATE merchants SET ... WHERE id = 42 (commit)
    A->>C: DEL merchant:42
```

- **Pros:** simple, resilient (if the cache is down, read the database), only requested data is cached, works with any data source.
- **Cons:** the first request after a miss is slow, stale data is possible (see the race below), and logic is spread through the code.
- **This is the default pattern** for most services, and what Spring's `@Cacheable` implements.

#### Why delete instead of update on write?

Updating the cache on write (`SET` the new value) risks **out-of-order writes**: two concurrent writers update the DB in order A then B but update the cache in order B then A, leaving A's value cached indefinitely. Deleting is idempotent and order-independent: the next read reloads the latest value.

#### The cache-aside race condition

Even with delete-on-write, stale data can be cached:

```mermaid
sequenceDiagram
    participant R as Reader
    participant C as Cache
    participant D as DB
    participant W as Writer
    R->>C: GET k (miss)
    R->>D: SELECT k → v1 (old value)
    W->>D: UPDATE k = v2, commit
    W->>C: DEL k
    R->>C: SET k = v1   (stale value cached after the delete)
    Note over C: Cache holds v1 until TTL expires
```

The window is small (the reader's DB read must happen before the write and its `SET` after the delete), but under load it happens. Mitigations:

| Mitigation | How |
|---|---|
| **TTL as a safety net** | Every entry expires, bounding staleness. Always set one |
| **Delete after commit** | Never delete before the transaction commits, otherwise a reader can reload the old value before commit. Use `@TransactionalEventListener(AFTER_COMMIT)` or `afterCommit` callbacks (see [Transactions](../03-spring-boot/transactions.md)) |
| **Delayed double delete** | Delete, then delete again after a short delay (longer than a typical read-and-populate). Reduces the race window, but it's a heuristic |
| **Versioned values** | Store a version with the value and only write if the cached version is older (Lua compare). Requires a version column |
| **CDC-driven invalidation** | Invalidate from the database change stream (Debezium) after commit, decoupled from application code |
| **Lease / set-if-not-modified** | On miss, get a token. Writers' deletes invalidate the token, so the reader's later `SET` is rejected (the approach in Facebook's memcache paper) |

### Read-through

The **cache** (or a caching library) loads data on a miss using a loader you configure, so the application only talks to the cache.

```java
LoadingCache<String, FeeSchedule> fees = Caffeine.newBuilder()
        .maximumSize(10_000)
        .expireAfterWrite(Duration.ofMinutes(10))
        .refreshAfterWrite(Duration.ofMinutes(5))   // refresh-ahead: serve stale while reloading in background
        .build(merchantId -> feeRepository.loadSchedule(merchantId));

FeeSchedule f = fees.get("m_42");                    // concurrent misses for the same key load once
```

- **Pros:** centralised loading logic, and libraries typically **coalesce concurrent loads** of the same key (preventing a mini stampede).
- **Cons:** the loader must be accessible to the cache layer. With Redis this is usually implemented in application code or a library.

### Write-through

Writes go to the cache and the cache synchronously writes to the source (or the application writes both in one operation before acknowledging).

- **Pros:** the cache is always populated and fresh for written data, and reads after writes hit.
- **Cons:** write latency includes both, you cache data that may never be read, and you still need a strategy for failures between the two writes (the dual-write problem again).

### Write-behind (write-back)

Writes go to the cache, are acknowledged immediately, and are flushed to the source **asynchronously** (batched).

- **Pros:** very fast writes, batching absorbs bursts (counters, metrics, view counts).
- **Cons:** **data loss** if the cache fails before flushing, the source is temporarily behind, ordering and conflict issues, complex failure handling.
- **Not acceptable as the system of record for financial data.** Use it for derived, reconstructable, or loss-tolerant data (analytics counters, "last seen" timestamps).

### Write-around

Writes go directly to the source without touching the cache. The cache is populated only on reads (often combined with cache-aside and delete-on-write). Good when written data is rarely read soon after.

### Refresh-ahead

Proactively refresh entries before they expire (Caffeine's `refreshAfterWrite`, or a background job for known hot keys), so readers rarely see misses. Wasted work if entries aren't read again.

### Comparison

| Pattern | Read path | Write path | Consistency | Write latency | Data loss risk | Typical use |
|---|---|---|---|---|---|---|
| Cache-aside | App checks cache, loads source on miss | Update source, delete cache | Eventual (TTL-bounded) | Source only | None | Default for most services |
| Read-through | Cache loads on miss | (combine with others) | Eventual | — | None | Library-managed local caches |
| Write-through | Hit after write | Cache + source synchronously | Fresher | Higher | Low | Read-after-write heavy data |
| Write-behind | Hit | Cache only, async flush | Source lags | Lowest | **High** | Counters, analytics |
| Write-around | Miss after write | Source only | Eventual | Source only | None | Write-heavy, rarely re-read |
| Refresh-ahead | Mostly hits | — | Freshness bounded by refresh | — | None | Hot, predictable keys |

## Spring Cache abstraction

```java
@Configuration
@EnableCaching
class CacheConfig {
    @Bean
    RedisCacheManagerBuilderCustomizer cacheTtls() {
        var json = RedisSerializationContext.SerializationPair.fromSerializer(
                new GenericJackson2JsonRedisSerializer());
        return builder -> builder
            .cacheDefaults(RedisCacheConfiguration.defaultCacheConfig()
                    .entryTtl(Duration.ofMinutes(10))
                    .disableCachingNullValues()
                    .serializeValuesWith(json))
            .withCacheConfiguration("merchants",
                    RedisCacheConfiguration.defaultCacheConfig().entryTtl(Duration.ofMinutes(5)).serializeValuesWith(json));
    }
}

@Service
class MerchantService {
    @Cacheable(cacheNames = "merchants", key = "#merchantId", sync = true)   // sync: one loader per key per instance
    public MerchantDto get(String merchantId) { ... }

    @CacheEvict(cacheNames = "merchants", key = "#cmd.merchantId()")
    @Transactional
    public void update(UpdateMerchantCmd cmd) { ... }
}
```

How it works and its caveats:

- `@Cacheable`, `@CachePut` and `@CacheEvict` are **proxy-based** (see [AOP and Proxies](../03-spring-boot/aop-proxies.md)): self-invocation, private and final methods bypass them.
- `@CacheEvict` runs **after the method returns** by default (`beforeInvocation = false`). When combined with `@Transactional` on the same method, the relative order of the cache and transaction interceptors decides whether eviction happens before or after commit. Evicting before commit opens the stale-reload window described above. Using a cache manager decorated with `TransactionAwareCacheManagerProxy` (or `RedisCacheManager.builder(...).transactionAware()`) defers puts and evicts until after commit. **Verify** the behaviour in your setup with a test.
- `sync = true` makes concurrent misses for the same key wait for one loader, **within one instance** only (not across instances).
- Default key generation uses method parameters. Explicit `key` expressions are clearer and avoid collisions between methods sharing a cache.
- Cache values must be serializable with your configured serializer. Cache **DTOs**, never JPA entities (lazy proxies, persistence state).
- Spring Boot auto-configures Caffeine, Redis and others when they are on the classpath, and `spring.cache.type` selects one.

## What to cache, and what not to

| Good candidates | Poor candidates |
|---|---|
| Read-heavy, rarely changing data: merchant configuration, fee schedules, currency metadata, feature flags, product catalogues | **Account balances used to authorise payments** (must read the source of truth inside the transaction) |
| Expensive computations: aggregated dashboards, risk scores with short TTL | Data requiring strong consistency or read-your-writes guarantees |
| Third-party responses with known freshness: FX rates for 30 seconds, BIN lookups | Highly personalised data with low reuse (low hit ratio) |
| Session data, tokens' introspection results (short TTL) | Sensitive data (full card numbers, which must not be cached outside PCI scope) |
| Negative results (not found) with short TTL | Very large objects that are rarely reused |

In fintech the rule of thumb: **cache for display and pre-checks, never for the final decision.** A cached balance can render a dashboard. Authorising a payment must lock or conditionally update the real balance (see [ACID and Isolation](../04-databases/acid-isolation.md)).

## Key design

- **Namespaced and versioned keys:** `svc:merchant:v2:{merchantId}`. Bumping `v2` to `v3` on a schema change invalidates everything at once without a flush, and avoids deserialization errors during rolling deploys where old and new versions run side by side.
- Include every dimension the value depends on (tenant, locale, currency) to avoid serving the wrong variant.
- In Redis Cluster, use hash tags (`{merchantId}`) only when keys must live in the same slot for multi-key operations.
- Keep values small. Large values hurt latency, network and memory.

## Real-world backend examples

- **Merchant configuration:** cache-aside in Redis (TTL 5 minutes) plus Caffeine L1 (TTL 30 seconds), with an after-commit eviction event published to all instances.
- **FX rates:** refresh-ahead every 30 seconds into Redis from the rate provider, and services read Redis only. If the provider is down, serve the last rate if younger than a maximum age, otherwise fail the quote.
- **BIN (card prefix) lookups:** read-through Caffeine cache with a large size and long TTL, refreshed daily.
- **Dashboard aggregates:** precomputed by a stream processor into Redis hashes, with the database as the fallback.
- **Idempotency responses:** stored in Redis with TTL for fast duplicate responses, with the database unique constraint as the real guarantee.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Cache outage | All reads hit the database, which may collapse | Timeouts and circuit breaker on the cache client, rate-limit fallbacks, keep the DB sized for partial cache loss |
| Cold cache after deploy or flush | Load spike on the source | Warm-up, gradual rollout, request coalescing |
| Stale reads after writes | Users see old data | Delete after commit, TTLs, versioned values |
| Serialization change during deploy | Old instances can't read new entries | Versioned keys, backward-compatible formats |
| Caching null or errors | Failures cached | Cache negative results deliberately with short TTL. Don't cache exceptions |
| Low hit ratio | Added latency and cost | Measure hit ratio. Remove ineffective caches |
| Cached data per instance diverges (L1) | Inconsistent responses across instances | Short L1 TTL, broadcast invalidation |

## Performance and scalability considerations

- Measure **hit ratio**, **latency** (p50/p99 for cache and source), **eviction rate** and **memory**.
- Serialization (JSON) can cost more CPU than the Redis call. Keep cached objects compact.
- Batch lookups with `MGET` or pipelines when loading many keys.
- Size local caches by entry count and weight to protect the heap.

## Common mistakes and misconceptions

- **"Caching always helps."** Low hit ratios and invalidation bugs can make things worse.
- **Updating the cache on write instead of deleting.**
- **Deleting before the database commit.**
- **No TTL.**
- **Caching JPA entities.**
- **Relying on cached balances or limits for financial decisions.**
- **Write-behind for data that must not be lost.**

## Interview questions

<details>
<summary>1. Explain cache-aside and its consistency issues.</summary>

The application reads the cache and, on a miss, reads the source and stores the result. On writes it updates the source and deletes the cache entry. Issues: stale data between a source change and invalidation, invalidation before commit letting readers reload old data, and the race where a reader loads an old value, a writer updates and deletes, and the reader then writes the old value back. TTLs bound staleness, deleting after commit narrows the window, and versioning, leases or CDC-driven invalidation reduce the race further.
</details>

<details>
<summary>2. Why delete rather than update the cache on writes?</summary>

Concurrent writers can update the cache in a different order than they committed to the database, leaving an older value cached indefinitely. A delete is idempotent and order-independent, and the next read loads the current value from the source.
</details>

<details>
<summary>3. Compare write-through and write-behind.</summary>

Write-through writes to the cache and the source synchronously before acknowledging, so the cache is fresh for written keys at the cost of higher write latency. Write-behind acknowledges after writing to the cache and flushes to the source asynchronously, which gives very fast writes and batching but risks losing data if the cache fails before flushing and leaves the source temporarily stale. Write-behind is only suitable for loss-tolerant or reconstructable data.
</details>

<details>
<summary>4. Local cache or Redis?</summary>

A local cache gives the lowest latency and no network dependency, but each instance has its own copy (inconsistent across instances, harder to invalidate), it consumes heap, and it's cold after every restart. Redis is shared, larger and easy to invalidate centrally, at the cost of a network hop and a separate dependency. For hot, small, rarely changing data, use both: a short-TTL local L1 in front of Redis.
</details>

<details>
<summary>5. What would you cache in a payment system, and what not?</summary>

Cache merchant and fee configuration, reference data, FX rates with bounded staleness, BIN lookups, dashboard aggregates, idempotency responses and token introspection results with short TTLs. Don't cache balances or limits used for authorisation decisions, anything requiring read-your-writes guarantees, or sensitive cardholder data outside the compliance boundary. Final decisions always read the source of truth transactionally.
</details>

<details>
<summary>6. What are the pitfalls of Spring's @Cacheable?</summary>

It's proxy-based, so self-invocation and non-public methods bypass it. `sync = true` only coalesces within one instance. Default keys can collide or be unclear. Caching entities causes serialization and lazy-loading problems. `@CacheEvict` combined with `@Transactional` may evict before commit unless the cache manager is transaction-aware. And TTLs must be configured in the cache manager since the annotation has none.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After a merchant updates their webhook URL, some payments keep sending webhooks to the old URL for several minutes.</summary>

The merchant configuration is cached (possibly in local caches on many instances) and invalidation either happens before commit, only in Redis, or not at all, so stale values live until TTL. Evict after commit, broadcast invalidation to local caches (pub/sub or Kafka), keep local TTLs short, and for this specific critical setting consider reading from the source or using versioned configuration with a change event.
</details>

<details>
<summary>Scenario B: Design caching for a fee calculation service called 5,000 times per second, where fee schedules change a few times per day.</summary>

Read-through Caffeine cache per instance keyed by merchant and schedule version, with `refreshAfterWrite` so hot entries refresh in the background, and Redis as a shared L2 to protect the database on cold starts. When a schedule changes, publish an event after commit that evicts the entry everywhere. Include the schedule version in quotes for auditability. Monitor hit ratio and refresh failures, and serve the last known schedule only within a defined maximum staleness.
</details>

## What an SDE-2 should know

- The patterns (cache-aside, read-through, write-through, write-behind, write-around, refresh-ahead) with trade-offs.
- Why delete-on-write and after-commit invalidation, and the cache-aside race with its mitigations.
- Local vs distributed vs two-level caching.
- Spring Cache's proxy model, `sync`, keys and TTL configuration.
- What must not be cached in financial systems, and hit-ratio thinking.

## Quick revision summary

- Cache-aside is the default: read cache → miss → load → set with TTL. Write: update DB, commit, delete key.
- Delete, don't update. Delete after commit. TTL always.
- Race: reader caches the old value after the writer's delete. Mitigate with TTL, double delete, versions, leases, CDC.
- Write-through: fresh but slower writes. Write-behind: fast but lossy.
- L1 (Caffeine) + L2 (Redis) for hot data. Broadcast invalidation.
- Never authorise payments from cached balances.

## Sources

- AWS whitepaper, Caching strategies (lazy loading, write-through): https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Strategies.html
- Microsoft Azure Architecture Center, Cache-Aside pattern: https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside
- Nishtala et al., "Scaling Memcache at Facebook" (NSDI 2013, leases): https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala
- Spring Framework reference, Cache abstraction: https://docs.spring.io/spring-framework/reference/integration/cache.html
- Spring Boot reference, Caching: https://docs.spring.io/spring-boot/reference/io/caching.html
- Spring Data Redis reference, Redis cache: https://docs.spring.io/spring-data/redis/reference/redis/redis-cache.html
- Caffeine wiki (population, refresh, eviction): https://github.com/ben-manes/caffeine/wiki
