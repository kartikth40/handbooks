# MongoDB Fundamentals and Internals

**Priority: Must know.** MongoDB is in your stack, so interviewers will probe it more deeply than the other NoSQL systems: schema design (embed vs reference), indexes and `explain()`, WiredTiger, replica sets, write and read concerns, transactions, and sharding with shard key choice. Facts below target MongoDB 7 and 8. The comparison with relational systems is in [SQL vs NoSQL](sql-vs-nosql.md), and Spring integration is in [Spring Data MongoDB and Spring Kafka](../03-spring-boot/spring-mongo-kafka.md).

## Data model

- A **document** is a BSON object (binary JSON with extra types: `ObjectId`, `Date`, `Decimal128`, `Int64`, binary). Documents live in **collections** within a **database**.
- Maximum document size is **16 MB**. Larger binary content belongs in GridFS or object storage.
- Every document has a unique **`_id`** (indexed automatically). The default `ObjectId` is 12 bytes: a 4-byte timestamp, a 5-byte random value per process, and a 3-byte incrementing counter. It is roughly time-ordered.
- **Use `Decimal128` (or integer minor units) for money**, never `double`.
- Schema is flexible, but you can enforce it with **JSON Schema validation** on a collection (`$jsonSchema` validator).

## Schema design: embed or reference

The guiding principle: **data that is accessed together should be stored together**, within the limits of document size and growth.

| Embed when | Reference when |
|---|---|
| The relationship is "contains" (one-to-few): order → line items, payment → status history | The relationship is one-to-many with many, or unbounded (merchant → millions of transactions) |
| Child data is read with the parent most of the time | Children are accessed independently |
| Child data does not grow without bound | The array would grow indefinitely (**unbounded arrays** hurt: document growth, index entries per element, 16 MB limit) |
| You need atomic updates across parent and child (single-document atomicity) | Many-to-many relationships |

```javascript
// Embedded: one read returns the whole aggregate; updates are atomic
{
  _id: "pay_8f3k",
  merchantId: "m_42",
  amount: NumberDecimal("1999.00"),
  currency: "INR",
  status: "CAPTURED",
  history: [
    { status: "AUTHORIZED", at: ISODate("2025-03-01T10:15:30Z") },
    { status: "CAPTURED",   at: ISODate("2025-03-01T10:16:02Z") }
  ],
  card: { brand: "VISA", last4: "4242", tokenRef: "tok_..." }
}
```

### Common schema patterns

| Pattern | Idea | Example |
|---|---|---|
| Extended reference | Copy the few fields you always need from the referenced document | Store `merchantName` in each payment to avoid a lookup. Accept staleness or update on change |
| Subset | Embed only the most recent N items, keep the rest in another collection | Last 10 transactions embedded in an account summary |
| Bucket | Group many small items into one document per time window | Transactions per account per day, IoT readings per hour |
| Computed | Store precomputed aggregates, updated on write | Running totals per merchant per day |
| Outlier | Handle the rare huge case separately | A mega-merchant with overflow documents |
| Schema versioning | `schemaVersion` field, migrate lazily on read or in background | Evolving documents without downtime |

## Indexes

MongoDB indexes are **B-trees** (managed by WiredTiger) and the same principles apply as in [Indexes and B+Trees](indexes-btree.md): selectivity, write cost, prefix usage.

| Index type | Notes |
|---|---|
| Single field | Including `_id` (automatic, unique) |
| Compound | Field order matters. Prefixes are usable |
| Multikey | Created automatically when an indexed field is an array: one index entry per element. A compound index can include at most one array field per document |
| Unique | Enforce uniqueness (idempotency keys). On sharded collections the index must include the shard key as a prefix |
| Partial | Index only documents matching a filter, such as `{ status: "PENDING" }` |
| Sparse | Index only documents that have the field (partial indexes are more flexible) |
| TTL | Delete documents automatically after a time, based on a date field. A background task runs about every 60 seconds, so deletion is not exact |
| Text, wildcard, geospatial (2dsphere), hashed | Search, dynamic fields, location, hashed sharding |

### The ESR rule for compound indexes

Order compound index fields as **Equality, then Sort, then Range**:

