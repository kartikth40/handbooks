# Ordering Guarantees

**Priority: Must know.** "Does Kafka guarantee ordering?" The precise answer: **within a partition, yes; across partitions, no**, and several common practices silently break even per-partition order. You should know how to keep events for one entity ordered end to end, and how to make consumers tolerate the reordering you can't prevent.

## The guarantee

- Records in one partition are stored and delivered **in the order they were appended**, and a consumer in a group reads a partition sequentially.
- There is **no ordering across partitions** of a topic, and none across topics.
- Ordering is "per key" only because the default partitioner sends the same key to the same partition (see [Producers](producers.md)).

```mermaid
flowchart LR
    subgraph P0[Partition 0: key pay_1, pay_4]
      direction LR
      a1[pay_1 AUTHORIZED] --> a2[pay_4 AUTHORIZED] --> a3[pay_1 CAPTURED] --> a4[pay_1 REFUNDED]
    end
    subgraph P1[Partition 1: key pay_2]
      direction LR
      b1[pay_2 AUTHORIZED] --> b2[pay_2 FAILED]
    end
    Note[pay_1's events are ordered.<br/>No order between pay_1 and pay_2.]
```

## Choosing the ordering key

Order matters per **entity whose state transitions must be applied in order**. Choose that entity's id as the key:

| Domain | Key | Why |
|---|---|---|
| Payment lifecycle events | `paymentId` | AUTHORIZED → CAPTURED → REFUNDED must be applied in order |
| Account ledger postings | `accountId` | Balance projections depend on order per account |
| Order fulfilment | `orderId` | |
| Customer profile updates | `customerId` | Later updates must overwrite earlier ones |

