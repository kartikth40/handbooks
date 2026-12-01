# Replication, Partitioning and Sharding

**Priority: Must know.** This chapter covers the database-specific mechanics of scaling and redundancy in PostgreSQL, MySQL and (briefly) MongoDB: how replication ships changes, what replication lag does to your application, how failover works and loses data, when table partitioning helps, and what sharding costs. The general theory (consistency models, consistent hashing, quorums) lives in [Replication, Partitioning and Consistent Hashing](../07-distributed-systems/replication-partitioning.md).

## Terminology

| Term | Meaning |
|---|---|
| **Replication** | Copies of the *same* data on several nodes, for availability, durability and read scaling |
| **Partitioning** (in one database) | Splitting one logical table into several physical pieces on the *same* server |
| **Sharding** (horizontal partitioning across servers) | Splitting data across *different* database servers, each owning a subset of rows |
| **Vertical partitioning** | Splitting columns (or whole tables or services) into separate stores |

Replication improves availability and read capacity. It does not increase write capacity or the dataset size a node can hold. Sharding does both, at a large complexity cost.

## Replication

### Leader-follower (primary-replica)

```mermaid
flowchart LR
    App -->|writes + critical reads| P[(Primary)]
    P -->|WAL / binlog stream| R1[(Replica 1)]
    P -->|WAL / binlog stream| R2[(Replica 2)]
    App -->|lag-tolerant reads| R1
    App -->|reports| R2
```

All writes go to the **primary**. It streams its change log to **replicas**, which apply it. Replicas serve reads.

### PostgreSQL

- **Physical (streaming) replication:** ships WAL records. Replicas are byte-for-byte copies of the whole cluster (same major version), read-only (**hot standby**).
- **Logical replication:** decodes WAL into row-level changes per table (publications and subscriptions). Allows selective tables, cross-version replication (used for upgrades), and feeds CDC tools such as Debezium via logical decoding.
- **Replication slots** make the primary retain WAL until a consumer has received it. An **abandoned slot makes WAL accumulate until the disk fills**, a well-known outage. Monitor `pg_replication_slots`.
- **Synchronous replication:** `synchronous_standby_names` plus `synchronous_commit` (`remote_write`, `on`, `remote_apply`) makes commit wait for one or more standbys. `remote_apply` additionally waits until the change is visible on the standby.
- Hot standby conflicts: long queries on a replica may be cancelled when the replica must apply WAL that removes rows the query still needs (`hot_standby_feedback` trades this for bloat on the primary).

### MySQL

- **Binary log (binlog)** replication: the primary writes committed changes to the binlog. Replicas' I/O threads copy them into a relay log, and SQL (applier) threads apply them. Multi-threaded appliers parallelise application.
- **Binlog formats:** `ROW` (the default since 5.7.7: actual row changes, deterministic), `STATEMENT` (SQL statements, smaller but non-deterministic functions break it), `MIXED`.
- **GTIDs** (global transaction ids) identify each transaction, which simplifies failover and repointing replicas.
- **Asynchronous** by default. **Semi-synchronous** replication makes the primary wait until at least one replica has *received* (not applied) the transaction before acknowledging commit.
- **Group Replication / InnoDB Cluster** provides a Paxos-based multi-member group with automatic failover (single-primary mode recommended).

### Synchronous vs asynchronous

| Mode | Commit returns when | Data loss on primary failure | Latency | Availability risk |
|---|---|---|---|---|
| Asynchronous | Primary has written it locally | **Recent commits can be lost** (those not yet replicated) | Lowest | Primary unaffected by replica health |
| Semi-synchronous (MySQL) | At least one replica has received it | Minimal (acknowledged writes exist on a replica) | +1 network RTT | Falls back to async after a timeout, unless configured otherwise |
| Synchronous (PostgreSQL) | Standby has flushed (or applied) it | None for acknowledged commits | +RTT and standby fsync | If the sync standby is down, **commits block** (unless configured with quorum or multiple candidates) |

Managed services hide some of this: **Amazon RDS Multi-AZ** keeps a synchronous standby for failover. **Aurora** replicates storage across availability zones with a quorum write. Know your provider's guarantees.

### Replication lag and what it breaks

Asynchronous replicas are behind the primary by milliseconds normally, and by seconds or minutes under heavy writes, long-running applies, or large transactions.

Anomalies the application sees:

