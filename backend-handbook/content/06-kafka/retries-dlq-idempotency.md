# Retries, DLQs and Idempotent Consumers

**Priority: Must know.** Every production consumer eventually meets a record it can't process: a malformed payload, a missing reference, a database outage, a bug. You should be able to classify failures, choose between blocking and non-blocking retries, design a dead-letter topic (DLT) with a replay process, and make consumers idempotent so redelivery is harmless. Spring configuration details are in [Spring Data MongoDB and Spring Kafka](../03-spring-boot/spring-mongo-kafka.md), and the generic retry and backoff theory in [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).

## Classify failures first

| Category | Examples | Will retrying help? | Handling |
|---|---|---|---|
| **Transient** | DB timeout, deadlock, connection reset, downstream 503, rate limiting | Yes, after a delay | Retry with backoff |
| **Permanent (poison)** | Undeserializable payload, schema mismatch, validation failure, unknown enum, business rule violation that will never pass | No | Don't retry. Send to DLT immediately |
| **Ordering-dependent** | Event references an entity not yet created (refund before capture arrived) | Maybe, later | Delay and retry, or park until the dependency appears |
| **Bug** | NullPointerException in your handler | Not until a fix is deployed | DLT, alert, fix, replay |
| **Systemic outage** | Whole database down | Yes, but every record fails | Stop or pause consumption rather than burning through retries and filling the DLT |

The last case is important: if the downstream is down, retrying each record and then dead-lettering it moves the whole topic into the DLT. **Pause the consumer** (circuit breaker opens → pause listener container → resume later) instead.

## Blocking retries

Retry the failed record in place before moving on.

```mermaid
sequenceDiagram
    participant K as Partition P3
    participant C as Consumer
    participant DB as Database
    K->>C: offset 812
    C->>DB: write (timeout)
    Note over C: retry after 0.5 s, 1 s, 2 s (seek back to 812 each time)
    C->>DB: write (ok)
    C->>K: commit 813, continue with 813...
    Note over K,C: Records after 812 in P3 wait during retries
```

- **Preserves ordering** within the partition.
- **Blocks the partition**: all later records in it wait. Long backoffs increase lag and can exceed `max.poll.interval.ms`, causing a rebalance (see [Consumers and Rebalancing](consumers-rebalancing.md)). Spring's `DefaultErrorHandler` handles this by seeking and re-polling, and can use a `ContainerPausingBackOffHandler` to pause the container during long delays.
- Keep total blocking retry time short (seconds), and bound the attempts.

## Non-blocking retries (retry topics)

Publish the failed record to a retry topic, commit the original offset, and continue. A separate consumer processes the retry topic after a delay.

```mermaid
flowchart LR
    M[payment-events] -->|fail| R1[payment-events-retry-0<br/>delay 10 s]
    R1 -->|fail| R2[payment-events-retry-1<br/>delay 1 min]
    R2 -->|fail| R3[payment-events-retry-2<br/>delay 10 min]
    R3 -->|fail| DLT[payment-events-dlt]
    M -->|ok| Done[processed]
    R1 -->|ok| Done
    R2 -->|ok| Done
    R3 -->|ok| Done
```

- The main topic keeps flowing. Good for slow-recovering dependencies (partner APIs, email providers).
- **Breaks ordering**: later events for the same key are processed before the retried one.
- Delays are implemented by consumers that wait until a record's due time (Spring's `@RetryableTopic` pauses partitions until the timestamp passes). Kafka has no native delayed delivery.
- More topics to provision, monitor and secure.

| | Blocking | Non-blocking |
|---|---|---|
| Ordering | Preserved | Broken for retried records |
| Head-of-line blocking | Yes | No |
| Long delays | Risky (poll interval) | Fine |
| Complexity | Low | Higher (topics, consumers, headers) |
| Use when | Order matters, failures are short-lived | Order doesn't matter, failures can last minutes or hours |

A common hybrid: a few quick blocking retries for blips (deadlocks, connection resets), then non-blocking or DLT for the rest.

## Dead-letter topics

A DLT holds records that exhausted retries or failed permanently, so the main flow continues and nothing is silently lost.

### What to include

- The **original key, value and headers** unchanged (for faithful replay).
- **Diagnostic headers:** original topic, partition and offset, timestamp, exception class, message and stack trace (Spring's `DeadLetterPublishingRecoverer` adds `kafka_dlt-original-topic`, `kafka_dlt-original-offset`, `kafka_dlt-exception-fqcn`, `kafka_dlt-exception-message` and similar).
- The consumer group and service version that failed.

**Partition the DLT like the source** (same number of partitions, same key) so ordering information isn't lost, or rely on the original-partition header.

### Operating a DLT

A DLT nobody reads is a silent data-loss bucket. You need:

1. **Alerting** on any DLT write (count per topic), with a dashboard.
2. **Triage tooling**: inspect records, group by exception type.
3. **Replay**: after fixing the bug or data, republish records from the DLT to the original topic (or a dedicated replay topic) in a controlled way, relying on consumer idempotency.
4. **Retention** long enough for triage (weeks), and a policy for discarding records that are confirmed invalid.
5. For order-sensitive streams, a dead-lettered event means later events for that key may be wrong. Consider **parking the key** (stop processing further events for it) until the failed one is resolved, and alert.

## Poison pills and deserialization failures

A record that can't be deserialized fails **inside the consumer client before your listener runs**, so naive consumers loop forever on it, blocking the partition. In Spring, wrap deserializers with `ErrorHandlingDeserializer` so the failure reaches the error handler and the record goes to the DLT (it's classified as non-retryable by default). With a schema registry and compatibility rules, most poison pills are prevented at produce time.

