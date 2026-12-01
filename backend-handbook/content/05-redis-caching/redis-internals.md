# Redis Internals and Data Structures

**Priority: Must know.** Redis is in almost every backend: cache, rate limiter, session store, idempotency guard, leaderboard, lock service. Interviewers ask why it is fast despite being single-threaded, what data structures it offers and how they're encoded, which commands are dangerous in production, and how atomicity works with pipelines, `MULTI` and Lua. Caching patterns are in [Caching Strategies](caching-strategies.md), and durability and HA in [Persistence, Replication, Sentinel and Cluster](persistence-replication.md).

Versions: Redis 7.x and 8.x. Notes on licensing and the Valkey fork are at the end.

## What Redis is

Redis is an **in-memory data structure server**. Clients send commands over TCP (RESP protocol), and Redis executes them against typed values held in RAM, optionally persisting to disk. It's not just a key-value store: values are strings, lists, hashes, sets, sorted sets, streams and more, each with atomic server-side operations.

## Why it's fast

1. **Everything is in memory:** no disk access on the request path (persistence is done in the background).
2. **Single-threaded command execution:** one main thread executes commands from all clients sequentially, using an event loop over non-blocking sockets (`epoll`/`kqueue`). There are no locks, no context switches between commands, and **every command is atomic**.
3. **Efficient data structures** with compact encodings for small values.
4. **Simple protocol** and pipelining support.

Typical latency for simple commands is sub-millisecond on the server. The network round trip usually dominates.

### "Single-threaded" more precisely

| Work | Thread |
|---|---|
| Command execution | **Main thread** (one per Redis process) |
| Network I/O (read and write sockets, parse) | Main thread by default. **I/O threads** (Redis 6+, `io-threads`) can parallelise reading and writing for high-throughput workloads, while execution stays single-threaded |
| Persistence (RDB snapshots, AOF rewrite) | **Forked child process** |
| Lazy freeing of large values (`UNLINK`, `lazyfree-*` options) | Background threads |
| AOF fsync | Background thread (with `everysec`) |

Consequences:

- One slow command **blocks every other client**. An O(N) command over a large key (or `KEYS *`) causes latency spikes for everyone.
- One Redis process uses about one CPU core for execution. Scale CPU by **sharding** (Redis Cluster) or running more instances, not by adding cores to one instance.
- Atomicity of individual commands comes for free. This is why `INCR`, `SET NX` and Lua scripts are used for counters, locks and rate limiters.

```mermaid
flowchart LR
    C1[Client 1] --> EL
    C2[Client 2] --> EL
    C3[Client N] --> EL
    subgraph Redis process
      EL[Event loop<br/>epoll] --> Q[Command queue]
      Q --> EX[Single execution thread<br/>one command at a time]
      EX --> MEM[(In-memory dataset)]
      EX -. fork .-> BG[Child: RDB / AOF rewrite]
    end
```

## Data structures, use cases and complexity

| Type | What it is | Key commands (complexity) | Backend uses |
|---|---|---|---|
| **String** | Binary-safe value up to 512 MB. Also integers and floats | `GET`/`SET` O(1), `INCR`/`INCRBY` O(1), `SETNX`, `SET ... NX PX`, `GETDEL`, `MGET` O(N) | Cache entries (JSON), counters, rate limits, idempotency keys, locks |
| **Hash** | Field → value map in one key | `HGET`/`HSET` O(1), `HINCRBY`, `HGETALL` O(N) | Objects with partial updates (session attributes, per-merchant counters) |
| **List** | Ordered sequence (quicklist) | `LPUSH`/`RPOP` O(1), `LRANGE` O(S+N), `BLPOP` (blocking) | Simple queues, recent items. For reliable queues prefer streams |
| **Set** | Unordered unique strings | `SADD`/`SISMEMBER` O(1), `SINTER` O(N·M), `SMEMBERS` O(N) | Dedupe sets, tags, membership |
| **Sorted set (ZSET)** | Unique members with a score, ordered by score | `ZADD`/`ZINCRBY` O(log N), `ZRANGE`/`ZRANGEBYSCORE` O(log N + M), `ZRANK` O(log N) | Leaderboards, sliding-window rate limits (timestamps as scores), delayed job queues, top-K |
| **Stream** | Append-only log of entries with ids, consumer groups, acknowledgements | `XADD` O(1), `XREADGROUP`, `XACK`, `XPENDING`, `XAUTOCLAIM` | Lightweight event streams and work queues with at-least-once delivery |
| **Bitmap** | String treated as a bit array | `SETBIT`/`GETBIT` O(1), `BITCOUNT` | Daily active users, feature flags per user id |
| **HyperLogLog** | Probabilistic distinct count, about 12 KB per key, standard error ≈ 0.81% | `PFADD`, `PFCOUNT` | Unique visitors, distinct cards per merchant (approximate) |
| **Geospatial** | Sorted set with geohash scores | `GEOADD`, `GEOSEARCH` | Nearby merchants or ATMs |
| Pub/Sub | Fire-and-forget messaging, no persistence | `PUBLISH`, `SUBSCRIBE` | Cache invalidation broadcasts (lossy) |