| Anomaly | Example | Mitigation |
|---|---|---|
| **Read-your-writes violation** | User updates their address (primary), the next page reads from a replica and shows the old address | Read from the primary for a short time after a user's write, or route by session. Some systems track the commit position (LSN/GTID) and wait for the replica to catch up |
| **Monotonic reads violation** | Two reads hit different replicas, the second one more lagged, so data appears to go backwards | Stick a user or session to one replica |
| **Stale decision** | Balance read from a replica used to approve a payment | **Never make financial decisions on replica reads.** Read from the primary inside the transaction |
| Causality broken | A comment visible before the post it replies to | Consistent prefix reads, primary for dependent reads |

Monitor lag: PostgreSQL `pg_stat_replication` (`replay_lag`) or `now() - pg_last_xact_replay_timestamp()` on the replica. MySQL `SHOW REPLICA STATUS` (`Seconds_Behind_Source`, which is approximate) or heartbeat tables (pt-heartbeat).

### Read/write splitting in Spring

```java
public class RoutingDataSource extends AbstractRoutingDataSource {
    @Override
    protected Object determineCurrentLookupKey() {
        return TransactionSynchronizationManager.isCurrentTransactionReadOnly() ? "replica" : "primary";
    }
}
```

Wrap the routing data source in a `LazyConnectionDataSourceProxy`, because the routing decision must happen **after** the transaction's read-only flag is set, and by default the connection is fetched at transaction begin. `@Transactional(readOnly = true)` then routes to replicas. Treat replica routing as an explicit choice per use case (lag-tolerant reads only), not a blanket default. Alternatively, use driver or proxy features (MySQL Connector/J replication connections, ProxySQL, PgBouncer with separate pools, Aurora reader endpoints).

### Failover

When the primary fails, a replica must be **promoted** and clients repointed.

```mermaid
sequenceDiagram
    participant M as Failure detector (Patroni / orchestrator / managed service)
    participant P as Old primary
    participant R as Replica
    participant C as Clients
    M->>P: Health checks fail
    M->>R: Promote (choose the most up-to-date replica)
    M->>C: Update DNS / VIP / service endpoint
    Note over P: Must be fenced:<br/>prevented from accepting writes if it comes back
    C->>R: Reconnect, retry in-flight transactions
```

Key issues:

- **Data loss with async replication:** transactions committed on the old primary but not yet replicated are lost (or must be reconciled manually). For payments this means a transaction the user saw as successful may disappear. Use synchronous or semi-synchronous replication for financial systems, and reconcile with external systems (PSPs, banks) after failover.
- **Split brain:** if the old primary is still alive (network partition) and accepts writes, two primaries diverge. Prevented by **fencing** (STONITH, revoking its storage or network access, or a consensus-based leader lease as in Patroni with etcd).
- **Client behaviour:** connections to the old primary fail. Pools must evict dead connections, applications must retry idempotently, and DNS caching must not pin the old address (see [DNS and TLS](../01-fundamentals/dns-tls.md)).
- **Failover time:** typically from tens of seconds to a couple of minutes, including detection. Design for writes being unavailable for that period.
- Tools: **Patroni** (PostgreSQL, with etcd/Consul/ZooKeeper), **orchestrator** or MySQL InnoDB Cluster (MySQL), managed services (RDS, Aurora, Cloud SQL).

### Multi-leader and leaderless (awareness)

- **Multi-leader** (writes accepted in several regions) requires conflict resolution (last-write-wins, application merge). Rarely appropriate for financial data.
- **Leaderless** (Dynamo-style: Cassandra, DynamoDB internals) uses quorums (`W + R > N`). See [Replication, Partitioning and Consistent Hashing](../07-distributed-systems/replication-partitioning.md).

## Table partitioning (within one database)

### PostgreSQL declarative partitioning (10+)

```sql
CREATE TABLE ledger_entries (
    id          bigint NOT NULL,
    account_id  bigint NOT NULL,
    amount      bigint NOT NULL,
    booked_at   timestamptz NOT NULL,
    PRIMARY KEY (id, booked_at)              -- PK/unique constraints must include the partition key
) PARTITION BY RANGE (booked_at);

CREATE TABLE ledger_entries_2025_03 PARTITION OF ledger_entries
    FOR VALUES FROM ('2025-03-01') TO ('2025-04-01');
```

Partitioning methods: **range** (time, the most common), **list** (region, tenant group), **hash** (spread evenly).

Benefits:

- **Partition pruning:** queries with a predicate on the partition key scan only relevant partitions.
- **Cheap data retention:** `DETACH PARTITION` / `DROP TABLE` for an old month is instant, while `DELETE` of millions of rows creates bloat and WAL.
- Smaller per-partition indexes, and vacuum works per partition.
- Different storage or indexing for hot and cold partitions.

