# Persistence, Replication, Sentinel and Cluster

**Priority: Should know.** When Redis holds anything beyond a disposable cache (idempotency keys, rate-limit state, sessions, locks, streams), you must know what survives a restart, what a failover can lose, and how Redis Cluster distributes keys. Interviewers commonly ask RDB vs AOF, whether Redis replication is synchronous, and how hash slots work. Theory of replication and consistency is in [Replication, Partitioning and Consistent Hashing](../07-distributed-systems/replication-partitioning.md).

## Persistence

Redis keeps the dataset in memory. Persistence options decide how much survives a restart or crash.

### RDB snapshots

- A **point-in-time snapshot** of the whole dataset written to a compact binary file (`dump.rdb`).
- Triggered by `save` rules (`save 3600 1 300 100 60 10000`: after N seconds if at least M changes), `BGSAVE`, or on replication sync.
- **`BGSAVE` forks** a child process. The child writes the snapshot from its copy of memory while the parent keeps serving. The OS **copy-on-write** mechanism shares pages until the parent modifies them.

| Pros | Cons |
|---|---|
| Compact, fast to load at restart | **Data loss** since the last snapshot (minutes) |
| Minimal impact on the main thread (work in the child) | `fork()` on a large dataset can take tens to hundreds of milliseconds (latency spike) and copy-on-write can **nearly double memory** under heavy writes |
| Good for backups and disaster recovery | |

### AOF (append-only file)

- Logs every write command. On restart Redis replays the log.
- **`appendfsync`** controls durability:

| Setting | Behaviour | Potential loss |
|---|---|---|
| `always` | fsync after every write | Minimal, at high latency cost |
| **`everysec`** (default when AOF is on) | fsync once per second in a background thread | About 1 second of writes |
| `no` | Let the OS flush (typically every ~30 s on Linux) | More |

- **AOF rewrite** (`BGREWRITEAOF`, automatic based on growth) compacts the log by writing the minimal command set for the current dataset, also via a forked child.
- Since Redis 7, AOF is **multi-part**: a base file plus incremental files tracked by a manifest.
- With **`aof-use-rdb-preamble yes`** (default), the base file is in RDB format, giving fast loading plus AOF's durability (the "hybrid" approach).

### Choosing

| Use | Persistence |
|---|---|
| Pure cache (can be rebuilt from the source) | None, or RDB for faster warm restarts |
| Rate limits, short-lived idempotency keys | RDB or AOF `everysec`. Brief loss is usually tolerable |
| Sessions, data you'd rather not lose | AOF `everysec` + RDB, plus replication |
| Data that must never be lost | **Don't use Redis as the only system of record.** Use a database, or a Redis-compatible service with a durable transaction log (Amazon MemoryDB is one example) |

Persistence happens on one node. A disk failure loses that node's files, which is why you also need replication and backups.

## Replication

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Primary
    participant R as Replica
    C->>P: SET k v
    P-->>C: OK (acknowledged immediately)
    P->>R: propagate command stream (asynchronously)
    Note over R: Applies after a delay (usually small)
```

- Primary-replica, **asynchronous** by default. The primary acknowledges writes before replicas receive them.
- **Initial sync:** the replica connects, and the primary sends an RDB snapshot (forking, or diskless replication streaming directly over the socket) followed by buffered writes.
- **Partial resynchronisation (`PSYNC`):** after a brief disconnect, a replica continues from its offset if the primary's **replication backlog** (a circular buffer, `repl-backlog-size`) still holds the missing data. Otherwise a full resync happens, which is expensive for large datasets. Size the backlog for expected disconnections.
- Replicas are read-only by default and can serve reads, with replication lag (stale reads).
- **`WAIT numreplicas timeout`** blocks until the given number of replicas acknowledge the client's previous writes. It reduces the loss window but **doesn't make Redis strongly consistent**: a failover can still promote a replica that didn't receive the write, and a timeout doesn't undo the write.
- `min-replicas-to-write` / `min-replicas-max-lag` make the primary refuse writes when too few replicas are connected and recent, which bounds the damage of a partitioned primary.

## Sentinel: high availability for non-clustered Redis

**Redis Sentinel** monitors a primary and its replicas, and automates failover.

```mermaid
flowchart TB
    S1[Sentinel 1] & S2[Sentinel 2] & S3[Sentinel 3] -. monitor .-> P[(Primary)]
    S1 & S2 & S3 -. monitor .-> R1[(Replica 1)]
    S1 & S2 & S3 -. monitor .-> R2[(Replica 2)]
    App[Client] -->|ask: where is the primary?| S1
    App --> P