Redis 8 bundles JSON, search and query, time series, and probabilistic structures (Bloom and Cuckoo filters, Count-Min Sketch, Top-K) into Redis Open Source, which were previously separate modules. **Verify** availability in your distribution (Valkey and managed services differ).

### Internal encodings

Redis picks compact encodings for small values and converts to general structures when thresholds are exceeded. You can check with `OBJECT ENCODING key`.

| Type | Small encoding | Large encoding | Threshold settings (examples) |
|---|---|---|---|
| String | `int` (integers), `embstr` (short strings, one allocation) | `raw` (SDS: simple dynamic string with length, binary safe) | 44 bytes for embstr |
| List | `listpack` (Redis 7.2+, contiguous memory) | `quicklist` (linked list of listpacks) | `list-max-listpack-size` |
| Hash | `listpack` | `hashtable` | `hash-max-listpack-entries` (128), `hash-max-listpack-value` (64 bytes) |
| Set | `intset` (all integers), `listpack` (7.2+) | `hashtable` | `set-max-intset-entries` (512) |
| Sorted set | `listpack` | **skip list + hash table** (hash for O(1) score lookup by member, skip list for ordered range queries) | `zset-max-listpack-entries` (128) |

Redis 7 replaced the older **ziplist** encoding with **listpack**. Exact thresholds and defaults vary by version. Check `CONFIG GET *-max-*`.

Why it matters: storing many small objects as **hashes within the listpack threshold** uses much less memory than separate string keys (each key has per-key overhead for the dictionary entry, object header and expiry metadata).

### The keyspace and rehashing

The keyspace is a hash table (dict). When it grows, Redis **rehashes incrementally**: it keeps two tables and moves a few buckets on each operation (and in a background cron), so resizing never blocks for long. This is a nice contrast with Java's `HashMap`, which resizes all at once (see [HashMap internals](../02-java-jvm/hashmap-internals.md)).

## Expiration

Keys can have a TTL (`EXPIRE`, `PEXPIRE`, `SET key v EX 60`). Redis removes expired keys in two ways:

1. **Passive (lazy):** when a client accesses a key, Redis checks the expiry and deletes it if expired.
2. **Active:** a periodic task (driven by the `hz` setting, 10 times per second by default) samples keys that have TTLs and deletes expired ones. If a large fraction of the sample is expired, it repeats, within a CPU time budget.

Consequences: expired keys may consume memory for a while, a sudden mass expiry causes extra CPU work, and **replicas don't expire keys independently**: the primary sends `DEL` commands to replicas when keys expire (replicas hide logically expired keys on read).

Other details: `SET` without `KEEPTTL` removes the existing TTL, `PERSIST` removes a TTL, and Redis 7 added `EXPIRE ... NX|XX|GT|LT` options.

## Atomicity tools

| Tool | Atomic? | Isolation | Notes |
|---|---|---|---|
| Single command | Yes | Yes | `INCR`, `SET NX`, `HINCRBY`, `ZADD` are atomic |
| **Pipelining** | **No** | No | Client sends many commands without waiting for each reply. Reduces round trips only. Other clients' commands can interleave |
| **`MULTI`/`EXEC`** | Commands execute as one block with no interleaving | Yes during execution | **No rollback**: if a command fails at runtime (wrong type), the others still run. Commands are queued, so you can't use a read result inside the transaction |
| **`WATCH`** + `MULTI`/`EXEC` | Optimistic check-and-set | | `EXEC` aborts (returns nil) if a watched key changed. Retry in the client |
| **Lua scripts** (`EVAL`/`EVALSHA`), **Functions** (Redis 7) | **Yes**: the script runs atomically, nothing else executes meanwhile | Yes | Read-compute-write logic on the server. Keep scripts short, because they block the server. Declare all keys in `KEYS[]` (required for Cluster) |