Costs and caveats:

- **Primary keys and unique constraints must include the partition key** (no global unique index across partitions in PostgreSQL), which complicates idempotency-key uniqueness. Often solved with a separate non-partitioned lookup table.
- Queries without the partition key scan all partitions.
- Too many partitions (thousands) increases planning time.
- Partitions must be created ahead of time (use `pg_partman` or a scheduled job), or inserts fail. A default partition catches strays.

### MySQL partitioning

MySQL supports `RANGE`, `LIST`, `HASH` and `KEY` partitioning within InnoDB, with similar rules (every unique key must include the partitioning columns) and restrictions (no foreign keys on partitioned InnoDB tables). It is used mostly for time-based retention.

## Sharding

### When you actually need it

Sharding is justified when a single primary cannot handle the **write throughput** or the **dataset size**, after you have exhausted: query and index optimisation, vertical scaling (large instances go a long way), read replicas, caching, partitioning and archiving, and splitting unrelated data into separate databases (functional partitioning per service). Many large companies run very large single PostgreSQL or MySQL primaries. Sharding too early buys complexity you pay for on every feature.

### Choosing a shard key

The shard key decides everything. Good keys:

- Have **high cardinality** and **even distribution** of data and load.
- Match the **dominant access pattern**, so most queries hit one shard: shard by `merchant_id` if almost every query is per merchant.
- Keep **related data together** so transactions stay on a single shard (orders and their items share `customer_id`).
- Are **immutable** (moving a row between shards is a distributed operation).

Bad keys: timestamps with range sharding (all new writes hit the latest shard), low-cardinality values (country), and keys with huge skew (one mega-merchant creates a **hot shard**).

### Sharding strategies

| Strategy | How | Pros | Cons |
|---|---|---|---|
| Range | Shard by key ranges (A–F, G–M) | Efficient range queries | Hot spots for sequential keys. Needs rebalancing |
| Hash | `shard = hash(key) mod N` | Even distribution | Range queries scatter. **Changing N moves most keys**, unless you use consistent hashing or many fixed logical shards |
| Consistent hashing / fixed logical shards | Map keys to many virtual buckets (for example 1024), buckets to physical shards | Rebalancing moves whole buckets | Slightly more indirection |
| Directory / lookup | A mapping service stores key → shard | Flexible, supports moving tenants | Lookup is a dependency and potential bottleneck |
| Geographic / tenant-based | Shard per region or large tenant | Data residency, isolation | Uneven sizes |

### What sharding costs

| Problem | Why | Approaches |
|---|---|---|
| Cross-shard queries | Data for one query lives on many shards | Scatter-gather with merge, denormalised read models, a search or analytics store fed by CDC |
| Cross-shard transactions | No single ACID transaction spans shards | Design so transactions stay on one shard. Otherwise Sagas or 2PC (see [Distributed Transactions](../07-distributed-systems/distributed-transactions.md)) |
| Joins | Across shards they must happen in the application | Co-locate related data, duplicate reference data on every shard |
| Global uniqueness | Auto-increment per shard collides | UUID v7, Snowflake-style ids (timestamp + node + sequence), or a central id service |
| Global secondary indexes | "Find payment by PSP reference" when sharded by merchant | Separate lookup table (sharded by the other key), or a search index |
| Rebalancing and resharding | Data growth is uneven | Logical shards from day one, online migration tooling (dual writes or CDC-based copy, then cutover) |
| Operational overhead | N databases to back up, upgrade, monitor | Automation, managed solutions |
| Hot shards | Skewed tenants | Split large tenants onto dedicated shards, sub-shard by another key |

### Tools

- **Vitess** (MySQL): sharding middleware used at very large scale, with resharding workflows.
- **Citus** (PostgreSQL extension): distributed tables with a coordinator, co-located joins.
- **MongoDB:** native sharding with mongos routers and a balancer (see [MongoDB](mongodb.md)).
- **Distributed SQL** (CockroachDB, YugabyteDB, Google Spanner, TiDB): automatic sharding with consensus replication and distributed transactions, at a latency cost per write.

## Real-world backend examples

- **Payments platform:** primary + synchronous standby in another AZ for failover, two async read replicas for dashboards and exports. Balance checks always on the primary.
- **Ledger table** partitioned by month. Old partitions are detached and archived to object storage after the retention period.
- **Multi-tenant SaaS billing:** sharded by `tenant_id` with 1024 logical shards mapped to 8 physical clusters. Large tenants get dedicated clusters.
- **Lookup by external reference** (PSP transaction id) in a merchant-sharded system: a small `psp_ref → merchant_id` mapping table, or a search index fed by CDC.