```javascript
// Query: one merchant's captured payments above an amount, newest first
db.payments.find({ merchantId: "m_42", status: "CAPTURED", amount: { $gte: 1000 } })
           .sort({ createdAt: -1 }).limit(50)

// ESR index: equality fields, then the sort field, then the range field
db.payments.createIndex({ merchantId: 1, status: 1, createdAt: -1, amount: 1 })
```

Putting the range field before the sort field would force an in-memory sort (`SORT` stage), which is limited by memory (100 MB per sort stage by default before needing `allowDiskUse`, which is enabled by default for queries from MongoDB 6.0).

### Reading explain()

```javascript
db.payments.find({ merchantId: "m_42", status: "CAPTURED" })
           .sort({ createdAt: -1 }).limit(50)
           .explain("executionStats")
```

| Field | Look for |
|---|---|
| `winningPlan.stage` | `IXSCAN` → `FETCH` is good. **`COLLSCAN`** means no usable index. A `SORT` stage means an in-memory sort |
| `nReturned` | Documents returned |
| `totalKeysExamined` | Index entries read |
| `totalDocsExamined` | Documents fetched |
| `executionTimeMillis` | Time |

The ideal ratio is `totalKeysExamined ≈ totalDocsExamined ≈ nReturned`. Large ratios mean the index is not selective for this query. A **covered query** (all fields in the index, projection excludes `_id` or `_id` is in the index) shows `totalDocsExamined: 0`.

MongoDB's query planner caches the winning plan per **query shape** and re-evaluates when performance degrades or the cache is cleared.

## WiredTiger storage engine

The default storage engine since MongoDB 3.2.

- **Document-level concurrency control:** writers to different documents in a collection don't block each other. Writes to the same document are serialised.
- **MVCC with snapshots:** reads see a consistent point-in-time view. Checkpoints write consistent snapshots to disk (every 60 seconds by default).
- **Journal (write-ahead log):** changes are written to the journal so that data since the last checkpoint can be recovered after a crash. With `j: true` (and by default with `w: "majority"` when `writeConcernMajorityJournalDefault` is true), a write is acknowledged only after it reaches the on-disk journal.
- **Compression:** snappy for collections by default (zstd and zlib available), prefix compression for indexes.
- **Cache:** by default the larger of 50% of (RAM − 1 GB) or 256 MB. The OS file cache holds compressed data on top. **The working set (frequently accessed documents and indexes) should fit in the cache**, otherwise performance drops sharply.

## Replica sets

```mermaid
flowchart LR
    App[Driver] -->|writes| P[(Primary)]
    P -->|oplog| S1[(Secondary)]
    P -->|oplog| S2[(Secondary)]
    S1 <-. heartbeats / elections .-> S2
    S1 <-.-> P
    App -. reads per read preference .-> S1
```

- A **replica set** is a group of `mongod` processes with one **primary** and multiple **secondaries** (typically 3 or 5 voting members, an odd number for majorities).
- The primary records every write in the **oplog** (a capped collection of idempotent operations). Secondaries pull and apply it asynchronously.
- **Elections:** members exchange heartbeats (every 2 seconds). If the primary is unreachable for `electionTimeoutMillis` (10 seconds by default), an eligible secondary calls an election, and a candidate needs votes from a **majority** of voting members. The protocol (pv1) is Raft-like, with terms preventing two primaries in the same term. Typical failover completes within about 12 seconds in good conditions (per MongoDB docs, **verify** for your setup).
- Drivers discover topology and route writes to the new primary automatically. **Retryable writes** (enabled by default in modern drivers) retry certain writes once after a network error or failover, using a transaction id so they don't apply twice.
- Arbiters vote but hold no data. Generally avoid them in production, because they weaken majority write concern guarantees when a data-bearing member is down.

### Write concern

Controls **when a write is acknowledged**.

| Write concern | Acknowledged after | Risk |
|---|---|---|
| `w: 0` | Not acknowledged | Fire-and-forget. Loss invisible |
| `w: 1` | Primary applied it | **Rollback risk**: if the primary fails before the write replicates to a majority, the new primary won't have it. When the old primary rejoins, it **rolls back** the write (saved to rollback files) |
| `w: "majority"` | A majority of voting members have it (and journaled, by default) | Durable across failover. Higher latency |
| `j: true` | Additionally on-disk journal | |
| `wtimeout` | Max wait for the write concern | On timeout the write may still have succeeded. Ambiguous outcome |

