# Kafka Architecture

**Priority: Must know.** Every Kafka question builds on this chapter: what a partition is physically, how replication and the in-sync replica set (ISR) decide durability, what the high watermark is, why Kafka is fast, and what happens when a broker dies. Producers, consumers, offsets and transactions have their own chapters in this module.

Versions: Apache Kafka 3.x and 4.x in **KRaft mode** (Kafka 4.0, released March 2025, removed ZooKeeper entirely). Defaults are cited from the Apache Kafka documentation. Check them for your version.

## What Kafka is

Apache Kafka is a **distributed, partitioned, replicated commit log**. Producers append records to topics. Records are stored durably for a configured retention period, and consumers read them at their own pace by position (offset). It's used as:

- A **message bus** between services (event-driven architecture).
- An **event store / log** that multiple consumers can replay.
- A **streaming platform** (Kafka Streams, Connect, CDC pipelines).

The key difference from a traditional queue: **reading doesn't delete**. Messages stay for the retention period, and each consumer group tracks its own position. That enables replay, many independent consumers, and high throughput.

## Core concepts

| Concept | Meaning |
|---|---|
| **Record (message)** | Key (optional), value, headers, timestamp. Stored as bytes. Kafka doesn't interpret the payload |
| **Topic** | A named stream of records (`payment-events`) |
| **Partition** | An ordered, append-only, immutable sequence of records. A topic has one or more partitions. **The unit of parallelism, ordering and replication** |
| **Offset** | A record's position within a partition (0, 1, 2, ...). Unique per partition, not per topic |
| **Broker** | A Kafka server storing partitions and serving clients |
| **Cluster** | A set of brokers plus a controller quorum managing metadata |
| **Replica** | A copy of a partition on a broker. One is the **leader**, the others are **followers** |
| **Producer** | Client that writes records |
| **Consumer** / **consumer group** | Client(s) reading records. Partitions are divided among group members |
| **Controller** | Manages cluster metadata: topic creation, partition leadership, broker membership. In KRaft, a Raft quorum of controller nodes |

```mermaid
flowchart TB
    subgraph Topic payment-events, 3 partitions, replication factor 3
      direction LR
      subgraph B1[Broker 1]
        P0L[P0 leader]
        P1F1[P1 follower]
        P2F1[P2 follower]
      end
      subgraph B2[Broker 2]
        P0F1[P0 follower]
        P1L[P1 leader]
        P2F2[P2 follower]
      end
      subgraph B3[Broker 3]
        P0F2[P0 follower]
        P1F2[P1 follower]
        P2L[P2 leader]
      end
    end
    Prod[Producers] --> P0L & P1L & P2L
    P0L --> P0F1 & P0F2
    Cons[Consumer group] --> P0L & P1L & P2L
```

Producers write to, and consumers (by default) read from, the **leader** of each partition. Followers replicate from the leader. Leaders are spread across brokers to distribute load. Since Kafka 2.4, consumers can optionally read from the nearest follower (`client.rack`, KIP-392), which is useful across availability zones.

## Inside a partition: the log on disk

```
/var/lib/kafka/data/payment-events-0/
  00000000000000000000.log        # segment: records from offset 0
  00000000000000000000.index      # offset -> file position (sparse)
  00000000000000000000.timeindex  # timestamp -> offset (sparse)
  00000000000000524288.log        # next segment, starting at offset 524288
  00000000000000524288.index
  00000000000000524288.timeindex
  leader-epoch-checkpoint
```

- A partition is a directory of **segments**. Only the newest (active) segment receives appends.
- A segment rolls when it reaches `log.segment.bytes` (default 1 GiB) or `log.roll.ms`/`hours` (default 7 days).
- **Sparse indexes** map offsets and timestamps to byte positions, so a consumer seeking to an offset finds the nearest index entry and scans forward a little.
- Records are written in **batches** (as the producer sent them, compressed if the producer compressed them).
- **Retention** deletes whole old segments when they exceed `retention.ms` (default 7 days, `log.retention.hours=168`) or `retention.bytes` (default unlimited). Alternatively **log compaction** keeps the latest record per key (see [KRaft, Compaction and Streams](kraft-compaction-streams.md)).
- **Tiered storage** (KIP-405, production-ready in Kafka 3.9) can offload older segments to object storage, allowing long retention without huge local disks. **Verify** availability in your distribution.

