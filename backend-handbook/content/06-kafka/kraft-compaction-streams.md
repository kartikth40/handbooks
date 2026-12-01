# KRaft, Log Compaction and Kafka Streams

**Priority: Advanced / Awareness.** Three topics that come up as follow-ups: how Kafka manages metadata without ZooKeeper, how log compaction keeps the latest value per key (and why `__consumer_offsets` relies on it), and what Kafka Streams is. Also brief notes on Kafka Connect and Schema Registry, which appear in most real Kafka platforms.

## KRaft: Kafka without ZooKeeper

### Why

With ZooKeeper, cluster metadata (topics, partitions, leaders, ISR, configs, ACLs) lived in a separate system, and one broker acted as **controller**, caching metadata and pushing updates to other brokers. Problems: two distributed systems to operate and secure, slow controller failover (the new controller had to load all metadata from ZooKeeper), and limits on the number of partitions.

### How KRaft works

```mermaid
flowchart TB
    subgraph Controller quorum (Raft)
      C1[Controller 1<br/>active leader]
      C2[Controller 2<br/>follower]
      C3[Controller 3<br/>follower]
    end
    C1 -->|replicates __cluster_metadata log| C2 & C3
    B1[Broker 1] & B2[Broker 2] & B3[Broker N] -->|fetch metadata log,<br/>send heartbeats| C1
```

- A small quorum of **controller nodes** (usually 3 or 5) runs a Raft-based consensus protocol over an internal metadata log, **`__cluster_metadata`**. One controller is the active leader.
- Every metadata change (topic created, leader elected, ISR changed) is a record in this log. Brokers **replicate the metadata log** and apply it locally, which makes metadata propagation an incremental log fetch rather than RPC pushes.
- Controller failover is fast because standby controllers already have the metadata in memory.
- Brokers register with and heartbeat to the active controller. A broker that stops heartbeating is fenced, and its partitions get new leaders.
- Nodes can be dedicated controllers or combined broker+controller (combined mode is meant for small or development clusters).

### Timeline

| Version | Milestone |
|---|---|
| 2.8 | KRaft early access |
| 3.3 | KRaft production-ready for new clusters |
| 3.5 | ZooKeeper mode deprecated, ZooKeeper-to-KRaft migration available |
| **4.0** | **ZooKeeper removed.** KRaft only. Migrate on 3.x (3.9 is the bridge release) before upgrading |

## Log compaction

### What it is

With `cleanup.policy=compact`, Kafka retains **at least the latest record for each key** in a partition, rather than deleting old segments by time or size. Older records with the same key are eventually removed. You can combine both: `cleanup.policy=compact,delete`.

```
Before compaction (partition, oldest → newest):
  offset 0  key=acct_1  balance=100
  offset 1  key=acct_2  balance=50
  offset 2  key=acct_1  balance=80
  offset 3  key=acct_3  balance=10
  offset 4  key=acct_2  null          ← tombstone (delete)
  offset 5  key=acct_1  balance=95

After compaction (cleaned portion):
  offset 3  key=acct_3  balance=10
  offset 4  key=acct_2  null          ← kept until delete.retention.ms passes, then removed
  offset 5  key=acct_1  balance=95
```

Properties:

- **Offsets never change.** Compaction removes records, leaving gaps. Consumers handle gaps naturally.
- **Order is preserved** for the remaining records.
- The **active segment is never compacted**, so recent duplicates per key remain until the segment rolls.
- A **tombstone** (record with a key and a `null` value) marks a key for deletion. Tombstones are kept for `delete.retention.ms` (default 24 hours) so consumers have time to see the delete, then removed.
- Tuning: `min.cleanable.dirty.ratio` (default 0.5), `min.compaction.lag.ms` (minimum time before a record can be compacted), `max.compaction.lag.ms` (upper bound on how long a record may remain uncompacted).
- Compaction runs in background **log cleaner** threads on brokers.

### What it's for