**Since MongoDB 5.0, the default write concern is `w: "majority"`** for most deployments (with exceptions, for example some arbiter configurations). For payments, use majority explicitly and never `w: 0` or `w: 1`.

### Read concern

Controls **what data a read can return** with respect to replication.

| Read concern | Returns | Notes |
|---|---|---|
| `local` (default for most reads) | Latest data on the node, possibly not majority-committed | Can return data that is later rolled back |
| `available` | Like local, for sharded collections may return orphaned documents | Lowest latency |
| `majority` | Data acknowledged by a majority, which cannot be rolled back | May be slightly stale |
| `linearizable` | Reflects all majority-acknowledged writes completed before the read started | Primary only, single-document reads, slow |
| `snapshot` | Point-in-time majority-committed snapshot | For transactions and some reads |

### Read preference

Controls **which member serves reads**: `primary` (default), `primaryPreferred`, `secondary`, `secondaryPreferred`, `nearest`, optionally with tag sets and `maxStalenessSeconds`. Secondary reads are eventually consistent, with the same lag anomalies as SQL replicas (see [Replication, Partitioning and Sharding](replication-sharding.md)).

### Causal consistency

Within a **causally consistent client session** with `majority` read and write concerns, MongoDB guarantees read-your-writes, monotonic reads and writes, and writes-follow-reads, even when reading from secondaries. The session carries cluster time and operation time tokens.

## Atomicity and transactions

- **Every single-document operation is atomic**, including updates to embedded arrays and subdocuments. Many designs need nothing more: model the aggregate as one document and use conditional updates.

```javascript
// Atomic conditional transition + history append: idempotent for duplicate webhooks
db.payments.updateOne(
  { _id: "pay_8f3k", status: "AUTHORIZED" },
  { $set: { status: "CAPTURED", capturedAt: new Date() },
    $push: { history: { status: "CAPTURED", at: new Date() } } }
)
// modifiedCount 0 => already captured (or not authorized): no double processing
```

- **Multi-document transactions** arrived in MongoDB 4.0 (replica sets) and 4.2 (sharded clusters). They provide snapshot isolation with all-or-nothing commit.
- Costs and limits:
  - Performance overhead and more contention. Sharded transactions involve a two-phase commit across shards.
  - Default maximum runtime **60 seconds** (`transactionLifetimeLimitSeconds`).
  - **Write conflicts** abort with `WriteConflict` and transient error labels. Drivers' `withTransaction` callback API **retries automatically** on `TransientTransactionError` and `UnknownTransactionCommitResult`.
  - Keep transactions short and touch few documents. MongoDB recommends modifying no more than about 1,000 documents per transaction.
- Prefer schema design (single-document atomicity) and use transactions only for genuine multi-document invariants.

```java
// Spring Data MongoDB: transactions require a MongoTransactionManager and a replica set
@Bean
MongoTransactionManager transactionManager(MongoDatabaseFactory dbFactory) {
    return new MongoTransactionManager(dbFactory);
}

@Transactional
public void transfer(String fromId, String toId, BigDecimal amount) {
    Query debitQ = Query.query(Criteria.where("_id").is(fromId).and("balance").gte(amount));
    UpdateResult r = mongoTemplate.updateFirst(debitQ, new Update().inc("balance", amount.negate()), Wallet.class);
    if (r.getModifiedCount() == 0) throw new InsufficientFundsException(fromId);
    mongoTemplate.updateFirst(Query.query(Criteria.where("_id").is(toId)),
                              new Update().inc("balance", amount), Wallet.class);
}
```

## Sharding

```mermaid
flowchart TB
    App[Application / driver] --> MS1[mongos router]
    App --> MS2[mongos router]
    MS1 & MS2 --> CFG[(Config server replica set<br/>chunk metadata)]
    MS1 & MS2 --> SH1[(Shard 1<br/>replica set)]
    MS1 & MS2 --> SH2[(Shard 2<br/>replica set)]
    MS1 & MS2 --> SH3[(Shard 3<br/>replica set)]
```

