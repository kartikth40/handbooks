# Offsets and Delivery Semantics

**Priority: Must know.** At-most-once, at-least-once and exactly-once are decided by **when you commit offsets relative to processing**. You should be able to explain committed offsets precisely, compare auto commit, synchronous, asynchronous and per-record commits, walk through what each strategy does on a crash, and say honestly what "exactly-once" means in Kafka. Group mechanics and rebalances are in [Consumers, Groups and Rebalancing](consumers-rebalancing.md).

## What an offset is

- Every record in a partition has an **offset**: a monotonically increasing 64-bit position.
- A consumer group's **committed offset** for a partition is **the offset of the next record to consume**, not the last one processed. After processing offset 41, you commit 42.
- Committed offsets are stored in the internal, compacted topic **`__consumer_offsets`** (keyed by group, topic and partition), managed by the group coordinator. (Before Kafka 0.9 they were stored in ZooKeeper.)
- A consumer also has an in-memory **position**: the next offset `poll()` will return. Position runs ahead of the committed offset while records are being processed.

```mermaid
flowchart LR
    subgraph Partition P0
      direction LR
      o38[38] --- o39[39] --- o40[40] --- o41[41] --- o42[42] --- o43[43] --- o44[44] --- o45[45]
    end
    CO[Committed offset = 40<br/>restart resumes here] -.-> o40
    POS[Position = 44<br/>next poll returns 44+] -.-> o44
    HW[High watermark = 46<br/>last readable = 45] -.-> o45
```

If this consumer crashes, the next owner starts at 40 and **reprocesses 40–43**.

### Where a consumer starts