| Use | Why |
|---|---|
| **`__consumer_offsets`** | Only the latest committed offset per (group, topic, partition) matters |
| Kafka Streams **changelog topics** for state stores | Rebuild the latest state per key on restart |
| **Table-like topics**: latest customer profile, merchant config, FX rates | New consumers bootstrap the current state by reading the whole topic |
| CDC topics representing current row state | Latest version per primary key |

A compacted topic is a durable, replayable **key-value snapshot**, not a full history. If you need history (audit, event sourcing), don't compact, or keep a separate non-compacted topic.

## Kafka Streams

### What it is

A **Java library** (not a separate cluster) for building stream processing applications that read from and write to Kafka. You run it inside your service. Scaling means running more instances: Kafka Streams uses consumer groups to distribute partitions (as **tasks**) among instances.

### Core abstractions

| Abstraction | Meaning | Example |
|---|---|---|
| `KStream` | An unbounded stream of independent events | Each payment authorised |
| `KTable` | A changelog interpreted as a table: the latest value per key | Current merchant risk tier |
| `GlobalKTable` | A table fully replicated to every instance | Small reference data (currency list) |
| State stores | Local key-value stores (RocksDB by default) backed by **compacted changelog topics** | Aggregates, join state |

```java
StreamsBuilder b = new StreamsBuilder();

KStream<String, Payment> payments = b.stream("payments-authorized");          // key = merchantId
KTable<String, MerchantRisk> risk = b.table("merchant-risk");                 // key = merchantId

payments
    .join(risk, (p, r) -> new ScoredPayment(p, r.tier()))                     // stream-table join (co-partitioned)
    .groupByKey()
    .windowedBy(TimeWindows.ofSizeWithNoGrace(Duration.ofMinutes(5)))
    .aggregate(VolumeStats::empty, (k, sp, agg) -> agg.add(sp),
               Materialized.as("merchant-volume-5m"))
    .toStream()
    .to("merchant-volume-5m");

Properties cfg = new Properties();
cfg.put(StreamsConfig.APPLICATION_ID_CONFIG, "merchant-volume");             // also the consumer group id
cfg.put(StreamsConfig.PROCESSING_GUARANTEE_CONFIG, StreamsConfig.EXACTLY_ONCE_V2);
```

Key concepts:

- **Co-partitioning:** joins require both inputs to have the same number of partitions and the same key. Otherwise Kafka Streams repartitions through internal topics.
- **Windowing:** tumbling, hopping, sliding and session windows, with **grace periods** for late-arriving events (event time, not processing time).
- **Fault tolerance:** state stores are backed by changelog topics. A restarted or reassigned task restores its state from the changelog (standby replicas can keep warm copies to speed up failover).
- **Exactly-once:** `processing.guarantee=exactly_once_v2` uses Kafka transactions to make state updates, outputs and offsets atomic (see [Transactions](transactions-eos.md)).
- **Interactive queries:** expose local state stores through an API for lookups.

Alternatives: **Apache Flink** (separate cluster, very strong for complex event-time processing and large state), ksqlDB (SQL over Kafka Streams), Spark Structured Streaming.

## Kafka Connect and Schema Registry (awareness)

- **Kafka Connect:** a framework and runtime for moving data between Kafka and external systems using **source** and **sink connectors** (JDBC, Debezium CDC, S3, Elasticsearch), with offsets, scaling and fault tolerance handled by the framework. **Debezium** reads database transaction logs (PostgreSQL logical decoding, MySQL binlog) and is the standard way to implement CDC and outbox relays (see [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md)).
- **Schema Registry** (Confluent, Apicurio, AWS Glue): stores Avro, Protobuf or JSON Schema definitions. Producers register schemas, records carry a schema id, and compatibility rules (`BACKWARD` is the Confluent default) reject incompatible changes at produce time. This prevents most poison-pill incidents caused by schema drift.

## Interview questions

<details>
<summary>1. What is KRaft and why did Kafka replace ZooKeeper?</summary>

KRaft is Kafka's built-in metadata management: a quorum of controller nodes runs a Raft-based protocol over an internal metadata log that brokers replicate. It removes the separate ZooKeeper cluster, makes controller failover fast (standbys already hold metadata), propagates metadata as an incremental log, and supports many more partitions. It became production-ready in 3.3, and ZooKeeper support was removed in Kafka 4.0.
</details>

