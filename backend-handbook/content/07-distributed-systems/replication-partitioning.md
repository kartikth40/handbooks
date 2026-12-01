# Replication, Partitioning and Consistent Hashing

**Priority: Must know.** This chapter is the theory behind the database, Redis and Kafka replication chapters: the three replication topologies, quorums, conflict resolution, partitioning schemes, and consistent hashing (a very common interview question). System-specific mechanics are in [Replication, Partitioning and Sharding (databases)](../04-databases/replication-sharding.md), [Redis Cluster](../05-redis-caching/persistence-replication.md) and [Kafka Architecture](../06-kafka/architecture.md).

## Why replicate and why partition

| Technique | Solves | Does not solve |
|---|---|---|
| **Replication** (same data on several nodes) | Availability and durability (survive node loss), read scaling, lower latency (copies near users) | Write throughput, dataset size per node |
| **Partitioning / sharding** (different data on different nodes) | Write throughput, dataset size, parallelism | Availability (each partition is still a single point unless also replicated) |

Real systems do both: data is split into partitions, and each partition is replicated (Kafka partitions with replicas, MongoDB shards as replica sets, Cassandra token ranges with replication factor).

## Replication topologies

### Single-leader (primary-replica)

All writes go to one leader per partition, which streams changes to followers.

- **Pros:** simple, no write conflicts, strong consistency available by reading from the leader.
- **Cons:** the leader limits write throughput and is a failover point. Followers lag (asynchronous replication) or slow writes (synchronous).
- Examples: PostgreSQL, MySQL, MongoDB replica sets, Kafka partitions, Redis.

### Multi-leader (active-active)

Several nodes (often one per region) accept writes and replicate to each other.

- **Pros:** local writes in each region, tolerates a region being cut off.
- **Cons:** **write conflicts** when the same data is changed concurrently in two places. Requires conflict detection and resolution.
- Examples: multi-region databases with bidirectional replication, collaborative editing, offline-first mobile apps (each device is a leader).

### Leaderless (Dynamo-style)

Clients (or a coordinator node) send writes to several replicas directly and read from several replicas.

- **Quorums:** with `N` replicas, writes must be acknowledged by `W` nodes and reads query `R` nodes. If **`W + R > N`**, every read set overlaps every write set, so at least one node in the read has the latest acknowledged write (the reader picks the newest version).
- Common configuration: `N = 3, W = 2, R = 2`.
- Repair mechanisms bring stale replicas up to date: **read repair** (fix stale replicas found during reads), **anti-entropy** (background comparison using Merkle trees), and **hinted handoff** (a node temporarily stores writes destined for a down node and forwards them later).
- **Sloppy quorums** accept writes on any reachable nodes during failures, improving availability but breaking the `W + R > N` overlap guarantee.
- Even with strict quorums, leaderless systems aren't linearizable by default (concurrent writes, partial write failures, clock-based conflict resolution).
- Examples: Cassandra, ScyllaDB, Riak, DynamoDB's internal design (originally Amazon Dynamo).

```mermaid
flowchart LR
    C[Client] -->|write v2| A[(Replica A: v2)]
    C -->|write v2| B[(Replica B: v2)]
    C -.->|write failed| X[(Replica C: v1)]
    R[Reader R=2] -->|read| B
    R -->|read| X
    Note[W=2, R=2, N=3: read set B,C overlaps write set A,B at B.<br/>Reader picks v2 and read-repairs C.]
```

### Comparison

| | Single-leader | Multi-leader | Leaderless |
|---|---|---|---|
| Write conflicts | None | Yes | Yes (concurrent writes) |
| Write availability under partition | Only the leader's side | All sides | Wherever a quorum (or sloppy quorum) is reachable |
| Consistency | Strong via the leader | Eventual + conflict resolution | Tunable via W and R |
| Latency | Remote leader for writes | Local writes | Depends on W and R |
| Complexity | Low | High | Medium to high |

## Synchronous vs asynchronous replication