## Failure scenarios and edge cases

| Scenario | Impact | Mitigation |
|---|---|---|
| Async replica promoted after primary crash | Last commits lost | Sync/semi-sync replication, reconciliation |
| Old primary returns and accepts writes | Split brain, divergent data | Fencing, consensus-based failover |
| Replica lag spikes during a bulk job | Stale reads, users confused | Throttle bulk writes, route critical reads to primary, lag-aware routing |
| Abandoned replication slot (PG) | Disk fills with WAL, primary stops | Monitor slots, `max_slot_wal_keep_size` (PG 13+) |
| Long query on hot standby cancelled | Report fails | `hot_standby_feedback` (with bloat trade-off), dedicated reporting replica with relaxed settings |
| Missing future partition | Inserts fail | Automated partition creation, default partition, alerts |
| Hot shard | One shard saturated | Re-split, better shard key, dedicated shard for big tenants |
| Resharding with `hash mod N` | Most data must move | Logical shards or consistent hashing from the start |

## Trade-offs summary

| Technique | Solves | Doesn't solve | Main cost |
|---|---|---|---|
| Read replicas | Read throughput, HA, reporting isolation | Write throughput | Lag and stale reads |
| Sync replication | Zero data loss on failover | Throughput | Write latency, availability coupling |
| Partitioning | Retention, pruning, maintenance on huge tables | Single-server limits | Constraint and key restrictions |
| Sharding | Write throughput, data size | Simplicity | Cross-shard queries and transactions, operations |
| Distributed SQL | Sharding with transactions | Latency, cost | Per-write consensus latency |

## Common mistakes and misconceptions

- **"Add read replicas to scale writes."** Replicas don't scale writes.
- **"Replication is a backup."** Replication copies mistakes (an accidental `DELETE`) instantly. You still need backups and point-in-time recovery.
- **"Failover is instant and lossless."** Not with async replication.
- **Reading from replicas for decisions that need the latest state.**
- **Sharding before exhausting simpler options.**
- **Picking a shard key without studying access patterns.**
- **`hash(key) mod N` with a plan to "just add shards later".**

## Interview questions

<details>
<summary>1. How does replication work in PostgreSQL and MySQL?</summary>

PostgreSQL streaming replication ships the primary's WAL to standbys, which replay it and serve read-only queries (physical replication). Logical replication decodes WAL into row changes per table. MySQL writes committed transactions to the binlog (row format by default). Replicas copy it into a relay log and apply it with applier threads, using GTIDs to track position. Both are asynchronous by default, with synchronous (PostgreSQL) or semi-synchronous (MySQL) options.
</details>

<details>
<summary>2. What problems does replication lag cause and how do you handle them?</summary>

Stale reads: users not seeing their own writes, data appearing to move backwards across replicas, and decisions based on outdated data. Handle it by routing reads that need freshness (just-written data, anything financial) to the primary, sticking sessions to a replica for monotonic reads, waiting for a replica to reach a known commit position when needed, monitoring lag, and treating replica reads as eventually consistent by design.
</details>

<details>
<summary>3. Synchronous vs asynchronous replication trade-offs?</summary>

Async gives the lowest write latency and keeps the primary independent of replica health, but recent commits can be lost on failover. Sync waits for a standby to confirm, giving no loss of acknowledged commits, but adds latency to every commit and can block writes if the synchronous standby is unavailable (mitigated by quorum sync with several standbys). Semi-sync in MySQL waits for receipt by a replica, a middle ground.
</details>

<details>
<summary>4. What is split brain and how is it prevented?</summary>

Two nodes both believe they are primary and accept writes, typically after a network partition during failover, causing divergent data. Prevented by fencing the old primary (cutting it off from storage or the network, or STONITH) and by consensus-based leader election with leases (Patroni with etcd, Raft-based systems), so only a node holding a valid lease can accept writes.
</details>

<details>
<summary>5. Partitioning vs sharding?</summary>

Partitioning splits a table into pieces within a single database server, giving pruning, easier retention and maintenance, but the same server's limits. Sharding distributes data across multiple servers, increasing write capacity and storage, but introducing cross-shard query, transaction, uniqueness and rebalancing problems.
</details>

<details>
<summary>6. How do you choose a shard key?</summary>