<details>
<summary>2. What is log compaction and when would you use it?</summary>

A cleanup policy that keeps at least the latest record per key in a partition and removes older ones, with tombstones (null values) deleting keys after `delete.retention.ms`. Offsets and ordering of remaining records are preserved. Use it for topics representing current state: consumer offsets, state store changelogs, reference data and CDC snapshots, where new consumers bootstrap by reading the topic. Don't use it where full history is required.
</details>

<details>
<summary>3. What is Kafka Streams and how does it scale and recover?</summary>

A Java library for stream processing on Kafka, embedded in your application. It splits work into tasks per input partition, distributed among instances through a consumer group, so scaling means adding instances up to the partition count. State lives in local RocksDB stores backed by compacted changelog topics, so a reassigned task rebuilds its state from the changelog. With `exactly_once_v2` it uses transactions to commit state, outputs and offsets atomically.
</details>

<details>
<summary>4. KStream vs KTable?</summary>

A `KStream` is a stream of independent events where every record matters. A `KTable` interprets a topic as a changelog in which each record is the latest value for its key, so a new record replaces the previous one. Stream-table joins enrich events with the current state of the table.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A compacted "merchant-config" topic still returns old values for some keys, and deleted merchants keep appearing to new consumers.</summary>

Compaction never touches the active segment and only runs when the dirty ratio exceeds `min.cleanable.dirty.ratio`, so recent duplicates remain until segments roll and the cleaner runs. Consumers must treat the topic as "latest value wins" while reading. Deleted keys need a **tombstone** (null value); tombstones are kept for `delete.retention.ms` so consumers can see them, then removed. Check that the producer sends tombstones, that `segment.ms` lets segments roll, and that the log cleaner is healthy.
</details>

<details>
<summary>Scenario B: After every deploy, a Kafka Streams application takes 20 minutes to restore state before processing resumes.</summary>

State stores are rebuilt from changelog topics when a task moves to an instance without local state. Reduce restore time with persistent volumes for RocksDB state (StatefulSet), `num.standby.replicas` so warm copies exist elsewhere, static membership and cooperative rebalancing so tasks don't move during rolling restarts, and compacted changelogs to keep them small. Monitor restore progress and lag.
</details>

## What an SDE-2 should know

- Why KRaft replaced ZooKeeper, how it works, and that Kafka 4.0 is KRaft-only.
- Log compaction semantics, tombstones and use cases.
- Kafka Streams' model (tasks, state stores, changelogs, windows, EOS v2) at a conceptual level.
- What Kafka Connect, Debezium and Schema Registry are for.

## Quick revision summary

- KRaft: Raft controller quorum, `__cluster_metadata` log, brokers replicate metadata. ZooKeeper removed in 4.0.
- Compaction: latest value per key, tombstones (null) expire after `delete.retention.ms` (24 h). Offsets keep gaps. Used by `__consumer_offsets` and changelogs.
- Kafka Streams: library, tasks per partition, RocksDB state + changelogs, windows with grace, `exactly_once_v2`.
- Connect + Debezium for CDC. Schema Registry for compatibility.

## Sources

- Apache Kafka documentation, KRaft: https://kafka.apache.org/documentation/#kraft
- KIP-500, Replace ZooKeeper with a self-managed metadata quorum: https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum
- Apache Kafka documentation, ZooKeeper to KRaft migration: https://kafka.apache.org/documentation/#kraft_zk_migration
- Apache Kafka documentation, Log compaction: https://kafka.apache.org/documentation/#compaction
- Apache Kafka Streams documentation: https://kafka.apache.org/documentation/streams/
- Apache Kafka Streams, Core concepts (tasks, state, processing guarantees): https://kafka.apache.org/documentation/streams/core-concepts
- Apache Kafka documentation, Kafka Connect: https://kafka.apache.org/documentation/#connect
- Debezium documentation: https://debezium.io/documentation/
- Confluent documentation, Schema Registry compatibility types: https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html