## Why Kafka is fast

1. **Sequential I/O:** appends to the end of files, and consumers mostly read sequentially. Sequential disk throughput is high even on HDDs.
2. **OS page cache:** Kafka relies on the operating system's page cache instead of its own caches. Recent data is usually read straight from memory. Broker heaps can stay modest.
3. **Zero-copy transfer:** for plaintext connections, brokers send data from the page cache to the socket with `sendfile`, without copying into user space. (TLS requires encryption in user space, so zero-copy doesn't apply there.)
4. **Batching:** producers batch records per partition, and brokers and consumers handle batches, amortising per-record overhead.
5. **Compression** of whole batches (lz4, zstd, snappy, gzip). Brokers store the compressed batch as sent (unless the topic's compression type differs).
6. **Partitioning:** load spreads across brokers and disks, and consumers in a group read partitions in parallel.
7. **Simple broker:** no per-message tracking of who consumed what. Consumers store their own offsets.

## Replication, ISR and the high watermark

### How followers replicate

Followers continuously send **fetch** requests to the leader (like consumers), append the records to their own logs, and report their position in subsequent fetches. The leader tracks each follower's position.

### In-sync replicas (ISR)

The **ISR** is the set of replicas (including the leader) that are fully caught up with the leader. A follower drops out of the ISR if it hasn't caught up within `replica.lag.time.max.ms` (default 30 seconds), and rejoins once it catches up.

### High watermark (HW)

The **high watermark** is the highest offset replicated to **all** replicas in the ISR. Records up to the HW are **committed**: they survive the failure of any ISR member.

- **Consumers can only read up to the HW**, so a consumer never sees a record that could later disappear because of a leader failure.
- The **log end offset (LEO)** is the next offset to be written on a replica. LEO ≥ HW.

```mermaid
flowchart LR
    subgraph Leader log
      direction LR
      L0[0] --- L1[1] --- L2[2] --- L3[3] --- L4[4] --- L5[5]
    end
    HW[High watermark = 4<br/>offsets 0-3 replicated to all ISR]
    LEO[Leader LEO = 6]
    Note[Consumers read only offsets < HW.<br/>Offsets 4-5 are not yet committed.]
```

### Durability: acks and min.insync.replicas

The producer's `acks` setting and the topic's `min.insync.replicas` together decide durability:

| `acks` | Leader responds when | Data loss risk |
|---|---|---|
| `0` | Immediately, without waiting | High: lost if the leader fails or the request fails |
| `1` | Leader has appended it locally | Lost if the leader fails before followers replicate |
| `all` / `-1` (**default since Kafka 3.0**) | **All current ISR members** have it | Only if every ISR replica fails. But see `min.insync.replicas` |

`acks=all` waits for the *current* ISR. If the ISR has shrunk to just the leader, `acks=all` behaves like `acks=1`. **`min.insync.replicas`** (broker or topic setting, **default 1**) sets the minimum ISR size required to accept an `acks=all` write. If the ISR is smaller, the producer gets `NotEnoughReplicasException` and the write is rejected (an availability trade-off for durability).

**The standard durable configuration:**

```
replication.factor = 3
min.insync.replicas = 2
producer acks = all
unclean.leader.election.enable = false   (default)
```

This tolerates one broker failure without losing acknowledged writes or stopping writes. With two brokers down, writes to affected partitions fail rather than risking loss.

### Leader failure

```mermaid
sequenceDiagram
    participant C as Controller (KRaft quorum)
    participant L as Leader (broker 1)
    participant F1 as Follower in ISR (broker 2)
    participant F2 as Follower in ISR (broker 3)
    L->>L: crashes
    C->>C: detects broker 1 missing (heartbeats / session timeout)
    C->>F1: elect new leader from ISR, bump leader epoch
    C-->>F2: new leader is broker 2
    Note over F1: Broker 2 serves produce and fetch
    F2->>F1: fetch from new leader, truncate any divergent tail using the leader epoch
    Note over L: When broker 1 returns, it truncates to the HW-consistent point<br/>and catches up as a follower
```

- A new leader is chosen **from the ISR**, so it has every committed record.
- **Leader epochs** (KIP-101) let replicas detect and truncate divergent uncommitted records after a leadership change, avoiding inconsistencies the old HW-based truncation could cause.
- Producers and consumers get "not leader" errors, refresh metadata, and continue with the new leader. Producer retries (with idempotence) make this transparent for writes.
- **Unclean leader election** (`unclean.leader.election.enable=true`) allows an out-of-sync replica to become leader when no ISR member is available. That restores availability but **loses committed data**. It's disabled by default. Keep it off for financial data.

### Rack awareness

Set `broker.rack` so replicas of each partition are placed in different racks or availability zones. A whole AZ failure then still leaves ISR replicas elsewhere.

## The controller and KRaft

- Older Kafka used **ZooKeeper** to store metadata and elect a controller broker.
- **KRaft** (KIP-500) replaces ZooKeeper with a **Raft-based quorum of controller nodes** storing metadata in an internal log (`__cluster_metadata`). Brokers replicate metadata from it. Benefits: one system to operate, faster controller failover, and support for far more partitions.
- KRaft became production-ready in 3.3, ZooKeeper mode was deprecated in 3.5, and **Kafka 4.0 removed ZooKeeper support**. Clusters must migrate to KRaft (via a 3.x bridge release) before upgrading to 4.0.

Details in [KRaft, Log Compaction and Kafka Streams](kraft-compaction-streams.md).

## Topics and partitions: design decisions

### How many partitions?

- Partitions cap **consumer parallelism within a group**: a group can't have more active consumers than partitions.
- More partitions mean more throughput potential, but also more open files, more replication traffic, longer leader elections after broker failures (more partitions to move), more memory in clients (batches per partition), and more end-to-end latency in some cases.
- Starting point: estimate target throughput divided by per-partition throughput (producer and consumer side), plus headroom for growth, since **adding partitions later changes key-to-partition mapping** (breaking per-key ordering for existing keys, see [Ordering](ordering.md)). Partitions can be increased but **never decreased**.

### Replication factor

3 is standard for production. 1 means any broker failure loses data.

### Retention

Base it on recovery needs: how long consumers might be down, how far back you need replay, plus compliance constraints. Kafka is often not the long-term system of record. Data with years of retention usually lands in a database or a data lake.

## Internal topics

| Topic | Purpose |
|---|---|
| `__consumer_offsets` | Committed consumer group offsets (compacted). See [Offsets](offsets-delivery.md) |
| `__transaction_state` | Transaction coordinator state. See [Transactions](transactions-eos.md) |
| `__cluster_metadata` | KRaft metadata log |
| Kafka Streams changelog / repartition topics | State store backups and repartitioning |

## Real-world backend examples

- **Payment events topic:** `payment-events`, 24 partitions, RF 3, `min.insync.replicas=2`, key = `paymentId` so each payment's events are ordered, 7-day retention. Consumed independently by ledger, notifications, analytics and fraud services, each with its own consumer group and offsets.
- **CDC from the payments database** (Debezium) into per-table topics, consumed by search indexing and data warehouse loaders.
- **Replay:** after fixing a bug in the analytics consumer, reset its group's offsets to a timestamp and reprocess the last 3 days without affecting other consumers.

## Failure scenarios and edge cases

| Scenario | Outcome | Notes |
|---|---|---|
| One broker fails (RF 3, min ISR 2, acks=all) | Leaders move to ISR followers. No loss. Writes continue | Clients see transient errors and retry |
| Two brokers fail | Partitions with fewer than 2 ISR reject writes (`NotEnoughReplicas`). Reads of committed data continue if a replica remains | Durability preserved over availability |
| All ISR replicas fail, unclean election disabled | Partition offline until an ISR replica returns | Enabling unclean election would lose data |
| `acks=1`, leader fails right after acknowledging | Acknowledged records lost | Use acks=all for important data |
| `min.insync.replicas=1` with acks=all | Effectively acks=1 when the ISR shrinks to the leader | Set min ISR to 2 |
| Slow follower | Drops out of ISR after 30 s, HW advances without it | Fewer copies until it catches up |
| Disk full on a broker | Broker stops accepting writes for affected partitions | Retention and capacity monitoring |
| Consumer down longer than retention | Records deleted before it reads them. It resumes per `auto.offset.reset` | Size retention for worst-case outages |

## Performance and scalability considerations

- Throughput scales with partitions and brokers. Per-partition throughput is bounded by a single leader and a single consumer.
- Producer batching (`linger.ms`, `batch.size`) and compression are the largest levers (see [Producers](producers.md)).
- Keep brokers' page cache large: memory not used by the JVM heap is what makes reads fast.
- Cross-AZ replication traffic costs money in the cloud. Follower fetching for consumers reduces cross-AZ reads.
- Very large messages (several MB) hurt throughput and memory. Store large payloads elsewhere and send references (the claim-check pattern).

## Trade-offs

| Decision | Benefit | Cost |
|---|---|---|
| `acks=all` + min ISR 2 | No loss of acknowledged writes with one failure | Higher produce latency. Writes fail when ISR shrinks below 2 |
| More partitions | More parallelism | Overhead, rebalance cost, key remapping when increased |
| Longer retention | Replay and recovery | Disk (or tiered storage) cost |
| Unclean election | Availability | Data loss |

## Common mistakes and misconceptions

- **"Kafka guarantees ordering in a topic."** Only within a partition.
- **"acks=all means all replicas."** It means all *in-sync* replicas. Pair it with `min.insync.replicas`.
- **"Consumers delete messages."** Retention deletes. Consumption only moves offsets.
- **"Kafka stores data in memory."** It stores on disk and benefits from the OS page cache.
- **"More partitions is always better."**
- **"Replication factor 3 alone guarantees no loss."** Not with `acks=1` or `min.insync.replicas=1`.

## Interview questions

<details>
<summary>1. Explain Kafka's architecture.</summary>

A cluster of brokers stores topics split into partitions. Each partition is an ordered, append-only log stored as segment files, replicated across brokers with one leader and several followers. Producers append to partition leaders, choosing the partition by key hash or another strategy. Consumers in a group divide partitions among themselves, read sequentially by offset and commit their positions to `__consumer_offsets`. A KRaft controller quorum manages metadata and leader elections. Data is retained by time or size (or compacted), independent of consumption.
</details>

<details>
<summary>2. What is the ISR and how does it relate to acks=all?</summary>

The in-sync replica set contains the leader and the followers that are caught up within `replica.lag.time.max.ms`. With `acks=all`, the leader acknowledges a write only after every current ISR member has it. Because the ISR can shrink, `min.insync.replicas` specifies the minimum ISR size required to accept such writes. With RF 3 and min ISR 2, an acknowledged write is on at least two brokers.
</details>

<details>
<summary>3. What is the high watermark?</summary>

The highest offset that all ISR replicas have replicated, which marks the boundary of committed data. Consumers can only read below it, so they never consume records that could vanish if the leader fails. Followers learn the HW from the leader and use it, together with leader epochs, to truncate uncommitted divergent data after leadership changes.
</details>

<details>
<summary>4. Why is Kafka fast?</summary>

Sequential appends and reads on disk, heavy use of the OS page cache, zero-copy `sendfile` from page cache to socket (without TLS), batching end to end, batch compression, parallelism across partitions and brokers, and a simple broker that doesn't track per-message consumption state.
</details>

<details>
<summary>5. What happens when a partition leader fails?</summary>

The controller detects the broker failure and elects a new leader from the ISR, incrementing the leader epoch. Clients get "not leader" errors, refresh metadata and switch to the new leader, and idempotent producers retry without duplicating. Followers use leader epochs to truncate any uncommitted tail that diverges. Committed records (below the HW) are preserved. If no ISR member is available, the partition stays offline unless unclean leader election is enabled, which would risk data loss.
</details>

<details>
<summary>6. How do you configure a topic for no data loss?</summary>

Replication factor 3 spread across racks or AZs, `min.insync.replicas=2`, producers with `acks=all` and idempotence enabled, unclean leader election disabled, and producers that handle send failures (retries within `delivery.timeout.ms`, surfacing final failures). Consumers then commit offsets only after processing.
</details>

<details>
<summary>7. How do you choose the number of partitions?</summary>

From target throughput divided by what one partition can sustain on the producer and consumer side, the maximum consumer parallelism you need, and expected growth, keeping in mind that partitions can't be reduced, that adding them remaps keys (breaking per-key ordering for existing keys), and that each partition has overhead in brokers, clients and failover time.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: During a broker outage, producers started failing with NotEnoughReplicasException. Is this a bug?</summary>

No. The topic has `min.insync.replicas` set (say 2) and, with the outage, the ISR for some partitions shrank below that, so Kafka refused `acks=all` writes to protect durability. Restore the broker, check why other replicas weren't in sync (if two were missing), and make sure producers buffer or fail gracefully, for example by keeping events in the outbox table until Kafka accepts them.
</details>

<details>
<summary>Scenario B: After a leader crash, a downstream team claims a few payment events "disappeared".</summary>

Check the producer configuration: with `acks=1` (or `min.insync.replicas=1` and a shrunken ISR), acknowledged records not yet replicated are lost when the leader fails. Also check whether unclean leader election is enabled. Fix configuration (acks=all, min ISR 2, unclean election off), and use the outbox to republish from the database for the affected window.
</details>

## What an SDE-2 should know

- Topics, partitions, offsets, brokers, leaders, followers, consumer groups and the controller.
- The partition's on-disk structure: segments, indexes, retention.
- Why Kafka is fast.
- ISR, high watermark, acks, `min.insync.replicas`, unclean election and what each failure does.
- KRaft replacing ZooKeeper (removed in 4.0).
- Partition count and replication factor trade-offs.

## Quick revision summary

- Partition = ordered, replicated, append-only log of segments. Unit of ordering and parallelism.
- Reading doesn't delete. Retention (default 7 days) or compaction does.
- Fast: sequential I/O, page cache, zero-copy, batching, compression, partitions.
- ISR = caught-up replicas (lag ≤ 30 s). HW = committed boundary, consumers read below it.
- Durable: RF 3, min ISR 2, acks=all (default since 3.0), unclean election off.
- Leader failure: new leader from ISR, leader epochs truncate divergent tails.
- KRaft only from Kafka 4.0.

## Sources

- Apache Kafka documentation, Design (persistence, efficiency, replication): https://kafka.apache.org/documentation/#design
- Apache Kafka documentation, Replication and ISR: https://kafka.apache.org/documentation/#replication
- Apache Kafka documentation, Broker configs (`min.insync.replicas`, `log.retention.hours`, `log.segment.bytes`, `unclean.leader.election.enable`): https://kafka.apache.org/documentation/#brokerconfigs
- Apache Kafka documentation, Producer configs (`acks` default): https://kafka.apache.org/documentation/#producerconfigs
- KIP-101, Alter replication protocol to use leader epoch: https://cwiki.apache.org/confluence/display/KAFKA/KIP-101+-+Alter+Replication+Protocol+to+use+Leader+Epoch+rather+than+High+Watermark+for+Truncation
- KIP-392, Allow consumers to fetch from closest replica: https://cwiki.apache.org/confluence/display/KAFKA/KIP-392%3A+Allow+consumers+to+fetch+from+closest+replica
- KIP-500, Replace ZooKeeper with a self-managed metadata quorum: https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum
- KIP-405, Kafka tiered storage: https://cwiki.apache.org/confluence/display/KAFKA/KIP-405%3A+Kafka+Tiered+Storage
- Apache Kafka 4.0 release announcement: https://kafka.apache.org/blog#apache_kafka_400_release_announcement
- KIP-679, Producer will enable the strongest delivery guarantee by default: https://cwiki.apache.org/confluence/display/KAFKA/KIP-679%3A+Producer+will+enable+the+strongest+delivery+guarantee+by+default