```lua
-- Idempotency guard: store the first response for a key, return the existing one for duplicates
-- KEYS[1] = idem:{merchant}:{key}, ARGV[1] = fingerprint, ARGV[2] = ttl seconds
local existing = redis.call('GET', KEYS[1])
if existing then return existing end
redis.call('SET', KEYS[1], 'IN_PROGRESS|' .. ARGV[1], 'EX', ARGV[2])
return false
```

## Dangerous commands and patterns in production

| Command / pattern | Problem | Use instead |
|---|---|---|
| `KEYS pattern` | O(N) over the whole keyspace, blocks the server | `SCAN` (cursor-based, incremental) |
| `FLUSHALL`, `FLUSHDB` (sync) | Blocks while freeing memory | `ASYNC` variants. Rename or disable via ACLs |
| `HGETALL`, `SMEMBERS`, `LRANGE 0 -1` on big keys | Large replies, long execution | `HSCAN`, `SSCAN`, bounded ranges |
| `DEL` on a huge key | Freeing millions of elements blocks | `UNLINK` (frees in the background) |
| **Big keys** (MB-sized values, collections with millions of elements) | Latency spikes, uneven memory across cluster shards, slow migrations and replication | Split into smaller keys, cap collection sizes |
| **Hot keys** (one key receiving a large share of traffic) | One shard and one thread saturated | Local caching, key replication with suffixes, read replicas |
| Long Lua scripts | Block everything. `busy-script` errors | Short scripts, `lua-time-limit` |
| Unbounded keys without TTL | Memory exhaustion | TTL on cache keys, memory monitoring |

Find big keys and hot keys with `redis-cli --bigkeys`, `--memkeys`, `--hotkeys` (needs an LFU policy), and `MEMORY USAGE key`. Watch latency with `SLOWLOG GET` and `LATENCY DOCTOR`.

## Clients in Java and Spring

