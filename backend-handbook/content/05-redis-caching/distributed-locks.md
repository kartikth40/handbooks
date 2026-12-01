# Distributed Locks

**Priority: Should know.** "How do you ensure only one instance processes something?" leads to distributed locks, and a strong answer shows you know why they're harder than they look: lock expiry during GC pauses, failover losing locks, the Redlock debate, and fencing tokens. The best answer is often "avoid a lock: use a database constraint or a conditional update". JVM-level locks are in [Threads, Synchronization, Locks and Atomics](../02-java-jvm/threads-synchronization.md).

## What and why

A **distributed lock** gives mutual exclusion across processes or machines: at most one holder at a time for a named resource.

Two very different purposes (Martin Kleppmann's distinction):

| Purpose | If the lock fails | Example | Requirement |
|---|---|---|---|
| **Efficiency** | Some work is done twice. Annoying but harmless | Only one instance should rebuild a cache entry or run a report | A simple Redis lock is fine |
| **Correctness** | Data corruption, double payment, lost money | Only one worker may debit an account or submit a payout | Needs strong guarantees **and** protection at the resource (fencing, constraints). A Redis lock alone is not enough |

Always ask first: **which kind is this?**

## The basic Redis lock

### Acquire

```
SET lock:payout:po_123 <unique-token> NX PX 30000
```

- `NX`: set only if absent, so only one client succeeds.
- `PX 30000`: auto-expire after 30 s so a crashed holder doesn't block forever.
- `<unique-token>`: a random value identifying this holder (a UUID), needed for safe release.

Older patterns using `SETNX` followed by `EXPIRE` are broken: a crash between the two commands leaves a lock without expiry.

### Release: compare-and-delete

```lua
-- KEYS[1] = lock key, ARGV[1] = token
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
else
    return 0
end
```

Releasing with a plain `DEL` is a bug: if your lock already expired and another client acquired it, you'd delete *their* lock. The Lua script makes check-and-delete atomic.

```java
@Component
class RedisLock {
    private static final RedisScript<Long> RELEASE = RedisScript.of(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        Long.class);
    private final StringRedisTemplate redis;
    RedisLock(StringRedisTemplate redis) { this.redis = redis; }

    Optional<String> tryAcquire(String name, Duration ttl) {
        String token = UUID.randomUUID().toString();
        Boolean ok = redis.opsForValue().setIfAbsent("lock:" + name, token, ttl);
        return Boolean.TRUE.equals(ok) ? Optional.of(token) : Optional.empty();
    }

    void release(String name, String token) {
        redis.execute(RELEASE, List.of("lock:" + name), token);
    }
}
```

## Why this is not safe for correctness

### Problem 1: the lock can expire while you still think you hold it

```mermaid
sequenceDiagram
    participant A as Client A
    participant R as Redis
    participant B as Client B
    participant S as Storage (DB / PSP)
    A->>R: SET lock NX PX 10s (OK)
    Note over A: Long GC pause / network stall / slow PSP call: 15 s
    Note over R: Lock expires at 10 s
    B->>R: SET lock NX PX 10s (OK)
    B->>S: write (B believes it holds the lock)
    A->>S: write (A resumes, still believes it holds the lock)
    Note over S: Both wrote: mutual exclusion violated
```

Any process can pause for longer than the TTL: stop-the-world GC, container CPU throttling, VM migration, page faults, or simply a slow downstream call. The holder can't reliably detect this before acting, because checking "do I still hold the lock?" and then writing is itself racy.

**Extending the lease** (a watchdog that periodically renews the TTL while the holder is alive, as Redisson does) reduces the chance but doesn't remove it: a pause can still outlast the renewal interval.

### Problem 2: failover loses locks

Redis replication is **asynchronous**. Client A acquires the lock on the primary. The primary crashes before replicating the key. A replica is promoted without the lock, and client B acquires it. Two holders. (`WAIT` can wait for replicas to acknowledge, but doesn't make the system strongly consistent.)

### Problem 3: clocks

TTLs depend on time passing at similar rates. Redis uses a monotonic clock for expiry in recent versions, but algorithms involving multiple nodes and client-side elapsed time (Redlock) are sensitive to clock jumps and drift.

## Fencing tokens: the real fix for correctness

Have the lock service issue a **monotonically increasing token** with each acquisition, and make the **protected resource reject writes carrying an older token** than one it has already seen.

```mermaid
sequenceDiagram
    participant A as Client A
    participant L as Lock service
    participant B as Client B
    participant S as Storage
    A->>L: acquire → token 33
    Note over A: long pause, lease expires
    B->>L: acquire → token 34
    B->>S: write(token=34) accepted, store remembers 34
    A->>S: write(token=33) REJECTED (33 < 34)
```

In a database this is natural:

```sql
UPDATE payouts
SET status = 'SUBMITTED', fence = :token
WHERE id = :payoutId AND fence < :token;      -- stale holders affect 0 rows
```

Fencing requires the storage system's cooperation, and a lock service that provides monotonic tokens: ZooKeeper (`zxid` or the znode version), etcd (the key's revision), or a database sequence. A plain Redis `SET NX` doesn't give monotonic fencing tokens by itself (an `INCR` counter could, but then it inherits Redis's replication caveats).