- **Shards**: each is a replica set holding a subset of the data.
- **mongos**: stateless routers that send queries to the right shards using cached metadata.
- **Config servers**: a replica set storing cluster metadata (which **chunk** of the shard key range lives on which shard).
- Data is split into **chunks** (contiguous shard key ranges, default maximum size 128 MB since MongoDB 6.0). The **balancer** migrates chunks between shards to even out data distribution.

### Shard key choice

| Strategy | Distribution | Query routing | Caveats |
|---|---|---|---|
| **Ranged** on a key | Good if values spread evenly | Range queries on the key target few shards | Monotonically increasing keys (timestamps, ObjectId) send **all inserts to one shard** (the "max chunk") |
| **Hashed** | Even distribution of writes | Equality queries targeted, range queries scatter to all shards | No efficient range queries on the key |
| **Compound** (e.g. `{ merchantId: 1, createdAt: 1 }`) | Good when the prefix has high cardinality | Per-merchant queries targeted | Large merchants may create **jumbo chunks** that can't be split (all documents with the same key value) |

Good shard keys have high cardinality, low frequency (no value dominates), and non-monotonic insertion, and they match the main query filter so queries are **targeted** rather than **scatter-gather** (broadcast to all shards).

Shard keys were immutable historically. Since **4.2 you can update a document's shard key value** (with restrictions), since **4.4 refine** a key by adding suffix fields, and since **5.0 reshard** a collection online (`reshardCollection`), an expensive operation. Choose carefully anyway.

Unique indexes on sharded collections must be prefixed by the shard key, because each shard can only enforce uniqueness for its own data.

## Aggregation pipeline

A sequence of stages processing documents: `$match` (filter, put first to use indexes), `$project`/`$addFields`, `$group`, `$sort`, `$limit`, `$lookup` (left outer join), `$unwind`, `$facet`, `$merge`/`$out` (write results). Each stage has a 100 MB memory limit unless it spills to disk (`allowDiskUse`, default true since 6.0 for many operations). Put `$match` and `$sort` early so they can use indexes, and `$project` away unneeded fields.

## Change streams

**Change streams** expose a real-time stream of inserts, updates and deletes (built on the oplog) with resume tokens. They are useful for CDC into Kafka (the MongoDB Kafka connector or Debezium use them) and for cache invalidation. They require a replica set or sharded cluster.

## Real-world backend examples

- **Payment document with status history embedded,** updated with conditional single-document updates. Duplicate PSP webhooks become no-ops.
- **Idempotency keys:** unique index on `{ merchantId: 1, idempotencyKey: 1 }`. A duplicate insert raises `E11000 duplicate key`, which you map to "return the stored result". A TTL index expires keys after 24–48 hours.
- **Notification history** with a TTL index to retain 90 days automatically.
- **Merchant activity feed** sharded by hashed `merchantId`, or by `{ merchantId, createdAt }` to keep per-merchant range queries targeted.
- **Outbox in MongoDB:** write the business document and an outbox document in a transaction (or embed pending events in the aggregate document itself for single-document atomicity), then publish via change streams.

## Failure scenarios and edge cases

| Scenario | Impact | Mitigation |
|---|---|---|
| Primary fails with `w: 1` writes not yet replicated | **Writes rolled back** after failover | `w: "majority"` |
| Reads with `local` concern during failover | Can read data later rolled back | `majority` read concern for critical reads |
| Election in progress | Writes fail for several seconds | Retryable writes, idempotent operations, timeouts |
| Working set exceeds WiredTiger cache | Disk I/O, latency spikes | More RAM, better indexes, smaller documents |
| Unbounded array growth | Large documents, slow updates, 16 MB limit | Bucket or reference pattern |
| Monotonic shard key | Single hot shard | Hashed or compound key |
| Jumbo chunks | Unbalanced shards | Higher cardinality shard key, refine shard key |
| Scatter-gather queries | Latency grows with shard count | Include the shard key in queries |
| Long transactions | Aborts at 60 s, cache pressure | Short transactions, fewer documents |
| `wtimeout` expiry | Ambiguous: the write may still succeed | Idempotent retries, read to verify |
| Secondary reads for decisions | Stale data | Primary reads, causal sessions |