Pick a high-cardinality, evenly distributed, immutable key that matches the dominant access pattern so most queries and transactions touch a single shard, and that co-locates related data. Avoid monotonically increasing keys with range sharding, low-cardinality keys and keys with heavy skew. Plan for rebalancing with logical shards or consistent hashing.
</details>

<details>
<summary>7. Why is hash(key) mod N problematic?</summary>

When N changes, almost every key maps to a different shard, so adding a shard requires moving most of the data. Using many fixed logical shards mapped to physical servers, or consistent hashing, means adding capacity moves only a fraction of keys.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After a database failover, customers report successful payments that no longer exist in your system.</summary>

The old primary acknowledged commits that had not replicated to the async replica that was promoted. Short term: reconcile with PSP and bank records (they are the external source of truth) and recreate missing records. Long term: use synchronous or semi-sync replication (or a managed Multi-AZ setup with synchronous standby), make payment flows idempotent and reconcilable, and run reconciliation routinely.
</details>

<details>
<summary>Scenario B: The ledger table has 4 billion rows. Deleting data older than 7 years takes hours, causes bloat and replica lag.</summary>

Partition by time (monthly range partitions on `booked_at`), migrate data into the partitioned table online, and implement retention by detaching and archiving old partitions, which is near-instant with no bloat. Ensure queries include the date predicate for pruning, and handle the uniqueness constraint (include `booked_at` in the PK or use a separate idempotency table).
</details>

<details>
<summary>Scenario C: You must scale a payments database that has hit write limits on the largest instance. How do you approach sharding?</summary>

First verify it's truly write-bound (not missing indexes, lock contention or unbatched writes) and offload what you can (move analytics off the primary, archive cold data, split unrelated domains into separate databases). If sharding is needed, choose `merchant_id` (most queries and transactions are per merchant), create many logical shards mapped to physical clusters, use globally unique time-ordered ids, build lookup tables for cross-merchant access paths (PSP reference), keep transactions single-shard, and migrate with CDC-based copying and a controlled cutover. Consider Vitess or Citus instead of building routing yourself.
</details>

## What an SDE-2 should know

- PostgreSQL WAL streaming and logical replication, MySQL binlog/GTID replication, and replication slots.
- Sync, semi-sync and async trade-offs, and data loss on failover.
- Replication lag anomalies and routing strategies, including Spring routing data sources.
- Failover mechanics, split brain and fencing.
- Table partitioning benefits and constraints.
- Shard key selection, strategies, and the costs of sharding.

## Quick revision summary

- Replicas scale reads and availability, not writes. Async = possible loss on failover.
- PG: WAL streaming (physical), logical decoding, slots (watch disk). MySQL: binlog ROW, GTID, semi-sync.
- Lag breaks read-your-writes and monotonic reads. Financial decisions on the primary only.
- Failover needs fencing to avoid split brain. Clients must retry idempotently.
- Partitioning: pruning and cheap retention. Unique keys must include the partition key.
- Sharding: last resort. Shard key = access pattern + even distribution. Logical shards. Cross-shard = Sagas/read models.

## Sources

- PostgreSQL documentation, High availability, load balancing and replication: https://www.postgresql.org/docs/current/high-availability.html
- PostgreSQL documentation, Logical replication: https://www.postgresql.org/docs/current/logical-replication.html
- PostgreSQL documentation, Replication slots: https://www.postgresql.org/docs/current/warm-standby.html#STREAMING-REPLICATION-SLOTS
- PostgreSQL documentation, Table partitioning: https://www.postgresql.org/docs/current/ddl-partitioning.html
- MySQL 8.0 reference, Replication: https://dev.mysql.com/doc/refman/8.0/en/replication.html
- MySQL 8.0 reference, Semisynchronous replication: https://dev.mysql.com/doc/refman/8.0/en/replication-semisync.html
- MySQL 8.0 reference, GTID-based replication: https://dev.mysql.com/doc/refman/8.0/en/replication-gtids.html
- MySQL 8.0 reference, Partitioning: https://dev.mysql.com/doc/refman/8.0/en/partitioning.html
- Spring Framework, `AbstractRoutingDataSource`: https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/jdbc/datasource/lookup/AbstractRoutingDataSource.html
- Spring Framework, `LazyConnectionDataSourceProxy`: https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/jdbc/datasource/LazyConnectionDataSourceProxy.html
- Patroni documentation: https://patroni.readthedocs.io/
- Vitess documentation: https://vitess.io/docs/
- Citus documentation: https://docs.citusdata.com/
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapters 5 and 6 (book).