## Redlock

**Redlock** is the algorithm proposed by Redis's author for a fault-tolerant lock using **N independent Redis primaries** (typically 5, no replication between them):

1. Record the current time.
2. Try to acquire the lock on all N instances sequentially (`SET NX PX`) with a small per-instance timeout.
3. The lock is acquired if a **majority** (N/2 + 1) succeeded **and** the total elapsed time is less than the lock validity.
4. The effective validity is the TTL minus elapsed time (and a clock-drift allowance).
5. On failure, release on all instances.

### The debate

- **Martin Kleppmann** ("How to do distributed locking", 2016) argued Redlock is unsafe for correctness: it depends on timing assumptions (bounded pauses, network delays and clock drift) that real systems violate, and it provides no fencing tokens, so a paused client can still corrupt data. His conclusion: for efficiency use a single Redis instance; for correctness use a consensus system plus fencing.
- **Salvatore Sanfilippo (antirez)** replied ("Is Redlock safe?") that the algorithm is reasonable under its stated assumptions, that monotonic clock use addresses some concerns, and that fencing could be layered with other mechanisms.

The interview-ready position: **Redlock adds availability over a single node for efficiency locks, but no lock based on leases and timeouts is safe for correctness without fencing at the resource.** For correctness-critical mutual exclusion, prefer a consensus-based coordinator (ZooKeeper, etcd) with fencing, or eliminate the lock with database guarantees.

## Often you don't need a distributed lock

| Goal | Better approach |
|---|---|
| Process each payment exactly once | **Unique constraint** on an idempotency key or a natural key. Concurrent duplicates fail one insert |
| Only one transition PENDING → PROCESSING | **Conditional update**: `UPDATE ... SET status='PROCESSING' WHERE id=? AND status='PENDING'`, check affected rows |
| Serialise updates to one account | **Row lock** (`SELECT ... FOR UPDATE`) or optimistic `@Version` in the database that holds the data |
| Distribute work items among workers | `SELECT ... FOR UPDATE SKIP LOCKED` (see [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)) or Kafka partitions (one consumer per partition) |
| One instance runs a scheduled job | **ShedLock** (database or Redis based) for efficiency, plus idempotent job logic |
| Leader election for a singleton worker | Kubernetes Lease objects, ZooKeeper/etcd, or Kafka's consumer group (single partition) |

The pattern: put mutual exclusion **where the data lives**, so the same transaction both checks and writes.

## Libraries

### Redisson

```java
RLock lock = redisson.getLock("lock:merchant-settlement:" + merchantId);
if (lock.tryLock(0, TimeUnit.SECONDS)) {                 // wait time 0, lease managed by watchdog
    try {
        settle(merchantId);
    } finally {
        if (lock.isHeldByCurrentThread()) lock.unlock();
    }
}
```

- Reentrant locks, fair locks, read-write locks, semaphores, `RedissonMultiLock`, and a Redlock-style implementation (deprecated in recent versions).
- **Watchdog:** if you don't specify a lease time, Redisson renews the lock every `lockWatchdogTimeout / 3` (default timeout 30 s) while the holder's JVM is alive. If the JVM dies, renewal stops and the lock expires. A long pause can still let the lease expire.
- Specifying an explicit lease time disables the watchdog: the lock expires at that time regardless.

### ShedLock