Trade-offs of coarser keys (for example `merchantId` instead of `paymentId`): you get ordering across more events (all of a merchant's payments), but less parallelism and hot partitions for large merchants. Use the narrowest key that satisfies the business requirement.

**Global ordering** across all events requires a single partition, which means a single consumer at a time and limited throughput. It's rarely necessary. Question the requirement first.

## What breaks ordering

### On the producer side

| Cause | Mechanism | Fix |
|---|---|---|
| Retries with multiple in-flight requests **without idempotence** | Batch 1 fails, batch 2 succeeds, batch 1 is retried and lands after batch 2 | `enable.idempotence=true` (default since 3.0) preserves order with up to 5 in flight. Otherwise `max.in.flight.requests.per.connection=1` |
| Different keys for related events | They go to different partitions | Consistent key per entity |
| **Increasing the partition count** | `hash(key) % N` changes, so new events for a key land on a new partition while older ones are still being consumed from the old one | Size partitions up front. If you must add partitions, drain or accept a transition period with version checks in consumers |
| Multiple producers for the same key | Two services or instances publishing events for the same entity race | Single writer per entity (the service owning the aggregate), or order by an aggregate version |
| Outbox relay publishing in parallel | Rows for the same aggregate sent concurrently from different threads | Publish per aggregate in order (order by sequence, or partition relay work by aggregate id) |

### On the consumer side

| Cause | Mechanism | Fix |
|---|---|---|
| **Parallel processing within a consumer** (thread pool over a poll's records) | Records of the same partition and key processed concurrently | Parallelise **by key**: route records with the same key to the same worker (lane), or use a library like Confluent Parallel Consumer in key-ordering mode |
| **Non-blocking retry topics / DLQ** | A failed record moves to a retry topic while later records for the same key continue | Use blocking retries when order matters, or block later records for that key (track "keys in retry"), or design consumers to tolerate it |
| Rebalance plus zombie processing | Old and new owners process overlapping records | Idempotency and version checks |
| Multiple consumer groups writing the same target | Each group has its own pace | One owner per target data |

## Making consumers robust to reordering and duplicates

Even with correct keys, you'll see duplicates (at-least-once) and occasionally out-of-order events (retries, multiple producers, repartitioning). Robust consumers check **versions**:

```java
@Transactional
public void apply(PaymentStatusChanged e) {
    // aggregateVersion increments with every change on the producer side (e.g. JPA @Version or an event sequence)
    int updated = jdbc.update("""
        UPDATE payment_view
        SET status = ?, version = ?, updated_at = ?
        WHERE payment_id = ? AND version < ?
        """, e.status(), e.aggregateVersion(), e.occurredAt(), e.paymentId(), e.aggregateVersion());
    if (updated == 0) {
        // either older/duplicate event (ignore) or the row doesn't exist yet (insert if this is the first event)
        insertIfAbsent(e);
    }
}
```

Techniques:

- **Version or sequence numbers per aggregate**: apply only if newer than the stored version. Duplicates and stale events become no-ops.
- **State machine validation**: reject or park transitions that aren't valid from the current state (REFUNDED before CAPTURED) and retry later.
- **Event-carried full state** (the event contains the full current state, not just a delta): applying the latest version is enough, and older events can be dropped.
- **Commutative operations** where possible (sets, max, sums with dedupe), so order doesn't matter.

## Partitions vs parallelism

Throughput scales with partitions, ordering is per partition, and each partition is consumed by one thread per group (unless you parallelise by key inside the consumer). Choose partitions from expected throughput and consumer count, keeping per-key ordering. Then keep the count stable.

## Real-world backend examples

- **Payment lifecycle:** key `paymentId`. The payment service is the single writer (via outbox ordered by `sequence`). The ledger consumer applies only events with a higher `aggregateVersion` than stored.
- **Account postings:** key `accountId`, consumer processes per partition sequentially (`concurrency` equal to partitions), blocking retries for transient DB errors so order is preserved, DLT only for genuinely invalid events, with an alert because a dead-lettered posting breaks the account's sequence.
- **Notifications:** ordering mostly irrelevant, so non-blocking retry topics are fine.

## Common mistakes and misconceptions

- **"Kafka guarantees order per topic."**
- **Thread-pooling records without regard to keys.**
- **Using retry topics for order-sensitive events.**
- **Adding partitions to a keyed topic without planning.**
- **Assuming the outbox relay preserves order when it publishes in parallel.**
- **Not storing a version in events, leaving consumers unable to detect stale updates.**

## Interview questions

<details>
<summary>1. What ordering guarantees does Kafka provide?</summary>

Records within a partition are totally ordered and consumed in that order by the partition's single consumer in a group. There's no ordering across partitions or topics. Per-key ordering follows from the default partitioner mapping a key to a fixed partition, as long as the partition count doesn't change and the producer doesn't reorder on retries, which idempotence prevents.
</details>

<details>
<summary>2. How do you guarantee events for a payment are processed in order?</summary>

Use the payment id as the record key so all its events go to one partition. Have a single writer (the payment service, publishing through an ordered outbox) with an idempotent producer. Consume each partition sequentially, or parallelise only across keys. Use blocking retries rather than retry topics for these events. Include an aggregate version in events so consumers can discard duplicates and stale events.
</details>

<details>
<summary>3. Can retries reorder messages?</summary>

Yes, without idempotence: if multiple requests are in flight and an earlier one fails and is retried after a later one succeeded, the retried batch lands after it. The idempotent producer uses sequence numbers so the broker rejects out-of-order batches until the earlier one arrives, preserving order with up to 5 in-flight requests. On the consumer side, retry topics reorder by design.
</details>

<details>
<summary>4. What happens to ordering when you add partitions?</summary>

The key-to-partition mapping (`hash % numPartitions`) changes, so new records for some keys go to different partitions than their earlier records. Consumers may process a key's newer events (on the new partition) before older ones still in the old partition. Avoid by sizing partitions up front, or handle with version checks in consumers and a controlled migration.
</details>

<details>
<summary>5. How can a consumer process in parallel without breaking order?</summary>

Parallelise by key instead of by record: hash each record's key to a fixed worker queue, so records for the same key are processed sequentially while different keys run in parallel. Commit only offsets up to the highest contiguous record completed in each partition. Libraries such as Confluent's Parallel Consumer implement this.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The ledger sometimes shows a refund applied before the capture for the same payment.</summary>

Investigate where ordering breaks: are capture and refund events keyed by payment id? Are they produced by different services (no single writer)? Does the consumer process records in a thread pool or use retry topics, letting the refund overtake a retried capture? Fix the key and single-writer design, process per key sequentially, use blocking retries for this topic, and add aggregate versions with state-transition validation in the consumer.
</details>

<details>
<summary>Scenario B: A team wants to increase partitions from 12 to 48 on a keyed topic to scale consumers.</summary>

Explain that keys will remap. Options: create a new topic with 48 partitions and migrate producers and consumers (dual consumption until the old topic drains), or increase partitions during a quiet period after consumers are fully caught up, accepting a brief window where version checks absorb reordering. Alternatively scale throughput first with faster processing or key-based parallelism within consumers.
</details>

## What an SDE-2 should know

- The precise guarantee (per partition) and how per-key order is derived.
- Choosing keys for ordering vs parallelism.
- Everything that breaks ordering on producers and consumers.
- Versioning, state validation and full-state events for robust consumers.

## Quick revision summary

- Order only within a partition. Same key → same partition (until partition count changes).
- Producer: idempotence prevents retry reordering. Single writer per entity. Ordered outbox.
- Consumer: process a partition sequentially, or parallelise by key. Retry topics break order.
- Adding partitions remaps keys.
- Consumers should check aggregate versions and valid transitions.

## Sources

- Apache Kafka documentation, Introduction (ordering guarantees): https://kafka.apache.org/documentation/#intro_concepts_and_terms
- Apache Kafka documentation, Producer configs (`enable.idempotence`, `max.in.flight.requests.per.connection`): https://kafka.apache.org/documentation/#producerconfigs
- KIP-98, Exactly once delivery and transactional messaging (sequence numbers and ordering): https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging
- Apache Kafka documentation, Modifying topics (adding partitions and key semantics): https://kafka.apache.org/documentation/#basic_ops_modify_topic
- Confluent Parallel Consumer: https://github.com/confluentinc/parallel-consumer
- Spring for Apache Kafka reference, Non-blocking retries (ordering caveat): https://docs.spring.io/spring-kafka/reference/retrytopic.html