```

1. Each Sentinel pings instances. A Sentinel that can't reach the primary for `down-after-milliseconds` marks it **subjectively down (SDOWN)**.
2. When a **quorum** of Sentinels agree, it becomes **objectively down (ODOWN)**.
3. Sentinels elect a leader among themselves (requiring a majority of Sentinels), which picks the best replica (priority, replication offset, run id) and **promotes** it, reconfiguring the others.
4. Clients ask Sentinels for the current primary address (Sentinel-aware clients such as Lettuce do this automatically).

Run at least **three Sentinels** in separate failure domains. Failover takes seconds (detection plus election). Writes acknowledged by the old primary but not replicated are **lost**, and a partitioned old primary can accept writes that are discarded when it rejoins as a replica (bounded by `min-replicas-to-write`).

## Redis Cluster: sharding plus HA

Redis Cluster partitions data across multiple primaries, each with replicas, without a proxy.

### Hash slots

- The keyspace is divided into **16,384 hash slots**. `slot = CRC16(key) mod 16384`.
- Each primary owns a subset of slots, and the mapping is shared among nodes through a **gossip** protocol (the cluster bus).
- **Hash tags:** if a key contains `{...}`, only the substring inside the braces is hashed. `{merchant:42}:balance` and `{merchant:42}:limits` land in the same slot, which enables multi-key commands and Lua scripts on them.

```mermaid
flowchart LR
    C[Cluster-aware client<br/>caches slot map] -->|slot 0-5460| A[(Primary A)]
    C -->|slot 5461-10922| B[(Primary B)]
    C -->|slot 10923-16383| D[(Primary C)]
    A --- A1[(Replica A1)]
    B --- B1[(Replica B1)]
    D --- D1[(Replica C1)]