- **Lettuce** (default in Spring Boot's `spring-boot-starter-data-redis`): Netty-based, non-blocking, **thread-safe**, so a single shared connection multiplexes commands from many threads. Pooling is optional (needed for blocking commands or `MULTI` across threads).
- **Jedis:** simpler, blocking, a connection per thread from a pool.
- **Redisson:** higher-level objects (locks, rate limiters, maps).

```java
@Service
class IdempotencyCache {
    private final StringRedisTemplate redis;
    IdempotencyCache(StringRedisTemplate redis) { this.redis = redis; }

    /** Returns true if this call claimed the key (first request). */
    boolean claim(String merchantId, String key, Duration ttl) {
        Boolean ok = redis.opsForValue()
                .setIfAbsent("idem:" + merchantId + ":" + key, "IN_PROGRESS", ttl);   // SET NX EX
        return Boolean.TRUE.equals(ok);
    }
}
```

Configure **timeouts** (`spring.data.redis.timeout`, connect timeout) explicitly. A Redis outage should fail fast, not hang request threads (see [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)). Choose serializers deliberately: `StringRedisTemplate` or JSON serializers are portable, while JDK serialization (the `RedisTemplate` default) is opaque, larger and fragile across class changes.

## Memory

- `maxmemory` sets the limit. Without it, Redis grows until the OS kills it. The eviction policy decides what happens at the limit (see [TTL, Eviction and Invalidation](eviction-invalidation.md)).
- Memory overhead per key is tens of bytes beyond the data. Millions of tiny keys cost more than the payload suggests.
- **Fragmentation:** `INFO memory` shows `mem_fragmentation_ratio`. `activedefrag` can compact memory.
- **Forking for persistence doubles memory in the worst case** (copy-on-write pages for a write-heavy workload). Leave headroom.

## Real-world backend examples

- **Idempotency keys** for payment APIs with `SET NX EX`, storing the response for 24 hours (the database unique constraint remains the source of truth, see [Idempotency](../07-distributed-systems/idempotency.md)).
- **Rate limiting** with a Lua token bucket or a sorted-set sliding window (see [Rate Limiting](../01-fundamentals/rate-limiting.md)).
- **Velocity checks** for fraud: `INCR` with TTL per card per hour, or HyperLogLog of distinct cards per device.
- **Merchant leaderboard** by daily volume with `ZINCRBY` and `ZREVRANGE`.
- **Delayed retries** with a sorted set scored by due time and a poller using `ZRANGEBYSCORE` plus atomic removal.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| `KEYS *` run in production | All clients stall | Disable via ACL, use `SCAN` |
| Big key deleted with `DEL` | Multi-second block | `UNLINK`, avoid big keys |
| Redis outage | Every cache call times out, latency spikes | Short timeouts, circuit breaker, fall back to DB with load protection |
| Memory limit reached with `noeviction` | Writes fail with OOM errors | Appropriate eviction policy for caches, monitoring |
| Hot key | One CPU core saturated | Local cache, key splitting |
| `MULTI` partial failure | Some commands applied | Validate before, use Lua for conditional logic |
| Fork during heavy writes | Memory spike, latency from fork | Headroom, disable transparent huge pages, schedule snapshots |

## Trade-offs and alternatives

| Option | Strength | Weakness |
|---|---|---|
| Redis | Rich data structures, atomic operations, mature | Single-threaded per process, memory cost, async replication |
| Memcached | Multi-threaded, simple, very fast for plain caching | Only strings, no persistence or replication built in |
| Local in-process cache (Caffeine) | Nanosecond access, no network | Per-instance, inconsistent across instances, limited by heap |
| Dragonfly, KeyDB, Garnet | Multi-threaded Redis-compatible servers | Smaller ecosystems, compatibility caveats |
| Valkey | Open-source (BSD) fork of Redis 7.2.4 under the Linux Foundation | Diverging over time from Redis |

**Licensing note:** in March 2024, Redis (from 7.4) moved from the BSD license to dual RSALv2/SSPLv1, which prompted the **Valkey** fork, now offered by several cloud providers. Redis 8 (2025) added AGPLv3 as an option. This matters for procurement and managed-service choices, not for the concepts in this chapter. **Verify** the current licensing if it's relevant to a decision.

## Common mistakes and misconceptions

- **"Single-threaded means slow."** Execution is serial but extremely fast. The risk is long commands, not throughput.
- **"Pipelining is a transaction."** It only batches round trips.
- **"`MULTI` rolls back on errors."** It doesn't.
- **Using Redis as the only store of critical data** without understanding persistence and replication guarantees.
- **No TTLs on cache keys.**
- **JDK serialization of values** in `RedisTemplate`.
- **Ignoring big and hot keys** until they cause incidents.

## Interview questions

<details>
<summary>1. Why is Redis fast if it's single-threaded?</summary>

Data lives in memory, so commands avoid disk I/O. A single thread executes commands sequentially from an event loop using non-blocking I/O multiplexing, which avoids locks and context switches and makes every command atomic. Data structures are efficient with compact encodings for small values, and the protocol is simple. Persistence runs in a forked child, and since Redis 6 network I/O can use extra threads. The limitation is that one slow command blocks all clients, and one process uses about one core for execution, so you scale out by sharding.
</details>

<details>
<summary>2. How is a sorted set implemented?</summary>

Small sorted sets use a compact listpack. Larger ones use a skip list combined with a hash table: the hash table maps members to scores for O(1) score lookups, and the skip list keeps members ordered by score for O(log N) inserts, rank queries and range scans.
</details>

<details>
<summary>3. Pipelining vs MULTI/EXEC vs Lua?</summary>

Pipelining sends many commands without waiting for replies, cutting round trips but providing no atomicity, so other clients' commands can interleave. `MULTI`/`EXEC` queues commands and executes them as a block without interleaving, but has no rollback and can't use intermediate results. `WATCH` adds optimistic concurrency. Lua scripts or functions run atomically on the server and can read, compute and write in one step, making them the tool for conditional logic such as rate limiters and lock release.
</details>

<details>
<summary>4. How does Redis expire keys?</summary>

Lazily, by checking expiry when a key is accessed, and actively, through a periodic task that samples keys with TTLs and deletes expired ones, repeating when many in the sample are expired, within a CPU budget. Replicas rely on the primary's `DEL` propagation, while hiding logically expired keys on reads.
</details>

<details>
<summary>5. Which Redis commands should you avoid in production and why?</summary>

`KEYS` (scans the whole keyspace and blocks), synchronous `FLUSHALL`/`FLUSHDB`, full reads of big collections (`HGETALL`, `SMEMBERS`, `LRANGE 0 -1`), and `DEL` on very large keys. They are O(N) and block the single execution thread. Use `SCAN` variants, bounded ranges, `UNLINK` and async flushes, and restrict dangerous commands with ACLs.
</details>

<details>
<summary>6. What are big keys and hot keys, and why do they matter?</summary>

Big keys are values or collections that are very large. They make commands, deletion, replication and cluster slot migration slow, and unbalance memory across shards. Hot keys receive a disproportionate share of traffic, saturating the single thread of the shard owning them. Detect them with `--bigkeys`, `--hotkeys` and `MEMORY USAGE`. Fix by splitting keys, caching hot keys locally in the application, or replicating them across multiple keys.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Every few minutes, Redis latency jumps from 0.3 ms to 400 ms for all clients.</summary>

Check `SLOWLOG` and `LATENCY` for slow commands: a periodic job running `KEYS`, `HGETALL` on a large hash, `DEL` of a big key, or a Lua script. Also check persistence: `BGSAVE` forks with a large dataset (fork latency in `INFO stats` as `latest_fork_usec`), AOF rewrites, transparent huge pages. Fix the offending command (SCAN, UNLINK, smaller keys), and tune or move persistence (replica-only snapshots).
</details>

<details>
<summary>Scenario B: A flash sale makes one product's cache key take 60% of Redis traffic, and one cluster node hits 100% CPU.</summary>

A hot key. Add an in-process cache (Caffeine) with a short TTL in front of Redis for that key, or replicate the value across N keys (`product:123:{0..N}`) spread over slots and pick one at random on read. Use replica reads for that key if staleness is acceptable. Detect hot keys proactively with monitoring.
</details>

## What an SDE-2 should know

- Why Redis is fast, what "single-threaded" covers, and the implications for slow commands and scaling.
- The data structures, their use cases, complexities and compact encodings.
- Expiration mechanics.
- Atomicity: single commands, pipelines, `MULTI`/`EXEC`/`WATCH`, Lua.
- Dangerous commands, big keys and hot keys.
- Client choice (Lettuce), timeouts and serialization in Spring.

## Quick revision summary

- In memory + single execution thread + event loop. Every command is atomic. One slow command blocks everyone.
- Types: string, hash, list, set, zset (skip list + hash), stream, bitmap, HyperLogLog, geo.
- Small values use listpack/intset encodings. Hashes of small fields save memory.
- Expiry: lazy on access + active sampling.
- Pipeline = fewer round trips, not atomic. `MULTI` = no rollback. Lua = atomic logic.
- Never `KEYS`. Use `SCAN`, `UNLINK`. Watch big and hot keys.
- Lettuce is thread-safe and the Boot default. Set timeouts. Avoid JDK serialization.

## Sources

- Redis documentation, Data types: https://redis.io/docs/latest/develop/data-types/
- Redis documentation, Redis keyspace and expiration (EXPIRE): https://redis.io/docs/latest/commands/expire/
- Redis documentation, Pipelining: https://redis.io/docs/latest/develop/use/pipelining/
- Redis documentation, Transactions: https://redis.io/docs/latest/develop/interact/transactions/
- Redis documentation, Scripting with Lua: https://redis.io/docs/latest/develop/interact/programmability/eval-intro/
- Redis documentation, Memory optimization: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/
- Redis documentation, Latency diagnosis: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/
- Redis documentation, `SCAN`: https://redis.io/docs/latest/commands/scan/
- Redis configuration file reference (io-threads, listpack thresholds): https://raw.githubusercontent.com/redis/redis/7.2/redis.conf
- Spring Data Redis reference: https://docs.spring.io/spring-data/redis/reference/
- Redis licensing announcement (March 2024): https://redis.io/blog/redis-adopts-dual-source-available-licensing/
- Valkey project: https://valkey.io/
