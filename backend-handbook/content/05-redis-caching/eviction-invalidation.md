# TTL, Eviction and Cache Invalidation

**Priority: Must know.** "There are only two hard things in computer science: cache invalidation and naming things." Interviews probe exactly this: how Redis chooses what to evict at the memory limit, how LRU and LFU are approximated, how to invalidate across instances, and how to handle cache stampedes, penetration, avalanches and hot keys. Patterns are in [Caching Strategies](caching-strategies.md), and Redis internals in [Redis Internals](redis-internals.md).

## TTL vs eviction vs invalidation

| Mechanism | Trigger | Purpose |
|---|---|---|
| **TTL (expiration)** | Time | Bound staleness, free unused memory |
| **Eviction** | Memory limit reached | Make room by removing entries chosen by a policy |
| **Invalidation** | Source data changed | Remove or update entries that are now wrong |

A robust cache uses all three: TTLs as a safety net, eviction to stay within memory, and explicit invalidation for freshness.

## TTL design

- **Every cache key should have a TTL**, even if you invalidate explicitly: it bounds the damage of missed invalidations, bugs and races.
- Choose TTL from the **staleness the business tolerates** and the change rate: FX rates (seconds), merchant config (minutes), reference data (hours).
- **Add jitter** (for example ±10–20%) so keys created together don't expire together (see avalanche below).
- **Sliding vs absolute expiry:** sliding (refresh TTL on access, like `GETEX` or Caffeine's `expireAfterAccess`) keeps hot entries alive but can keep stale data forever. Absolute (`expireAfterWrite`) guarantees refresh.
- **Negative caching:** cache "not found" results with a short TTL to stop repeated lookups for missing data.

## Eviction in Redis

When memory use reaches `maxmemory`, Redis applies `maxmemory-policy` on writes that need memory:

| Policy | Candidate keys | Chooses |
|---|---|---|
| **`noeviction`** (default) | — | Rejects writes with an OOM error. Reads still work |
| `allkeys-lru` | All keys | Least recently used |
| **`allkeys-lfu`** (4.0+) | All keys | Least frequently used |
| `allkeys-random` | All keys | Random |
| `volatile-lru` | Keys with a TTL | Least recently used |
| `volatile-lfu` | Keys with a TTL | Least frequently used |
| `volatile-random` | Keys with a TTL | Random |
| `volatile-ttl` | Keys with a TTL | Shortest remaining TTL |

Choosing:

- **Pure cache:** `allkeys-lru` or `allkeys-lfu`. LFU keeps steadily popular keys better when access patterns have a stable hot set plus occasional scans.
- **Mixed instance (cache keys with TTL plus data that must not be evicted, like rate-limit state or locks):** `volatile-*`, so only keys with TTLs are evicted. Separate instances for cache and non-cache data are cleaner.
- **Data store use** (sessions you can't lose, queues): `noeviction`, with memory alerts, so failures are explicit rather than silent data loss.
- With `volatile-*` policies and no keys having TTLs, Redis behaves like `noeviction`.
- Recent Redis 8.x releases document additional options, such as `allkeys-lrm`/`volatile-lrm` (least recently *modified*: only writes refresh the timestamp) and per-key protection from eviction. These are not in Redis 7 or Valkey. **Verify** against the server you actually run.

### Approximated LRU and LFU

Redis doesn't maintain a global LRU list (too much memory and work per access). Instead:

- Each object stores a 24-bit **access clock** (LRU) or a **logarithmic access counter plus decay time** (LFU) in its header.
- On eviction, Redis **samples** `maxmemory-samples` keys (default 5) and evicts the best candidate, keeping a small **eviction pool** of good candidates across rounds. Larger sample sizes approximate true LRU more closely at more CPU cost (10 is very close to true LRU).
- LFU's counter increments probabilistically (`lfu-log-factor`) and decays over time (`lfu-decay-time`), so formerly popular keys age out.

Monitor `evicted_keys` and `expired_keys` in `INFO stats`. A high eviction rate on a cache means the working set doesn't fit: increase memory, reduce value size, or shorten TTLs.

### Eviction in local caches (Caffeine)

Caffeine uses **Window TinyLFU (W-TinyLFU)**: a small admission window (LRU) for new entries, and a main region protected by a frequency sketch (Count-Min Sketch) that decides whether a newcomer is worth admitting over the eviction victim. It achieves near-optimal hit rates across workloads and resists scan pollution better than plain LRU. Bound Caffeine caches with `maximumSize` or `maximumWeight`. An unbounded local cache is a memory leak.

## Invalidation strategies

| Strategy | How | Consistency | Complexity |
|---|---|---|---|
| TTL only | Let entries expire | Stale up to TTL | Lowest |
| **Explicit delete on write (after commit)** | Writer deletes the key after the DB transaction commits | Short window (race, see caching strategies) | Low |
| **Event-driven** | Publish a change event (outbox → Kafka, or CDC with Debezium). Consumers in every service and instance evict | Near real time, decoupled from writers | Medium |
| **Broadcast for local caches** | Redis pub/sub or Kafka topic to all instances to evict L1 entries | Pub/sub is lossy: missed messages leave stale L1 until TTL | Medium |
| **Versioned keys** | Include a version in the key (`merchant:42:v17`). Writers increment the version, and readers look up the current version first | Old entries become unreachable immediately | Medium (extra lookup) |
| **Redis client-side caching** (Redis 6+, `CLIENT TRACKING`) | Server tracks which keys a client cached and sends invalidation messages | Server-assisted | Client library support required |

### Invalidating derived and aggregated data

Caches holding aggregates (a merchant's daily volume, a dashboard) depend on many rows. Options: recompute on a schedule, maintain incrementally from events (stream processing), or use short TTLs. Explicit invalidation of aggregates from every write path is fragile.

## Cache failure patterns

### Cache stampede (thundering herd, dog-piling)

A hot key expires (or is evicted or deleted). Hundreds of concurrent requests miss at once and all hit the database to recompute it.

```mermaid
sequenceDiagram
    participant R as 500 concurrent requests
    participant C as Cache
    participant D as Database
    Note over C: hot key expires
    R->>C: GET (all miss)
    R->>D: 500 identical expensive queries
    D-->>R: overloaded, slow
    R->>C: 500 SETs of the same value
```

Mitigations:

| Technique | How |
|---|---|
| **Request coalescing (single flight)** | Only one request per key recomputes. Others wait for its result. In-process: Caffeine's loading cache, `@Cacheable(sync = true)`. Across instances: a short Redis lock (`SET lock:key NX PX 5000`) around the recompute, with others briefly waiting and retrying the cache |
| **Serve stale while revalidating** | Keep a soft expiry inside the value. After it, one request refreshes in the background while others get the stale value. Hard TTL is longer |
| **Probabilistic early expiration** ("XFetch") | Each reader recomputes early with a probability that rises as expiry approaches, so one request typically refreshes before expiry |
| **Refresh-ahead** | Background refresh of known hot keys before they expire |
| **Never expire extremely hot keys** | Update them on change instead (with care) |

### Cache penetration

Requests for keys that **don't exist** in the source always miss the cache and hit the database. This can be accidental (a bug) or deliberate (an attacker querying random ids).

Mitigations: **cache negative results** (`merchant:999 → NOT_FOUND` with a short TTL), use a **Bloom filter** of valid ids in front of the cache (definitely absent ids are rejected without a lookup), validate inputs (id formats), and rate limit.

### Cache avalanche

Many keys expire at the same moment (all loaded together at startup or by a batch job with the same TTL), or the **whole cache becomes unavailable**, so a huge load falls on the database at once.

Mitigations: **TTL jitter**, staggered warm-up, a highly available cache (replication, cluster), circuit breakers and **load shedding** on the fallback path so the database survives (serve degraded responses rather than collapsing), and multi-level caching so L1 absorbs part of the load.

### Hot keys

A single key receives so much traffic that the Redis shard holding it saturates (single-threaded). Mitigations: local L1 caching for that key, replicating the value under multiple keys (`key#0..key#N`) spread across slots, reading from replicas, and detecting hot keys (`redis-cli --hotkeys` with LFU).

### Big keys

Large values or huge collections cause latency spikes, slow eviction and deletion, and uneven cluster memory. Split them and cap sizes (see [Redis Internals](redis-internals.md)).

## Summary table

| Problem | Cause | Primary fixes |
|---|---|---|
| Stampede | Hot key expires, concurrent misses | Single flight, stale-while-revalidate, early refresh |
| Penetration | Lookups for non-existent data | Negative caching, Bloom filter, validation, rate limits |
| Avalanche | Mass expiry or cache outage | TTL jitter, HA cache, circuit breaker, load shedding |
| Hot key | Skewed access | Local cache, key replication, replicas |
| Stale data | Missed or early invalidation | After-commit delete, events, TTL |

## Example: stampede-safe cache-aside with Redis

```java
public MerchantDto getMerchant(String id) {
    String key = "svc:merchant:v3:" + id;
    MerchantDto cached = cache.get(key);
    if (cached != null) return cached;

    String lockKey = "lock:" + key;
    String token = UUID.randomUUID().toString();
    boolean leader = Boolean.TRUE.equals(redis.opsForValue().setIfAbsent(lockKey, token, Duration.ofSeconds(5)));
    if (!leader) {
        // Someone else is loading: wait briefly for their result, then fall back to the source
        for (int i = 0; i < 5; i++) {
            sleepQuietly(50);
            cached = cache.get(key);
            if (cached != null) return cached;
        }
        return loadFromDb(id);                      // bounded fallback, never wait forever
    }
    try {
        MerchantDto fresh = loadFromDb(id);
        Duration ttl = Duration.ofSeconds(300 + ThreadLocalRandom.current().nextInt(60));   // jitter
        cache.put(key, fresh == null ? MerchantDto.NOT_FOUND : fresh, fresh == null ? Duration.ofSeconds(30) : ttl);
        return fresh;
    } finally {
        releaseIfOwner(lockKey, token);             // Lua compare-and-delete (see Distributed Locks)
    }
}
```

The lock here is an **efficiency** lock: if it fails or expires, the worst outcome is a few duplicate loads, which is acceptable. Correctness-critical locking is a different problem (see [Distributed Locks](distributed-locks.md)).

## Real-world backend examples

- **Merchant config cache:** `allkeys-lfu` on a dedicated cache cluster, 5-minute TTL with jitter, after-commit eviction events over Kafka consumed by all services, and L1 Caffeine with 30-second TTL.
- **Card BIN lookups under attack:** randomised BINs causing penetration. Fixed with negative caching and a Bloom filter of known BIN ranges.
- **Daily FX rate refresh at midnight** caused an avalanche because all currency pair keys expired together. Fixed with jittered TTLs and refresh-ahead.
- **Rate limiter and cache sharing a Redis with `allkeys-lru`:** under memory pressure, rate-limit buckets were evicted, letting abusive clients through. Fixed by separating instances (or using `volatile-lru` with TTLs only on cache keys).

## Common mistakes and misconceptions

- **Running a cache with the default `noeviction`** and getting write errors at the memory limit.
- **Mixing cache and must-keep data with an `allkeys-*` policy.**
- **"Redis LRU is exact."** It's sampled and approximate.
- **Same TTL for everything.**
- **Unbounded local caches.**
- **Assuming pub/sub invalidation is reliable.** It's at-most-once.
- **Locks for stampede protection without timeouts or fallbacks.**

## Interview questions

<details>
<summary>1. What eviction policies does Redis support and which would you choose?</summary>

`noeviction` (default, errors on writes at the limit), `allkeys-lru`/`lfu`/`random` (any key), and `volatile-lru`/`lfu`/`random`/`ttl` (only keys with TTL). For a dedicated cache: `allkeys-lru` or `allkeys-lfu`. For an instance mixing cache entries with data that must persist: `volatile-*` with TTLs only on cache keys, or better, separate instances. For a data store: `noeviction` with alerts.
</details>

<details>
<summary>2. How does Redis implement LRU and LFU?</summary>

Approximately. Each object stores an access timestamp (LRU) or a logarithmic, decaying frequency counter (LFU). When eviction is needed, Redis samples a few keys (`maxmemory-samples`, default 5), keeps a pool of the best candidates, and evicts the best one. Higher sample sizes approach true LRU at higher CPU cost.
</details>

<details>
<summary>3. What is a cache stampede and how do you prevent it?</summary>

When a hot key expires or is invalidated, many concurrent requests miss and simultaneously recompute it from the source, overloading it. Prevent it with request coalescing (one loader per key, others wait: loading caches, `sync = true`, or a short Redis lock across instances), serving stale data while one request refreshes, probabilistic early refresh, refresh-ahead for known hot keys, and TTL jitter.
</details>

<details>
<summary>4. Cache penetration vs avalanche?</summary>

Penetration is repeated requests for data that doesn't exist, which always miss and hit the database. Fix with negative caching, Bloom filters, validation and rate limiting. An avalanche is a mass of keys expiring at once or the cache going down, sending a flood of load to the database. Fix with TTL jitter, staggered warm-up, a highly available cache, circuit breakers and load shedding on fallback paths.
</details>

<details>
<summary>5. How do you invalidate local caches across many instances?</summary>

Broadcast an invalidation message after the source change commits, via Redis pub/sub (lossy) or a Kafka topic (durable, each instance using its own consumer group or reading as a broadcast), and evict the key on each instance. Keep local TTLs short as a backstop for missed messages. Alternatively, use versioned keys or Redis client-side caching with server-assisted invalidation.
</details>

<details>
<summary>6. Why add jitter to TTLs?</summary>

Keys created at the same time with the same TTL expire at the same time, producing synchronized misses and a load spike on the source (an avalanche or a periodic stampede). Random jitter spreads expirations out.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Every day at 00:00 database CPU spikes to 100% for a few minutes.</summary>

Likely synchronized expiry: a batch job or startup loaded many keys with the same TTL (24 hours), or caches are flushed nightly, so they all expire together and stampede the database. Add TTL jitter, refresh-ahead for hot keys, request coalescing on misses, and stagger any nightly reloads.
</details>

<details>
<summary>Scenario B: A bot sends thousands of requests for random merchant ids, and the database is overloaded although Redis is healthy.</summary>

Cache penetration: every id misses the cache because the data doesn't exist. Validate id format early, cache negative results briefly, add a Bloom filter of valid merchant ids, and rate limit or block the client at the gateway.
</details>

## What an SDE-2 should know

- TTL design, jitter, negative caching.
- Redis eviction policies, the default, and how to choose. Approximated LRU and LFU.
- Caffeine's W-TinyLFU at a high level, and bounding local caches.
- Invalidation strategies: after-commit delete, events, broadcast, versioned keys, client-side caching.
- Stampede, penetration, avalanche, hot and big keys, with mitigations.

## Quick revision summary

- TTL on every key, with jitter. Negative caching for misses.
- Redis default policy = `noeviction`. Pure caches: `allkeys-lru`/`lfu`. Mixed: `volatile-*` or separate instances.
- LRU/LFU are sampled approximations (`maxmemory-samples` 5).
- Invalidate after commit. Events or CDC for cross-service. Broadcast for L1 (pub/sub is lossy).
- Stampede: single flight, stale-while-revalidate, early refresh. Penetration: negative cache, Bloom filter. Avalanche: jitter, HA, load shedding.

## Sources

- Redis documentation, Key eviction: https://redis.io/docs/latest/develop/reference/eviction/
- Redis documentation, Client-side caching: https://redis.io/docs/latest/develop/reference/client-side-caching/
- Redis documentation, `EXPIRE` (how Redis expires keys): https://redis.io/docs/latest/commands/expire/
- Caffeine wiki, Efficiency (W-TinyLFU): https://github.com/ben-manes/caffeine/wiki/Efficiency
- Einziger, Friedman, Manes, "TinyLFU: A Highly Efficient Cache Admission Policy": https://arxiv.org/abs/1512.00727
- Vattani, Chierichetti, Lowenstein, "Optimal Probabilistic Cache Stampede Prevention" (VLDB 2015): https://www.vldb.org/pvldb/vol8/p886-vattani.pdf
- Nishtala et al., "Scaling Memcache at Facebook" (thundering herds and leases): https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala
- Spring Framework reference, Cache abstraction (`sync` attribute): https://docs.spring.io/spring-framework/reference/integration/cache/annotations.html