Ensures a `@Scheduled` task runs on at most one instance at a time, using a lock record in a database, Redis, Mongo or ZooKeeper, with `lockAtMostFor` (safety TTL) and `lockAtLeastFor` (prevent rapid re-runs).

```java
@Scheduled(cron = "0 */5 * * * *")
@SchedulerLock(name = "reconcilePendingPayments", lockAtMostFor = "4m", lockAtLeastFor = "30s")
public void reconcile() { ... }   // must still be idempotent: ShedLock is an efficiency lock
```

## Choosing a lock service

| Service | Guarantee | Fencing | Typical use |
|---|---|---|---|
| Single Redis `SET NX PX` | Best effort. Lost on failover or with long pauses | No | Efficiency locks |
| Redlock | Better availability. Still timing-dependent | No | Efficiency locks needing HA |
| Database row or advisory lock | Strong while the transaction or session holds it | The row version works as a fence | Coordination near your data |
| ZooKeeper (ephemeral sequential znodes) | Consensus-based, session-bound | zxid / version | Correctness-critical coordination |
| etcd (leases + revisions) | Raft consensus | Revision numbers | Kubernetes-native coordination, leader election |
| Kubernetes Lease | Built on etcd | Resource version | Leader election for controllers and workers |

## Real-world backend examples

- **Payout submission:** no Redis lock. A conditional DB update claims the payout (`status = 'SUBMITTING' WHERE status = 'APPROVED'`), the PSP call uses an idempotency key, and a reconciliation job resolves stuck payouts.
- **Nightly settlement file generation:** ShedLock in PostgreSQL so only one instance runs it, plus idempotent output (deterministic file name, overwrite-safe).
- **Cache rebuild for a hot key:** short Redis `SET NX PX` to avoid stampedes (efficiency).
- **Leader for an outbox relay** that must run as a single instance: Kubernetes Lease-based leader election, or simply `SKIP LOCKED` workers so no leader is needed.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Holder pauses past TTL | Two holders | Fencing tokens, or design without locks |
| Redis failover before replication | Lock lost, two holders | Don't rely on Redis locks for correctness |
| Holder crashes without release | Lock held until TTL | TTL, watchdog |
| TTL too short for the work | Lock expires mid-work | Watchdog renewal, or a lease longer than the max work time, plus fencing |
| TTL too long | Recovery delayed after crashes | Balance with renewal |
| Release by the wrong client | Deletes another holder's lock | Token + Lua compare-and-delete |
| Lock service outage | Work stops (fail-closed) or proceeds unsafely (fail-open) | Decide explicitly per use case |
| Session advisory lock on a pooled connection | Lock attached to a reused connection | Transaction-scoped advisory locks |

## Common mistakes and misconceptions

- **`SETNX` + `EXPIRE` as two commands.**
- **`DEL` to release without checking ownership.**
- **"Redlock makes Redis locks safe."** Not for correctness without fencing.
- **Using a lock where a unique constraint or conditional update would do.**
- **No TTL, or a TTL shorter than the work.**
- **Doing the protected work in another system that doesn't check fencing tokens.**

## Interview questions

<details>
<summary>1. How do you implement a distributed lock with Redis?</summary>

Acquire with `SET key <random-token> NX PX <ttl>` so only one client succeeds and the lock expires if the holder dies. Release with a Lua script that deletes the key only if it still holds your token, so you never delete someone else's lock. Optionally renew the TTL while working (a watchdog). This is fine for efficiency locks. For correctness it isn't safe on its own, because the lease can expire during a pause and locks can be lost on failover.
</details>

<details>
<summary>2. Why are lease-based locks unsafe for correctness?</summary>

The holder can't know its lease has expired: a GC pause, CPU throttling or slow I/O can last longer than the TTL, during which another client acquires the lock, and when the first client resumes it still acts as the holder. Asynchronous replication in Redis can also drop a lock during failover. Without a mechanism at the protected resource to reject stale holders, mutual exclusion can be violated.
</details>

<details>
<summary>3. What is a fencing token?</summary>

A monotonically increasing number issued with each lock acquisition. Every write to the protected resource carries the token, and the resource rejects writes with a token lower than the highest it has seen. A paused former holder with an old token can then no longer corrupt data, even if it believes it still holds the lock. It needs a lock service that issues monotonic tokens (ZooKeeper, etcd, a DB sequence) and a resource that checks them.
</details>