- **Synchronous:** the write is acknowledged after replicas confirm. No loss of acknowledged writes on leader failure, but higher latency and writes block when replicas are unavailable.
- **Asynchronous:** acknowledged after the leader writes locally. Fast, but recent writes can be lost on failover, and followers serve stale reads.
- **Semi-synchronous / quorum:** wait for some replicas (one, or a majority). The usual compromise (MySQL semi-sync, Kafka `acks=all` with `min.insync.replicas`, MongoDB `w: majority`, Raft majorities).

## Conflict resolution (multi-leader and leaderless)

| Technique | How | Trade-off |
|---|---|---|
| **Last write wins (LWW)** | Keep the value with the highest timestamp | Simple. **Silently drops concurrent writes**, and clock skew can drop newer writes |
| **Version vectors / vector clocks** | Track causality per replica. Detect truly concurrent writes and keep both as siblings | Application must merge siblings |
| **CRDTs** (conflict-free replicated data types) | Data types whose merges are commutative, associative and idempotent: counters (G-Counter, PN-Counter), sets (OR-Set), registers, maps | Automatic convergence. Limited to suitable data shapes |
| **Application-level merge** | Domain logic resolves conflicts (merge shopping carts, flag for review) | Most flexible, most work |
| **Avoid conflicts** | Route all writes for a given record to one "home" leader | Simplest in practice: single leader per entity |

For money, **avoid conflicts**: a balance changed concurrently in two regions with LWW loses debits. Use a single writer per account or a consensus-based database.

## Partitioning schemes

### Key-range partitioning

Assign contiguous key ranges to partitions (A–F, G–M, ...).

- Efficient range scans (all orders for a date range on one partition).
- **Hot spots** when access concentrates on a range (all writes have the current timestamp).
- Ranges need splitting and rebalancing as data grows (HBase, Bigtable, MongoDB ranged sharding, CockroachDB).

### Hash partitioning

`partition = hash(key) mod N` (or ranges of hash values).

- Even distribution, no hot spots from sequential keys.
- Range queries over the original key scatter to all partitions.
- **Changing `N` remaps almost every key** with plain modulo. That's the problem consistent hashing solves.

### Consistent hashing

Map both **nodes** and **keys** onto the same hash ring (for example 0 to 2³²−1). Each key belongs to the first node clockwise from its position.

```mermaid
flowchart LR
    subgraph Hash ring
      direction LR
      N1((Node A @ 10)) --> K1[key x @ 25] --> N2((Node B @ 40)) --> K2[key y @ 55] --> N3((Node C @ 70)) --> K3[key z @ 90] --> N1
    end
    Note[x → B, y → C, z → A.<br/>Adding node D @ 50 moves only keys between 40 and 50 from C to D.]
```

Properties:

- **Adding or removing a node moves only the keys in the affected arc**, on average `K/N` keys, instead of nearly all keys.
- **Virtual nodes (vnodes):** each physical node is placed at many points on the ring (tens to hundreds). That evens out load, spreads the moved keys across many nodes when membership changes, and allows weighting (more vnodes for bigger machines).
- **Replication:** store a key on the next `N` distinct nodes clockwise (Dynamo, Cassandra).