## Performance considerations

- Index for your queries (ESR), avoid `COLLSCAN` on large collections, and check ratios in `explain`.
- Keep documents reasonably small and avoid rewriting large documents for small changes.
- Projections reduce network and memory.
- Avoid `skip` for deep pagination. Use range queries on an indexed field (keyset pagination).
- Batch writes with `bulkWrite` (ordered or unordered).
- Majority write concern adds latency equal to replication to a majority. Size and place members accordingly.

## Common mistakes and misconceptions

- **"MongoDB has no transactions."** Single-document atomicity always, multi-document since 4.0/4.2.
- **"MongoDB is eventually consistent."** With primary reads and majority concerns it is strongly consistent. Secondary reads are eventually consistent.
- **"`w: 1` is safe enough."** Acknowledged writes can be rolled back.
- **Modelling relationally** (one collection per table, many `$lookup`s) instead of around aggregates.
- **Unbounded embedded arrays.**
- **Using `double` for money.**
- **Picking `_id` ObjectId or a timestamp as a ranged shard key.**
- **Assuming TTL deletes exactly on time.**

## Interview questions

<details>
<summary>1. How do you decide between embedding and referencing?</summary>

Embed data that is read with the parent, belongs to it (one-to-few), doesn't grow without bound, and needs atomic updates with it. Reference when the related set is large or unbounded, accessed independently, shared (many-to-many), or would push the document toward the 16 MB limit or cause constant growth. Patterns like extended reference, subset and bucket handle the middle ground.
</details>

<details>
<summary>2. What is write concern majority and why does it matter?</summary>

The write is acknowledged only after a majority of voting replica set members have applied it (journaled by default). Such a write survives failover, because any newly elected primary must have it. With `w: 1`, a write acknowledged by the primary can be rolled back if the primary fails before replicating it. Since 5.0, majority is the default write concern in most configurations.
</details>

<details>
<summary>3. How does a replica set elect a new primary?</summary>

Members send heartbeats every two seconds. If secondaries don't hear from the primary within the election timeout (10 s default), an eligible secondary increments the term and requests votes. It needs a majority of voting members and must be at least as up to date as voters. The protocol is Raft-like, so terms prevent two primaries in the same term. Drivers rediscover the topology and send writes to the new primary. Retryable writes cover the transition.
</details>

<details>
<summary>4. Explain read concern levels.</summary>

`local` returns the node's latest data, which may not be majority-committed and could be rolled back. `majority` returns only majority-committed data, which cannot be rolled back but may be slightly stale. `linearizable` guarantees the read reflects all majority writes acknowledged before it began, on the primary, at higher cost. `snapshot` gives a point-in-time majority-committed view, used in transactions. `available` is the lowest-latency option on sharded clusters and may include orphaned documents.
</details>

<details>
<summary>5. What makes a good shard key?</summary>

High cardinality, even frequency (no dominant values), non-monotonic writes so inserts spread across shards, and alignment with the main query filters so queries are targeted to one or few shards. Hashed keys distribute writes well but scatter range queries. Compound keys like `{ merchantId, createdAt }` support per-merchant ranges but risk jumbo chunks for very large merchants.
</details>

<details>
<summary>6. How do you read a MongoDB explain plan?</summary>

Use `explain("executionStats")`. Check the winning plan stages: `IXSCAN` with `FETCH` is index use, `COLLSCAN` is a full collection scan, and a `SORT` stage means an in-memory sort. Compare `nReturned`, `totalKeysExamined` and `totalDocsExamined`: ideally they are close. Big gaps indicate an unselective or wrongly ordered index. `totalDocsExamined: 0` indicates a covered query.
</details>

<details>
<summary>7. When would you use multi-document transactions?</summary>

When an invariant genuinely spans documents or collections, such as moving value between two wallets, or writing a business document and an outbox event atomically. Otherwise prefer single-document atomic updates through schema design. Transactions add overhead, have a 60-second default lifetime, can abort on write conflicts (retry with `withTransaction`), and on sharded clusters use two-phase commit.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After a primary failover, a few payments acknowledged to merchants are missing.</summary>

