# LSM Trees vs B-Trees

**Priority: Advanced.** A useful differentiator: knowing why Cassandra, RocksDB and many time-series and Kafka-adjacent stores use log-structured merge trees, while PostgreSQL, MySQL and MongoDB's WiredTiger default to B-trees, lets you reason about write-heavy system design. B-tree basics are in [Indexes and B+Trees](indexes-btree.md).

## The core difference

| | B-tree (update in place) | LSM tree (log-structured, append and merge) |
|---|---|---|
| Write | Find the page, modify it in place (plus WAL) | Append to a log and an in-memory table, write sorted files sequentially later |
| Read | Descend one tree | May check several structures (memtable plus several on-disk files) |
| Background work | Page splits, vacuum or purge | **Compaction**: merging files and discarding overwritten or deleted values |
| Best at | Read-heavy and mixed OLTP, range queries, predictable latency | Write-heavy ingestion, high write throughput on SSDs and HDDs |
| Used by | PostgreSQL, InnoDB, WiredTiger (default), SQL Server, Oracle | RocksDB, LevelDB, Cassandra, ScyllaDB, HBase, Bigtable, CockroachDB (Pebble), TiKV, MyRocks, many time-series DBs |

## How an LSM tree works

```mermaid
flowchart TB
    W[Write: key=v] --> WAL[(Commit log / WAL<br/>append-only, for durability)]
    W --> MT[Memtable<br/>sorted in memory, e.g. skip list]
    MT -->|full: flush| L0[(L0 SSTables)]
    L0 -->|compaction| L1[(L1 SSTables)]
    L1 -->|compaction| L2[(L2 SSTables, ~10x larger)]
    R[Read: key] --> MT
    R --> BF{Bloom filter per SSTable:<br/>maybe present?}
    BF -- maybe --> SST[Search SSTable index block]
```

1. **Write path:** append the write to a **commit log** (for crash recovery) and insert into the **memtable**, a sorted in-memory structure. Acknowledge. Writes are sequential appends plus a memory insert, so they're very fast.
2. **Flush:** when the memtable reaches a size threshold, it becomes immutable and is written to disk as a **sorted string table (SSTable)**: an immutable file of sorted key-value pairs with an index and a **Bloom filter**.
3. **Updates and deletes** don't modify old files. An update writes a newer version. A delete writes a **tombstone**. The newest version wins on read.
4. **Read path:** check the memtable, then SSTables from newest to oldest. **Bloom filters** let the engine skip files that definitely don't contain the key (false positives possible, false negatives not). Range scans merge sorted iterators across files.
5. **Compaction:** background merging of SSTables removes overwritten values and expired tombstones, keeping the number of files (and therefore read cost) bounded.

### Compaction strategies