## Idempotent consumers

At-least-once delivery means **every consumer must tolerate duplicates** (see [Offsets and Delivery Semantics](offsets-delivery.md)). Approaches, roughly from simplest to most general:

| Approach | How | When it works |
|---|---|---|
| **Natural idempotency** | Operation is inherently repeatable: `SET status = 'CAPTURED'`, upsert by key, `PUT` with the full state, delete by id | State assignments, projections with full state |
| **Conditional update / version check** | `UPDATE ... WHERE id = ? AND version < ?` or `WHERE status = 'AUTHORIZED'` | State machines and projections with versions |
| **Unique constraint on a business key** | Ledger entry with unique `(source_event_id)`. A duplicate insert fails and is treated as success | Inserts of facts (ledger entries, notifications sent) |
| **Processed-events table (inbox)** | Insert `(consumer, event_id)` in the same transaction as the side effect, skipping on conflict | General purpose for DB side effects |
| **Idempotency key to downstream APIs** | Pass the event id as an idempotency key to the PSP or partner | External side effects |
| **Dedupe cache** (Redis `SET NX` with TTL) | Best-effort dedupe | Low-stakes side effects (notifications) where rare duplicates are tolerable |

### The inbox pattern in Spring

```java
@Component
class LedgerListener {
    private final JdbcTemplate jdbc;
    private final LedgerService ledger;

    @KafkaListener(topics = "payment-events", groupId = "ledger-service")
    @Transactional                                            // DB transaction around dedupe + side effect
    public void on(PaymentCaptured e) {
        int fresh = jdbc.update("""
            INSERT INTO inbox(consumer, event_id, received_at)
            VALUES ('ledger-service', ?, now())
            ON CONFLICT (consumer, event_id) DO NOTHING
            """, e.eventId());
        if (fresh == 0) {
            return;                                           // duplicate: already applied, ack normally
        }
        ledger.postCapture(e);                                // same transaction
    }
    // The container commits the Kafka offset after the method (and its DB transaction) completes.
    // Crash in between → redelivery → inbox row makes it a no-op.
}
```

Notes:

- The dedupe record and the side effect **must commit atomically** (same database transaction). Deduping in Redis and writing to PostgreSQL isn't atomic.
- Prune the inbox table periodically (older than the maximum plausible redelivery window, for example 30 days).
- Event ids must be **stable across redeliveries and republishing**: generated once by the producer (in the outbox row), never regenerated by a relay.
- For external API side effects, pass the event id as the downstream idempotency key and record the outcome.

## Putting it together: a resilient consumer design

```mermaid
flowchart TD
    A[Record received] --> B{Deserializable and valid?}
    B -- no --> DLT[DLT + alert]
    B -- yes --> C{Already processed?<br/>inbox / version check}
    C -- yes --> ACK[Skip, commit offset]
    C -- no --> D[Process in DB transaction<br/>with inbox insert]
    D -- success --> ACK
    D -- transient error --> E{Attempts left?}
    E -- yes --> F[Blocking retry with backoff<br/>or retry topic]
    F --> C
    E -- no --> DLT
    D -- downstream outage<br/>circuit open --> P[Pause container, resume later]
```

## Real-world backend examples

- **Ledger consumer:** blocking retries (3 attempts, 200 ms → 1 s) for deadlocks and timeouts, non-retryable classification for validation and deserialization errors, DLT with alerting, inbox table for dedupe, and container pause when the DB circuit breaker opens.
- **Merchant webhook dispatcher:** non-blocking retry topics with delays of 1 min, 10 min, 1 h, 6 h, then DLT, because merchants' endpoints go down for long periods and ordering between webhooks isn't guaranteed to merchants anyway. Each webhook carries an event id for receiver-side dedupe.
- **DLT replay tool:** a small admin service that lists DLT records by exception type and republishes selected ones to the original topic after a fix.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Infinite retries on a poison message | Partition stuck, lag grows | Bounded retries, non-retryable classification, DLT |
| Database outage with per-record DLT | Entire topic dumped into DLT | Pause consumption when the circuit is open |
| Retry topic used for ordered events | Out-of-order state | Blocking retries or key parking |
| DLT never monitored | Silent data loss | Alerts, dashboards, ownership |
| Dedupe in Redis, side effect in DB | Non-atomic, duplicates or missed processing on crashes | Inbox in the same DB transaction |
| Regenerated event ids on republish | Dedupe fails | Stable ids from the outbox row |
| Long blocking backoff | Poll interval exceeded, rebalance | Short blocking retries, pausing back-off handler |