```

### Client routing

- Clients cache the slot-to-node map. If a client sends a command to the wrong node, it gets **`MOVED slot host:port`** and updates its map.
- During slot migration (resharding), a key may already be on the target node: the source replies **`ASK`**, and the client sends `ASKING` plus the command to the target for that request only.
- Cluster-aware clients (Lettuce, Jedis cluster, Redisson) handle this, and must periodically refresh topology (Lettuce's adaptive and periodic topology refresh settings matter after failovers).

### Constraints

- **Multi-key operations** (`MGET`, `MSET`, transactions, Lua scripts touching several keys) must have all keys in **the same slot** (`CROSSSLOT` error otherwise). Design keys with hash tags where needed, but don't over-use them, because a popular tag concentrates load on one slot.
- Only database 0 (no `SELECT`).
- `KEYS` and `SCAN` operate per node.
- **Big keys and hot keys** unbalance shards: a slot moves as a unit, so one giant key can't be split across nodes.

### Failover and consistency

- Replicas detect a failed primary through gossip. When a majority of primaries agree it's failing, a replica runs an election (needs votes from a majority of primaries) and takes over its slots.
- Replication is still **asynchronous**, so acknowledged writes can be lost on failover. During a partition, a primary on the minority side keeps accepting writes until `cluster-node-timeout` expires, and those writes are lost when the partition heals. Redis Cluster favours availability and performance over strong consistency.
- By default the cluster stops serving if any slot is uncovered (`cluster-require-full-coverage yes`).

## Sentinel vs Cluster vs managed

| | Single + replicas + Sentinel | Redis Cluster | Managed (ElastiCache, Azure Cache, Memorystore, MemoryDB) |
|---|---|---|---|
| Sharding | No: one primary holds all data | Yes: 16,384 slots across primaries | Both modes offered |
| Write scaling | One primary (one core for execution) | Linear with primaries | Same as underlying mode |
| Multi-key ops | Unrestricted | Same-slot only | Same as mode |
| Failover | Sentinel quorum | Built-in elections | Managed |
| Client | Sentinel-aware | Cluster-aware | Provider endpoints |
| Durability | Async replication + persistence | Async replication + persistence | MemoryDB offers a durable multi-AZ log. Others similar to open source |

## Operational concerns

- **Fork costs:** RDB and AOF rewrite fork the process. Disable transparent huge pages (THP), leave memory headroom (writes during fork duplicate pages), and consider running persistence only on replicas.
- **Restart time:** loading a large RDB or AOF takes time. Replicas resyncing from scratch also take time and load the primary.
- **Backups:** copy RDB files off-host. Test restores.
- **Memory limits and eviction policy** still apply per node (see [Eviction and Invalidation](eviction-invalidation.md)).
- **Security:** ACLs (Redis 6+), TLS, no public exposure, rename or disable dangerous commands.

## Real-world backend examples

- **Cache cluster:** Redis Cluster with 3 primaries and 3 replicas, no persistence (rebuildable), `allkeys-lfu`, cluster-aware Lettuce client with topology refresh.
- **Rate limiting and idempotency store:** separate Redis with AOF `everysec`, replicas, and `noeviction`. The database remains authoritative for idempotency, so a lost Redis key at worst means a slower duplicate check against the database.
- **Session store for an admin portal:** Sentinel-managed primary with replicas, AOF on.
- **Hash-tagged keys** for a merchant's rate-limit buckets so a Lua script can update several of them atomically.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Crash with RDB only | Lose writes since last snapshot | AOF, or accept for caches |
| Primary fails before replicating | Acknowledged writes lost after failover | Accept for caches. Use a durable store for critical data. `WAIT`/`min-replicas` reduce but don't eliminate |
| Network partition isolates the primary (Sentinel or Cluster) | Writes to the old primary lost after healing | `min-replicas-to-write`, short timeouts, idempotent clients |
| Replica full resync loops | Primary CPU and network spikes, memory spikes | Bigger backlog, diskless sync, stable networking |
| Fork latency | Periodic latency spikes | THP off, persistence on replicas, smaller shards |
| `CROSSSLOT` errors after moving to Cluster | Multi-key commands fail | Hash tags, redesign keys |
| Stale client topology after failover | Errors until refresh | Adaptive topology refresh in the client |

## Common mistakes and misconceptions

- **"Redis replication is synchronous."** It's asynchronous. `WAIT` doesn't make it strongly consistent.
- **"AOF `always` makes Redis as durable as a database."** It improves single-node durability but async replication still loses data on failover.
- **"Redis Cluster provides strong consistency."** It doesn't. Acknowledged writes can be lost.
- **Using Redis as the system of record for money-related state.**
- **Ignoring fork memory overhead** and running Redis at 90% of RAM.
- **Non-cluster-aware clients against Redis Cluster.**

## Interview questions

<details>
<summary>1. RDB vs AOF?</summary>

RDB writes periodic point-in-time snapshots via a forked child: compact files and fast restarts, but you lose writes since the last snapshot, and forking large datasets costs latency and memory. AOF logs every write and replays it on restart, with `appendfsync` controlling loss (everysec: about one second), larger files that need rewriting, and slower restarts. Modern setups often use both, with the RDB-preamble hybrid AOF for fast loading and good durability.
</details>

<details>
<summary>2. Is Redis replication synchronous? Can you lose acknowledged writes?</summary>

It's asynchronous: the primary acknowledges before replicas receive the write. If the primary fails before replicating, the promoted replica lacks those writes, so they're lost. `WAIT` lets a client wait for replica acknowledgements, and `min-replicas-to-write` stops writes when replicas are missing, which reduces the risk but doesn't give strong consistency.
</details>

<details>
<summary>3. How does Redis Sentinel perform failover?</summary>

Sentinels monitor instances. When one can't reach the primary for the configured time it marks it subjectively down. When a quorum agrees, it's objectively down. Sentinels elect a leader by majority, which selects the best replica (priority, replication offset), promotes it, reconfigures the other replicas, and publishes the new primary address that Sentinel-aware clients use.
</details>

<details>
<summary>4. How does Redis Cluster distribute keys?</summary>

The keyspace is divided into 16,384 hash slots computed as CRC16(key) mod 16384, and each primary owns a range of slots. Clients cache the slot map and are redirected with `MOVED` (permanent ownership change) or `ASK` (during migration). Hash tags in braces force related keys into the same slot, which is required for multi-key operations and Lua scripts.
</details>

<details>
<summary>5. When would you choose Cluster over Sentinel?</summary>

When the dataset or write throughput exceeds what a single primary can handle (memory or one CPU core for command execution), choose Cluster to shard across primaries. Sentinel suits datasets that fit one node and need high availability, with simpler client semantics and unrestricted multi-key operations.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After a Redis failover, some rate-limit counters reset and a few duplicate requests slipped through the idempotency check.</summary>

Expected with asynchronous replication: recent writes on the old primary weren't on the promoted replica. For rate limits, a brief over-admission is usually acceptable. For idempotency, Redis must not be the final guard: keep a unique constraint in the database so duplicates are rejected regardless, and treat Redis as a fast pre-check. Consider `WAIT 1` for idempotency writes to narrow the window.
</details>

<details>
<summary>Scenario B: Latency spikes of 200 ms appear on a 40 GB Redis instance every hour.</summary>

Likely `BGSAVE` forks: forking a 40 GB process takes time (page table copying), and copy-on-write adds memory pressure. Check `latest_fork_usec` and the save schedule. Mitigate by disabling THP, moving persistence to replicas, splitting into a cluster of smaller shards, and using AOF with appropriate rewrite settings.
</details>

## What an SDE-2 should know

- RDB and AOF mechanics, fsync policies and trade-offs, and the hybrid format.
- Asynchronous replication, `PSYNC` and backlog, and that acknowledged writes can be lost.
- Sentinel's SDOWN/ODOWN, quorum and failover flow.
- Cluster hash slots, hash tags, `MOVED`/`ASK`, cross-slot limits, failover and consistency caveats.
- When Redis is (not) acceptable as a system of record.

## Quick revision summary

- RDB: forked snapshots, compact, lossy between snapshots. AOF: command log, `everysec` default (~1 s loss), rewrite compacts. Hybrid RDB-preamble AOF.
- Replication is async. `WAIT` and `min-replicas-to-write` reduce, not remove, loss.
- Sentinel: monitoring, quorum, leader election, promote replica, client discovery. Run 3+.
- Cluster: 16,384 slots, CRC16 mod 16384, hash tags `{}`, `MOVED`/`ASK`, same-slot multi-key ops, async failover.
- Not a system of record for money without a durable log design.

## Sources

- Redis documentation, Persistence (RDB and AOF): https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/
- Redis documentation, Replication: https://redis.io/docs/latest/operate/oss_and_stack/management/replication/
- Redis documentation, `WAIT`: https://redis.io/docs/latest/commands/wait/
- Redis documentation, High availability with Sentinel: https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/
- Redis documentation, Scale with Redis Cluster: https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/
- Redis Cluster specification (hash slots, MOVED/ASK, failover, consistency guarantees): https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/
- Redis documentation, Latency diagnosis (fork, THP): https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/
- Lettuce reference, Redis Cluster topology refresh: https://redis.github.io/lettuce/ha-sharding/
- Amazon MemoryDB documentation (durable multi-AZ transaction log): https://docs.aws.amazon.com/memorydb/latest/devguide/what-is-memorydb-for-redis.html