| Strategy | How | Good for | Cost |
|---|---|---|---|
| Size-tiered (STCS, Cassandra's classic default) | Merge similarly sized SSTables together | Write-heavy | High space amplification (temporary 2x during compaction), more files per read |
| Leveled (LCS, RocksDB default style) | Levels with non-overlapping key ranges, each about 10x larger than the previous | Read-heavy, predictable reads | Higher write amplification |
| Time-window (TWCS) | Compact within time buckets, drop whole buckets on expiry | Time-series with TTL | Bad for out-of-order updates |

## The amplification trade-offs

Storage engines trade three costs against each other (often called the RUM conjecture: read, update, memory):

| Amplification | Definition | B-tree | LSM |
|---|---|---|---|
| **Write amplification** | Bytes written to disk per byte of logical write | Rewrites a whole page (8–16 KB) for a small change, plus WAL and full-page images | Data rewritten during each compaction level. Can be 10x+ with leveled compaction |
| **Read amplification** | Disk reads per logical read | Low: one tree descent | Higher: memtable + several levels, mitigated by Bloom filters and caches |
| **Space amplification** | Disk used per byte of live data | Fragmentation, half-full pages, bloat | Obsolete versions and tombstones until compaction |

Neither wins universally. LSMs typically sustain higher write throughput and compress better (immutable sorted files compress well). B-trees typically give lower and more predictable read latency, simpler range scans, and natural in-place transactional locking.

## Failure scenarios and operational issues

| Issue | Engine | Effect | Mitigation |
|---|---|---|---|
| Compaction falling behind | LSM | Read amplification grows, write stalls (RocksDB throttles writes) | Tune compaction throughput, provision I/O |
| Tombstone accumulation | Cassandra | Reads scan huge numbers of tombstones, query failures (tombstone thresholds) | Avoid delete-heavy patterns or queue-like tables, TWCS for TTL data |
| Latency spikes during compaction | LSM | p99 jitter | Rate-limit compaction, separate disks |
| Page splits and bloat | B-tree | Fragmentation, larger indexes | Sequential keys, fillfactor, vacuum, rebuilds |
| Random-write I/O | B-tree | Write throughput limited by random I/O | Buffer pool, SSDs, batching |

## Real-world backend examples

- **Kafka** itself is a segment-based append-only log rather than an LSM tree, but it uses the same principle: sequential writes and immutable segments give high throughput (see [Kafka Architecture](../06-kafka/architecture.md)).
- **Kafka Streams state stores** use RocksDB (an LSM) by default for local key-value state.
- **Cassandra or ScyllaDB** for high-volume transaction history or device telemetry: write-heavy, queried by partition key and time.
- **CockroachDB and TiDB** use LSM-based storage (Pebble, RocksDB/TiKV) under a distributed SQL layer.
- **MyRocks** (RocksDB engine for MySQL) is used where storage efficiency and write amplification matter more than read latency.

## Interview questions

<details>
<summary>1. How does an LSM tree achieve high write throughput?</summary>

Writes go to an append-only commit log and an in-memory sorted memtable, so the disk sees only sequential appends. When the memtable fills, it is flushed as an immutable sorted file. Updates and deletes write new versions or tombstones instead of modifying data in place. Background compaction merges files later. Random in-place page writes, which limit B-tree write throughput, are avoided.
</details>

<details>
<summary>2. Why are LSM reads more expensive, and how is that mitigated?</summary>

A key may exist in the memtable or in several SSTables across levels, so a read may check multiple structures, newest first. Bloom filters skip files that can't contain the key, block caches keep hot data in memory, leveled compaction bounds the number of files per level, and compaction removes obsolete versions.
</details>

<details>
<summary>3. Compare write, read and space amplification between B-trees and LSM trees.</summary>

B-trees have low read amplification (one tree descent) but write amplification from rewriting whole pages for small changes, and space overhead from fragmentation. LSMs have low write cost at ingestion but rewrite data during compaction (write amplification depends on the strategy), higher read amplification, and space amplification from obsolete versions and tombstones until compaction. Leveled compaction favours reads and space, while size-tiered favours writes.
</details>

<details>
<summary>4. When would you choose an LSM-based store?</summary>

For write-heavy workloads with large volumes (event ingestion, time-series, logs, messaging histories, IoT), where queries follow a key and possibly time order, and where compression and sequential I/O matter. For OLTP with complex queries, low and stable read latency and in-place transactional updates, a B-tree engine is usually the better default.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: You need to store 200,000 payment-event writes per second, read mostly by event ID and recent time range. Which storage engine family fits?</summary>

Write volume dominates, and reads are key lookups or recent ranges, which suits an LSM-based store (Cassandra, ScyllaDB, RocksDB-backed systems): sequential writes, cheap ingestion, bloom filters for point reads, time-window compaction for time-ordered data with TTL. A B-tree database would need sharding much earlier because of random write I/O. Keep the transactional source of truth (payment state, ledger) in a relational database; the event store is an append-heavy secondary store.
</details>

<details>
<summary>Scenario B: Read latency on a Cassandra table rose sharply after a job deleted millions of rows.</summary>

Deletes in LSM stores write **tombstones**, which reads must scan past until compaction removes them after `gc_grace_seconds`. Queries over ranges full of tombstones get slow and can hit tombstone thresholds. Fixes: avoid delete-heavy patterns (use TTLs and time-window compaction so whole SSTables expire), model data so deletes drop whole partitions, and run or tune compaction. Monitor tombstones scanned per read.
</details>

## What an SDE-2 should know

- The write and read paths of an LSM tree: commit log, memtable, SSTables, Bloom filters, compaction.
- Size-tiered vs leveled compaction at a high level.
- Write, read and space amplification and why neither structure wins everywhere.
- Which well-known systems use which structure.

## Quick revision summary

- B-tree: update in place, cheap reads, random writes. PostgreSQL, InnoDB, WiredTiger.
- LSM: append to log + memtable, flush to immutable SSTables, compact in background. Cassandra, RocksDB.
- Bloom filters skip SSTables. Tombstones mark deletes until compaction.
- Leveled compaction: better reads, more write amplification. Size-tiered: better writes, more space.

## Sources

- O'Neil et al., "The Log-Structured Merge-Tree (LSM-Tree)" (1996): https://www.cs.umb.edu/~poneil/lsmtree.pdf
- RocksDB wiki, Overview and compaction: https://github.com/facebook/rocksdb/wiki/RocksDB-Overview
- RocksDB wiki, Leveled compaction: https://github.com/facebook/rocksdb/wiki/Leveled-Compaction
- Apache Cassandra documentation, Storage engine: https://cassandra.apache.org/doc/latest/cassandra/architecture/storage-engine.html
- Apache Cassandra documentation, Compaction: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/index.html
- Athanassoulis et al., "Designing Access Methods: The RUM Conjecture" (EDBT 2016): https://openproceedings.org/2016/conf/edbt/paper-12.pdf
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 3 "Storage and Retrieval" (book).