## Common mistakes and misconceptions

- **Retrying everything the same way.**
- **"Kafka has built-in delayed retries."** It doesn't. Retry topics are an application-level pattern.
- **Treating the DLT as "done".**
- **Idempotency checks outside the transaction.**
- **Assuming exactly-once delivery** and skipping idempotency.
- **Catching exceptions in the listener and returning normally**, which commits the offset and silently drops the failure.

## Interview questions

<details>
<summary>1. How do you handle a message that fails processing?</summary>

Classify the failure. Permanent failures (bad payload, validation) go straight to a dead-letter topic with diagnostic headers and an alert. Transient failures are retried with bounded exponential backoff, blocking in place if ordering matters, or via delayed retry topics if not, then dead-lettered when exhausted. If a dependency is down, pause consumption instead of retrying every record. Processing is idempotent, so redeliveries and replays are safe.
</details>

<details>
<summary>2. Blocking vs non-blocking retries?</summary>

Blocking retries reprocess the record in place, preserving ordering but blocking the partition and risking poll-interval timeouts with long delays. Non-blocking retries move the record to retry topics with delays and continue the main flow, which avoids head-of-line blocking but breaks ordering and adds topics to manage. Often a few short blocking retries come first, then non-blocking or DLT.
</details>

<details>
<summary>3. What should a dead-letter topic contain, and how do you operate it?</summary>

The original key, value and headers, plus metadata: original topic, partition, offset, timestamp, exception type and message, failing consumer and version. Operationally it needs alerts on every write, tooling to inspect and group failures, a replay mechanism back to the source topic after fixes, suitable retention, and clear ownership.
</details>

<details>
<summary>4. How do you make a consumer idempotent?</summary>

Make the operation naturally idempotent where possible (state assignments, upserts, conditional updates with versions). Otherwise record each processed event id in an inbox table with a unique constraint, in the same database transaction as the side effect, and skip events already recorded. For external calls, pass the event id as an idempotency key. Event ids must be generated once by the producer and stay stable across redeliveries.
</details>

<details>
<summary>5. How do you deal with poison pills?</summary>

Prevent them with schemas and compatibility checks at produce time. Handle them with an error-handling deserializer so deserialization failures reach the error handler rather than looping in the client, classify them as non-retryable, send them to the DLT with diagnostics, and alert.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: During a 20-minute database outage, 400,000 events were sent to the DLT.</summary>

The consumer retried each record a few times and dead-lettered it, rather than recognising a systemic outage. Replay the DLT after confirming idempotency. Then change the design: a circuit breaker on the database call that pauses the listener container when open and resumes when the dependency recovers, blocking retries only for short blips, and DLT only for permanent or record-specific failures.
</details>

<details>
<summary>Scenario B: A consumer occasionally double-credits merchants after rebalances, even though it checks Redis for processed event ids.</summary>

The Redis check and the database write aren't atomic: the consumer writes to the DB, crashes or loses its partition before setting the Redis key (or Redis loses it on failover), and the redelivered event passes the check. Move deduplication into the database with an inbox table (or a unique constraint on the ledger's source event id) in the same transaction as the credit.
</details>

## What an SDE-2 should know

- Failure classification and the response to each class, especially systemic outages.
- Blocking vs non-blocking retries and their ordering and lag implications.
- DLT contents, operations and replay.
- Poison pill handling.
- Idempotent consumer techniques and the atomicity requirement.

## Quick revision summary

- Classify: transient → retry with backoff. Permanent → DLT now. Outage → pause.
- Blocking retries keep order but block the partition. Retry topics don't block but break order.
- DLT = original record + diagnostics, alerting, replay, ownership.
- `ErrorHandlingDeserializer` for poison pills.
- Idempotency: natural, conditional/versioned, unique constraint, inbox table in the same transaction, idempotency keys downstream.
- Stable event ids from the producer's outbox.

## Sources

- Spring for Apache Kafka reference, Container error handlers and DeadLetterPublishingRecoverer: https://docs.spring.io/spring-kafka/reference/kafka/annotation-error-handling.html
- Spring for Apache Kafka reference, Non-blocking retries: https://docs.spring.io/spring-kafka/reference/retrytopic.html
- Spring for Apache Kafka reference, ErrorHandlingDeserializer: https://docs.spring.io/spring-kafka/reference/kafka/serdes.html#error-handling-deserializer
- Uber Engineering, "Building Reliable Reprocessing and Dead Letter Queues with Apache Kafka": https://www.uber.com/blog/reliable-reprocessing/
- microservices.io, Idempotent consumer pattern: https://microservices.io/patterns/communication-style/idempotent-consumer.html
- Apache Kafka documentation, Message delivery semantics: https://kafka.apache.org/documentation/#semantics