The writes used `w: 1` (or the client relied on a non-default write concern). They were acknowledged by the old primary but not replicated to a majority, so they were rolled back when it rejoined. Recover them from the rollback files and reconcile with PSP records. Enforce `w: "majority"` in the connection string or client settings, enable retryable writes, and make the write path idempotent.
</details>

<details>
<summary>Scenario B: A query for a merchant's recent payments takes 2 seconds. explain shows IXSCAN on merchantId with totalDocsExamined 400,000 and nReturned 50, plus a SORT stage.</summary>

The index only covers `merchantId`, so MongoDB fetches all the merchant's documents and sorts them in memory. Create a compound index following ESR, such as `{ merchantId: 1, status: 1, createdAt: -1 }`, matching the filter and sort, so the query reads 50 index entries in order and stops. Use keyset pagination on `createdAt` and `_id` instead of `skip`.
</details>

<details>
<summary>Scenario C: A sharded collection keyed on createdAt has one shard at 90% CPU while others are idle.</summary>

A monotonically increasing shard key directs every insert to the chunk with the highest values, so a single shard takes all writes. Reshard (5.0+) to a hashed key or a compound key with a high-cardinality prefix (`{ merchantId: 1, createdAt: 1 }`), test query targeting, and plan the resharding window because it consumes resources.
</details>

## What an SDE-2 should know

- Document modelling: embed vs reference, patterns, the 16 MB limit and unbounded arrays.
- Index types, ESR ordering and reading `explain("executionStats")`.
- WiredTiger: document-level concurrency, journal, checkpoints, cache and working set.
- Replica sets: oplog, elections, rollback, write concern, read concern, read preference, causal sessions.
- Single-document atomicity, multi-document transaction costs and retries.
- Sharding architecture, chunks, balancer, shard key trade-offs, targeted vs scatter-gather queries.

## Quick revision summary

- BSON documents, 16 MB max, `_id` always indexed. `Decimal128` for money.
- Embed what you read together. Reference large or unbounded relationships.
- Compound index order: Equality, Sort, Range. `explain`: aim for keys ≈ docs ≈ returned.
- WiredTiger: document-level concurrency, journal + 60 s checkpoints, cache ≈ 50% of (RAM − 1 GB).
- Replica set: oplog, majority elections (~10 s timeout). `w: 1` can roll back. Majority default since 5.0.
- Single-document ops atomic. Transactions since 4.0/4.2, 60 s limit, retry transient errors.
- Shard key: high cardinality, non-monotonic, matches queries. Hashed vs ranged trade-off.

## Sources

- MongoDB manual, Data modelling: https://www.mongodb.com/docs/manual/data-modeling/
- MongoDB manual, Indexes: https://www.mongodb.com/docs/manual/indexes/
- MongoDB manual, The ESR guideline: https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/
- MongoDB manual, Explain results: https://www.mongodb.com/docs/manual/reference/explain-results/
- MongoDB manual, WiredTiger storage engine: https://www.mongodb.com/docs/manual/core/wiredtiger/
- MongoDB manual, Replica set elections: https://www.mongodb.com/docs/manual/core/replica-set-elections/
- MongoDB manual, Rollbacks during replica set failover: https://www.mongodb.com/docs/manual/core/replica-set-rollbacks/
- MongoDB manual, Write concern (default since 5.0): https://www.mongodb.com/docs/manual/reference/write-concern/
- MongoDB manual, Read concern: https://www.mongodb.com/docs/manual/reference/read-concern/
- MongoDB manual, Causal consistency: https://www.mongodb.com/docs/manual/core/read-isolation-consistency-recency/
- MongoDB manual, Transactions and production considerations: https://www.mongodb.com/docs/manual/core/transactions-production-consideration/
- MongoDB manual, Retryable writes: https://www.mongodb.com/docs/manual/core/retryable-writes/
- MongoDB manual, Sharding and shard keys: https://www.mongodb.com/docs/manual/core/sharding-shard-key/
- MongoDB manual, TTL indexes: https://www.mongodb.com/docs/manual/core/index-ttl/
- MongoDB manual, Change streams: https://www.mongodb.com/docs/manual/changeStreams/
- Spring Data MongoDB reference, transactions: https://docs.spring.io/spring-data/mongodb/reference/mongodb/client-session-transactions.html