1. If the group has a committed offset for the partition, from there.
2. Otherwise (new group, or the committed offset was deleted because the group was inactive longer than `offsets.retention.minutes`, **default 7 days**, or it's out of range because retention deleted those records), according to **`auto.offset.reset`**: `latest` (default: only new records), `earliest` (from the beginning of retained data), or `none` (throw).

For business consumers, `earliest` is usually safer: a new group or lost offsets reprocess (idempotently) rather than silently skip data. `latest` silently skips everything produced before the group started.

### Resetting and seeking

- Programmatically: `seek(tp, offset)`, `seekToBeginning`, `seekToEnd`, `offsetsForTimes` (seek by timestamp).
- Operationally: `kafka-consumer-groups.sh --reset-offsets --to-datetime 2025-03-01T00:00:00.000 --group ledger-service --topic payment-events --execute` (the group must be inactive). This is how you **replay** after fixing a consumer bug.

## Commit strategies

### 1. Auto commit (`enable.auto.commit=true`)

The consumer commits the **positions returned by the last `poll()`** every `auto.commit.interval.ms` (5 s), inside a later `poll()` call (and on `close()`).

- Because commits happen in `poll()`, a simple synchronous loop that finishes processing before polling again gets **at-least-once** behaviour: offsets for a batch are committed only by a later poll, after the batch was processed.
- But if you hand records to **other threads** and poll again before they finish, auto commit commits offsets for unprocessed records, which gives **at-most-once** for those records if the process crashes.
- A crash up to 5 seconds after the last commit causes redelivery of everything since.

Simple, but control is coarse. Spring Kafka disables it by default and commits itself.

### 2. Manual synchronous commit (`commitSync`)

```java
while (running) {
    ConsumerRecords<String, PaymentEvent> records = consumer.poll(Duration.ofMillis(500));
    for (ConsumerRecord<String, PaymentEvent> r : records) {
        process(r);
    }
    consumer.commitSync();       // blocks until committed or a non-retriable error
}
```

At-least-once, with a redelivery window of one batch. `commitSync` retries internally and blocks, adding latency per batch.

### 3. Asynchronous commit (`commitAsync`)

Non-blocking and faster, but it **doesn't retry** (a retried old commit could overwrite a newer one). The common pattern: `commitAsync` in the loop, `commitSync` on shutdown and in `onPartitionsRevoked`.

### 4. Per-record or explicit offsets

```java
Map<TopicPartition, OffsetAndMetadata> offsets = new HashMap<>();
for (ConsumerRecord<String, PaymentEvent> r : records) {
    process(r);
    offsets.put(new TopicPartition(r.topic(), r.partition()), new OffsetAndMetadata(r.offset() + 1));  // +1!
    if (++count % 100 == 0) consumer.commitAsync(offsets, null);
}
```

Smaller redelivery windows at the cost of more commit traffic. Always commit **offset + 1**.

### 5. Storing offsets in your own database

Store the processed offset in the same database transaction as the processing result, and on assignment `seek()` to the stored offset. This makes processing and the offset atomic, giving effectively-once results in the database. See below.

## Delivery semantics

```mermaid
flowchart TB
    subgraph AMO[At-most-once]
      A1[poll] --> A2[commit] --> A3[process]
    end
    subgraph ALO[At-least-once]
      B1[poll] --> B2[process] --> B3[commit]
    end
    subgraph EOS[Exactly-once effect]
      C1[poll] --> C2[process + record offset/event id<br/>atomically in the same transaction]
    end
```

### At-most-once

Commit before processing. A crash after commit but before processing **loses** those records. Use only for data where loss is acceptable (metrics, some logs).

### At-least-once (the practical default)

Process, then commit. A crash after processing but before the commit **redelivers**. Combined with idempotent processing, this is how most production systems achieve correct results.

Sources of redelivery under at-least-once:

| Cause | Window |
|---|---|
| Consumer crash | Records since the last commit |
| Rebalance after a slow batch (poll interval exceeded) | The batch being processed |
| Commit failure (`CommitFailedException`, broker unavailable) | Uncommitted records |
| Error handler seek-and-retry (Spring `DefaultErrorHandler`) | The failed record and the rest of the batch |
| Producer-side duplicates (application resends after restart, outbox relay crash after send) | Duplicate records in the topic itself |

### Exactly-once

"Exactly-once" in Kafka means specific things:

1. **Idempotent producer:** no duplicates *written* due to producer retries in one session (see [Producers](producers.md)).
2. **Transactions for read-process-write within Kafka:** consume from topic A, produce results to topic B, and commit the consumer offsets **in the same Kafka transaction** (`sendOffsetsToTransaction`). Downstream consumers with `isolation.level=read_committed` see the output exactly once, and the input offsets advance atomically with it. Kafka Streams uses this (`processing.guarantee=exactly_once_v2`). Details in [Transactions and Exactly-Once Semantics](transactions-eos.md).
3. **Exactly-once effect in an external system** (database, API): Kafka transactions **can't cover** external side effects. You get it with at-least-once delivery plus **idempotent processing**: deduplicate by event id, or store the consumed offset atomically with the result.

The honest summary for interviews: **delivery is at-least-once; processing is made effectively-once through idempotency or atomic offset storage.**

### Effectively-once into a database: two approaches

**A. Deduplication by event id (inbox / processed-events table):**

```java
@Transactional
public void handle(PaymentCaptured e) {
    int inserted = jdbc.update(
        "INSERT INTO processed_events(consumer, event_id) VALUES ('ledger', ?) ON CONFLICT DO NOTHING",
        e.eventId());
    if (inserted == 0) return;                    // duplicate delivery: already applied
    ledger.post(e);                               // same transaction as the dedupe record
}
// The Kafka offset is committed after this transaction commits. A crash before the commit
// redelivers the event, and the dedupe row makes the second attempt a no-op.
```

**B. Store offsets in the database, seek on assignment:**

```java
@Transactional
public void handleBatch(List<ConsumerRecord<String, PaymentCaptured>> records) {
    for (var r : records) ledger.post(r.value());
    var last = records.get(records.size() - 1);                         // records from one partition
    offsetStore.save(last.topic(), last.partition(), last.offset() + 1); // same DB transaction
}
// In onPartitionsAssigned: consumer.seek(tp, offsetStore.load(tp))
// Kafka's committed offset becomes irrelevant (or only a monitoring aid).
```

Approach A also handles **duplicates in the topic itself** (republished events), which B doesn't. Approach B gives exactly-once relative to the topic offsets, with no extra dedupe table, but only for a single consumer group writing to a single database.

## Walkthroughs: what happens on failure

### Crash with auto commit and asynchronous processing (at-most-once trap)

1. Poll returns offsets 100–599. The application hands them to a thread pool and polls again immediately.
2. Five seconds later, auto commit commits position 600, even though workers have processed only up to 350.
3. The pod crashes. The new owner starts at 600. **Records 350–599 are lost.**

Fix: commit only offsets whose records (and all earlier ones in the partition) are fully processed. Track per partition the highest contiguous completed offset, and disable auto commit.

### Crash with process-then-commitSync (at-least-once)

1. Poll returns 100–599. Processed 100–420 (DB writes committed). Crash before `commitSync`.
2. New owner starts at 100 (last commit) and re-processes 100–420. **Duplicates**, but no loss.
3. Idempotent processing turns them into no-ops.

### Commit succeeds, processing transaction fails

If you commit offsets *before* the DB transaction commits (for example commit inside the transaction, or async commit racing with a rollback), a DB failure after the offset commit **loses** the record. Always commit offsets **after** the processing transaction commits.

## Offset retention and inactive groups

Committed offsets for an **empty** group (no active members) expire after `offsets.retention.minutes` (default 10,080 minutes, 7 days, since Kafka 2.0). A consumer group down for longer loses its offsets and restarts according to `auto.offset.reset`, possibly skipping or replaying data. For rarely running consumers (monthly batch), keep offsets elsewhere or raise retention.

## Monitoring

- **Consumer lag** per partition (log end offset − committed offset) and lag in time.
- Commit rate and commit failures.
- Rebalance rate (see [Consumers and Rebalancing](consumers-rebalancing.md)).
- Duplicate detection counters in idempotent handlers (how often dedupe triggers is a useful health signal).

## Real-world backend examples

- **Ledger consumer:** Spring Kafka with `AckMode.RECORD` or `BATCH`, a `processed_events` table with a unique `(consumer, event_id)` key in the same transaction as the ledger entries, and `auto.offset.reset=earliest`.
- **Analytics consumer:** writes to a data warehouse in micro-batches, storing the Kafka offsets in the warehouse load metadata, seeking on restart (approach B).
- **Replay after a bug:** stop the consumer group, reset offsets to a timestamp, restart. Idempotent handlers make re-processing safe for already-correct records.
- **Notifications:** at-least-once with dedupe in Redis (short TTL) to avoid sending the same email twice, accepting rare duplicates if Redis loses a key.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Crash before commit | Duplicates | Idempotent processing |
| Commit before processing completes | Data loss | Commit after processing (and after DB commit) |
| Auto commit with async workers | Data loss | Manual commits of contiguous completed offsets |
| Committing `offset` instead of `offset + 1` | Last record reprocessed after every restart | Always +1 |
| Group inactive > 7 days | Offsets expire. `auto.offset.reset` applies | Raise retention or store offsets externally |
| Consumer down longer than topic retention | Records deleted before consumption | Size retention for worst-case outages, alert on lag |
| `auto.offset.reset=latest` for a new group | Skips existing data | Use `earliest` for business consumers |
| Poison record | Infinite redelivery, partition blocked | Bounded retries + DLT (see next chapter) |

## Common mistakes and misconceptions

- **"Committed offset = last processed record."** It's the next to read.
- **"Kafka gives exactly-once to my database."** Not without idempotency or atomic offset storage.
- **"Auto commit is always at-most-once"** or **"always at-least-once"**. It depends on whether processing completes before the next poll.
- **Committing inside the DB transaction before it commits.**
- **Using `commitAsync` everywhere, including on shutdown.**
- **Ignoring offset expiry for inactive groups.**

## Interview questions

<details>
<summary>1. Explain at-most-once, at-least-once and exactly-once in Kafka.</summary>

At-most-once: commit offsets before processing. A crash after the commit loses records. At-least-once: process, then commit. A crash before the commit redelivers records, so you may see duplicates. Exactly-once: within Kafka, transactions make produced output and consumed offsets commit atomically, so read-process-write pipelines with `read_committed` consumers produce each result once. For external systems, exactly-once results come from at-least-once delivery plus idempotent processing or storing offsets atomically with the results.
</details>

<details>
<summary>2. What exactly is a committed offset, and where is it stored?</summary>

It's the offset of the next record the group should read for a partition, so after processing offset N you commit N+1. It's stored in the compacted internal topic `__consumer_offsets`, keyed by group, topic and partition, and managed by the group coordinator. On restart or reassignment, consumers resume from it.
</details>

<details>
<summary>3. What happens when a consumer crashes after processing but before committing?</summary>

After the session timeout, the coordinator rebalances and assigns its partitions to another member, which resumes from the last committed offset and processes those records again. You get duplicates but no loss. Idempotent processing (dedupe by event id, conditional updates, upserts) makes the duplicates harmless.
</details>

<details>
<summary>4. commitSync vs commitAsync?</summary>

`commitSync` blocks until the commit succeeds or fails non-retriably, retrying internally. It's safe but adds latency. `commitAsync` returns immediately and reports through a callback, but doesn't retry, because a delayed retry could overwrite a newer commit. Use async in the main loop and sync on shutdown and in `onPartitionsRevoked`.
</details>

<details>
<summary>5. How do you achieve exactly-once processing into a relational database?</summary>

Either store a processed-event record (unique event id) in the same transaction as the business changes and skip events already recorded, or store the consumed offset in the same transaction and seek to it on partition assignment. Then commit Kafka offsets only after the DB transaction commits. Delivery stays at-least-once, but the database reflects each event exactly once.
</details>

<details>
<summary>6. What does auto.offset.reset do and which value should you use?</summary>

It decides where a consumer starts when there's no valid committed offset (new group, expired offsets, or offsets pointing to deleted data): `latest` skips to new records, `earliest` starts from the oldest retained record, `none` throws. For business-critical consumers, `earliest` with idempotent processing is safer, because `latest` silently skips data.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A notification service occasionally never sends some emails after pod restarts. It polls, submits records to a thread pool, and uses auto commit.</summary>

Auto commit commits the positions of polled records while workers are still processing them, so a crash loses records that were committed but not processed. Disable auto commit and commit only offsets up to the highest contiguous completed record per partition (or process synchronously before the next poll), and make sending idempotent so the resulting redeliveries don't double-send.
</details>

<details>
<summary>Scenario B: A consumer bug corrupted three days of merchant balance projections. How do you recover?</summary>

Fix and deploy the consumer. Rebuild the projection: either reset the consumer group's offsets to before the bug (by timestamp) and reprocess (requires idempotent or replace-style writes and retention covering the period), or build a new projection with a new consumer group from the earliest offset and switch reads once caught up. Verify against the ledger source of truth.
</details>

## What an SDE-2 should know

- The precise meaning of committed offset vs position vs high watermark, and `__consumer_offsets`.
- `auto.offset.reset`, offset retention for inactive groups, and replay via reset.
- Commit strategies and their failure behaviour, including the auto-commit async trap.
- The three delivery semantics, and what exactly-once really covers.
- Two concrete ways to get effectively-once effects in a database.

## Quick revision summary

- Committed offset = next record to read (commit offset + 1). Stored in `__consumer_offsets`.
- `auto.offset.reset` default `latest`. Prefer `earliest` for business data. Group offsets expire after 7 days inactive.
- Commit before processing → at-most-once. After → at-least-once (duplicates on crash or rebalance).
- Auto commit + async workers → can lose data.
- Exactly-once: Kafka transactions for Kafka→Kafka. For DBs: dedupe by event id or store offsets in the same transaction.
- Always commit offsets after the DB transaction commits.

## Sources

- Apache Kafka documentation, Message delivery semantics: https://kafka.apache.org/documentation/#semantics
- Apache Kafka documentation, Consumer position and offset tracking: https://kafka.apache.org/documentation/#design_consumerposition
- `KafkaConsumer` Javadoc, Offsets and consumer position, manual offset control, storing offsets outside Kafka: https://kafka.apache.org/39/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html
- Apache Kafka documentation, Consumer configs (`auto.offset.reset`, `enable.auto.commit`): https://kafka.apache.org/documentation/#consumerconfigs
- Apache Kafka documentation, Broker configs (`offsets.retention.minutes`): https://kafka.apache.org/documentation/#brokerconfigs_offsets.retention.minutes
- KIP-211, Revise expiration semantics of consumer group offsets: https://cwiki.apache.org/confluence/display/KAFKA/KIP-211%3A+Revise+Expiration+Semantics+of+Consumer+Group+Offsets
- Apache Kafka documentation, Managing consumer groups (reset offsets): https://kafka.apache.org/documentation/#basic_ops_consumer_group
- Spring for Apache Kafka reference, Committing offsets: https://docs.spring.io/spring-kafka/reference/kafka/receiving-messages/message-listener-container.html#committing-offsets