Used in: Cassandra and DynamoDB (token rings), load balancers routing by key (Envoy's ring hash and Maglev), distributed caches (client-side sharding of memcached), CDNs.

Alternatives:

| Scheme | Idea | Notes |
|---|---|---|
| **Fixed number of logical partitions** | Create many more partitions than nodes (for example 1,024 or 16,384) and assign whole partitions to nodes | Rebalancing moves whole partitions. **Redis Cluster's 16,384 hash slots** and Kafka's fixed partition counts follow this idea |
| **Rendezvous (highest random weight) hashing** | For each key, compute `hash(key, node)` for every node and pick the highest | Minimal movement, no ring, O(nodes) per lookup |
| **Jump consistent hash** | Fast, minimal-memory consistent hash onto numbered buckets | Buckets must be numbered sequentially (good for sharded storage) |

### Secondary indexes in partitioned systems

| Approach | How | Reads | Writes |
|---|---|---|---|
| **Local (document-partitioned) index** | Each partition indexes its own data | **Scatter-gather** to all partitions | Single partition |
| **Global (term-partitioned) index** | The index is partitioned by the indexed value | Single index partition (then fetch data) | Multiple partitions, usually updated asynchronously |

Example: payments sharded by `merchant_id`, queried by `psp_reference`. A local index requires querying every shard. A global index (a separate lookup table or search index keyed by `psp_reference`, often maintained asynchronously via CDC) makes it a single lookup.

### Rebalancing and request routing

- **Rebalancing** moves partitions when nodes join or leave. It should move minimal data, keep the system available, and avoid automatic cascades (a slow node falsely declared dead triggering mass data movement).
- **Routing** options: clients know the partition map (Redis Cluster, Kafka, MongoDB drivers via mongos), a routing tier (mongos, Vitess vtgate, proxies), or any node forwards requests (Cassandra coordinators). The map itself is usually kept in a consensus system (ZooKeeper, etcd, KRaft, config servers).

### Hot spots

Even with good hashing, a single **hot key** (celebrity user, mega-merchant) concentrates load on one partition. Mitigations: split the key (`merchantId#0..N`) at the cost of read fan-out, local caches, dedicated partitions or shards for the largest tenants.

## Real-world backend examples

- **Kafka:** fixed partitions per topic, single leader per partition, followers in the ISR, keys hashed to partitions (`murmur2 % numPartitions`, so adding partitions remaps keys).
- **Redis Cluster:** 16,384 slots by CRC16, slots assigned to primaries, asynchronous replicas.
- **Cassandra for transaction history:** token ring with vnodes, RF 3, `LOCAL_QUORUM` reads and writes within a region.
- **Payment platform sharding:** 1,024 logical shards by `merchant_id` mapped to 8 PostgreSQL clusters, each a single-leader replica set, plus a global lookup table from `paymentId` to shard.
- **Cache client sharding:** application-side consistent hashing over a pool of cache nodes so adding a node only invalidates about 1/N of the keys.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Async leader failover | Acknowledged writes lost | Sync or quorum replication for critical data |
| Concurrent writes in multi-leader | Conflicts, lost updates with LWW | Single home leader per entity, CRDTs, merge logic |
| Clock skew with LWW | Newer write discarded | Logical versions, avoid LWW for important data |
| Sloppy quorum during failures | Reads miss recent writes | Strict quorums for critical reads |
| `hash mod N` resharding | Most data moves | Consistent hashing or logical partitions |
| Hot key | One partition saturated | Key splitting, caching, dedicated capacity |
| Scatter-gather queries | Latency = slowest partition, load on all | Global indexes, query by partition key |

## Common mistakes and misconceptions

- **"Replication scales writes."**
- **"`W + R > N` gives linearizability."** It gives overlap, not linearizability.
- **"Consistent hashing balances load automatically."** Without virtual nodes it can be very uneven.
- **Using LWW for money or inventory.**
- **Choosing a partition key without considering hot spots and query patterns.**

## Interview questions

<details>
<summary>1. Compare single-leader, multi-leader and leaderless replication.</summary>

Single-leader sends all writes to one node per partition, which avoids conflicts and offers strong consistency from the leader but limits write throughput and needs failover. Multi-leader accepts writes on several nodes (often per region), giving local writes and partition tolerance at the cost of conflicts that must be resolved. Leaderless sends writes and reads to multiple replicas with quorums (`W + R > N`), using read repair and anti-entropy, which gives high availability and tunable consistency but concurrent writes still need conflict handling.
</details>

<details>
<summary>2. Explain consistent hashing and why virtual nodes are used.</summary>

Nodes and keys are hashed onto the same ring, and each key is owned by the next node clockwise. When a node is added or removed, only keys in the adjacent arc move, roughly 1/N of the keys, instead of nearly all with modulo hashing. Virtual nodes place each physical node at many ring positions, which evens out load, spreads the data movement across many nodes when membership changes, and allows weighting by capacity.
</details>

<details>
<summary>3. What does W + R > N guarantee?</summary>

That every read quorum overlaps every write quorum, so a read contacting R replicas includes at least one that has the latest successfully acknowledged write, and the reader can pick the newest version. It doesn't guarantee linearizability: concurrent writes, partially failed writes, sloppy quorums and clock-based conflict resolution can still produce anomalies.
</details>

<details>
<summary>4. How do you resolve write conflicts?</summary>

Avoid them where possible by routing each record's writes to a single leader. Otherwise: last-write-wins (simple but drops concurrent updates and depends on clocks), version vectors to detect concurrent writes and let the application merge, CRDTs that merge automatically for suitable data types, or domain-specific merge logic.
</details>

<details>
<summary>5. Key-range vs hash partitioning?</summary>

Key-range keeps adjacent keys together, so range scans are efficient, but sequential keys like timestamps create hot spots and ranges must be split as they grow. Hash partitioning spreads keys evenly and avoids those hot spots, but range queries on the original key must query all partitions, and plain modulo hashing remaps most keys when the partition count changes.
</details>

<details>
<summary>6. Local vs global secondary indexes in a sharded system?</summary>

Local indexes live with each shard's data, so writes are single-shard but queries by the indexed field must scatter to all shards. Global indexes are partitioned by the indexed value, so lookups go to one index partition, but writes touch multiple partitions and are typically updated asynchronously, making the index eventually consistent.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Design a distributed cache cluster that can grow from 4 to 12 nodes without invalidating most of the cache.</summary>

Use consistent hashing with virtual nodes (or a fixed set of logical slots mapped to nodes) in the client or a proxy. Adding nodes moves only a fraction of keys, so most remain valid. Replicate hot or critical keys to a second node for availability, use a cluster-aware client, and warm newly added nodes gradually by shifting a few slots or vnodes at a time.
</details>

<details>
<summary>Scenario B: A multi-region active-active order service uses last-write-wins. Some order status updates are lost.</summary>

Concurrent updates in two regions conflict, and LWW keeps one based on timestamps (with clock skew possibly discarding the actual later update). Assign each order a home region that owns its writes (other regions forward writes there), or model status changes as an append-only event log with explicit state-machine merges, or use a globally consistent database for order state.
</details>

## What an SDE-2 should know

- Why replicate vs why partition, and how real systems combine them.
- Single-leader, multi-leader and leaderless replication with trade-offs.
- Quorums and their limits, read repair, anti-entropy, hinted handoff.
- Conflict resolution approaches, and why money avoids conflicts entirely.
- Key-range, hash, consistent hashing (with vnodes), logical partitions, rendezvous hashing.
- Local vs global secondary indexes, rebalancing, routing and hot spots.

## Quick revision summary

- Replication = availability, durability, read scaling. Partitioning = write scale, data size.
- Single-leader: no conflicts. Multi-leader: local writes, conflicts. Leaderless: quorums `W + R > N`.
- Conflicts: LWW (lossy), version vectors, CRDTs, app merge, or avoid with a single home leader.
- Hash `mod N` reshuffles everything. Consistent hashing moves ~1/N. Vnodes balance it.
- Logical partitions (Redis 16,384 slots, Kafka partitions) are the practical alternative.
- Local index = scatter-gather reads. Global index = async, multi-partition writes.

## Sources

- DeCandia et al., "Dynamo: Amazon's Highly Available Key-value Store" (SOSP 2007): https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- Karger et al., "Consistent Hashing and Random Trees" (STOC 1997): https://www.cs.princeton.edu/courses/archive/fall09/cos518/papers/chash.pdf
- Lamping and Veach, "A Fast, Minimal Memory, Consistent Hash Algorithm" (jump hash): https://arxiv.org/abs/1406.2294
- Shapiro et al., "Conflict-free Replicated Data Types" (2011): https://inria.hal.science/inria-00609399/document
- Apache Cassandra documentation, Dynamo architecture (consistent hashing, vnodes, tunable consistency): https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html
- Redis Cluster specification (hash slots): https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/
- Envoy documentation, Load balancing (ring hash, Maglev): https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapters 5 and 6 (book).