<details>
<summary>4. What is Redlock and what's the controversy?</summary>

Redlock acquires the same lock on a majority of N independent Redis primaries within a bounded time and treats the lock as valid for the TTL minus elapsed time. Kleppmann argued that it relies on timing assumptions (bounded process pauses, network delay, clock drift) and lacks fencing, so it can't guarantee safety for correctness. Antirez argued it's sound under its assumptions. The practical takeaway: fine for efficiency, and for correctness use consensus systems plus fencing, or database-level guarantees.
</details>

<details>
<summary>5. How would you ensure a scheduled job runs on only one instance?</summary>

Use ShedLock (database or Redis lock with a safety TTL) or leader election (Kubernetes Lease), and make the job idempotent so an occasional double run is harmless. If the job modifies critical data, use conditional updates or claims in the database to make each unit of work processed once.
</details>

<details>
<summary>6. How do you prevent two instances from processing the same payment without a distributed lock?</summary>

Let the database arbitrate: a unique constraint on the idempotency key so duplicate inserts fail, and conditional state transitions (`UPDATE ... WHERE status = 'PENDING'`, checking affected rows) so only one worker claims each payment. Distribute work with `SKIP LOCKED` or Kafka partitioning by payment id. Make external calls idempotent with the PSP's idempotency keys.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A team uses a Redis lock with a 10-second TTL around "debit wallet and call PSP". Rarely, customers are charged twice.</summary>

Sometimes the PSP call takes longer than 10 s (or the JVM pauses), the lock expires, a retry acquires it and charges again. Remove the lock from the correctness path: claim the payment with a conditional DB update, use the PSP's idempotency key for the charge, record the outcome transactionally, and reconcile pending payments. If a lock remains for efficiency, renew it with a watchdog, but never rely on it for correctness.
</details>

<details>
<summary>Scenario B: Choose a mechanism for a singleton "payout batch submitter" that must never submit the same batch twice.</summary>

Don't depend on single-instance guarantees. Make submission idempotent and fenced: each batch row carries a status and version, a worker claims it with a conditional update incrementing the version, and the bank submission uses the batch id as an idempotency reference. Leader election (Kubernetes Lease or etcd) can reduce wasted work, but correctness comes from the claim and idempotent submission.
</details>

## What an SDE-2 should know

- Efficiency vs correctness locks.
- Correct Redis acquire (`SET NX PX` with a token) and release (Lua compare-and-delete).
- Why leases fail: pauses, failover, clocks. Fencing tokens as the fix.
- Redlock and the debate, summarised fairly.
- Database alternatives: unique constraints, conditional updates, row locks, `SKIP LOCKED`.
- Redisson watchdog and ShedLock behaviour.

## Quick revision summary

- Acquire: `SET key token NX PX ttl`. Release: Lua `if GET == token then DEL`.
- Efficiency locks: Redis is fine. Correctness locks: need consensus + fencing, or no lock at all.
- Pauses and async failover break lease-based locks.
- Fencing token = monotonic number checked by the resource.
- Redlock: majority of N masters. Controversial for correctness.
- Prefer unique constraints, conditional updates, row locks, `SKIP LOCKED`, idempotency keys.

## Sources

- Redis documentation, Distributed locks with Redis (Redlock): https://redis.io/docs/latest/develop/use/patterns/distributed-locks/
- Redis documentation, `SET` command (NX, PX): https://redis.io/docs/latest/commands/set/
- Martin Kleppmann, "How to do distributed locking" (2016): https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Salvatore Sanfilippo, "Is Redlock safe?" (2016): http://antirez.com/news/101
- Redisson documentation, Locks and synchronizers: https://redisson.org/docs/data-and-services/locks-and-synchronizers/
- ShedLock: https://github.com/lukas-krecan/ShedLock
- Apache ZooKeeper recipes, Locks: https://zookeeper.apache.org/doc/r3.9.3/recipes.html#sc_recipes_Locks
- Apache Curator, Shared reentrant lock recipe: https://curator.apache.org/docs/recipes-shared-reentrant-lock/
- etcd documentation, Concurrency API (locks and leases): https://etcd.io/docs/latest/dev-guide/api_concurrency_reference_v3/
- Kubernetes documentation, Leases: https://kubernetes.io/docs/concepts/architecture/leases/
