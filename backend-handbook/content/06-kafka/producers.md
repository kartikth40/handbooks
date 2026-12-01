# Producers

**Priority: Must know.** You should know what happens between `send()` and the broker's acknowledgement: serialization, partitioning, batching in the record accumulator, the sender thread, retries, idempotence, and the timeouts that decide when a send finally fails. These decide throughput, ordering and durability. Durability on the broker side (ISR, `min.insync.replicas`) is in [Kafka Architecture](architecture.md), Spring's `KafkaTemplate` in [Spring Data MongoDB and Spring Kafka](../03-spring-boot/spring-mongo-kafka.md).

## The send path

```mermaid
flowchart LR
    A["send(record)"] --> I[Interceptors]
    I --> S[Key and value serializers]
    S --> P[Partitioner<br/>choose partition]
    P --> RA[RecordAccumulator<br/>per-partition batches]
    RA -->|batch full or linger.ms elapsed| ST[Sender thread]
    ST -->|ProduceRequest per broker| BR[(Partition leaders)]
    BR -->|ack per acks setting| ST
    ST --> CB[Complete Future / invoke callback]
```

1. **`send()` is asynchronous.** It returns a `Future<RecordMetadata>` immediately (Spring's `KafkaTemplate` returns a `CompletableFuture`). The record is only queued in memory.
2. **Metadata:** the producer needs the topic's partition layout. On first use it fetches metadata (blocking up to `max.block.ms`, default 60 s).
3. **Serialization** of key and value to bytes.
4. **Partitioning** (see below).
5. **Accumulation:** the record goes into the current **batch** for its partition in the `RecordAccumulator`. Batches are bounded by `batch.size` (default 16 KiB). Total buffered memory is bounded by `buffer.memory` (default 32 MiB). If the buffer is full, `send()` **blocks** for up to `max.block.ms`, then throws.
6. **The sender thread** (one background I/O thread per producer) drains ready batches, groups them by destination broker and sends `ProduceRequest`s. A batch is ready when it's full or **`linger.ms`** has elapsed since its first record.
7. The broker writes the batch and responds according to **`acks`**.
8. On success the future completes with the partition and offset. On retriable errors the batch is retried. On non-retriable errors or timeout, the future completes exceptionally.

## Partitioning

| Situation | Default behaviour |
|---|---|
| Record specifies a partition | Used as-is |
| **Record has a key** | `murmur2(keyBytes) % numPartitions`. The same key always goes to the same partition, **as long as the partition count doesn't change** |
| Record has no key | **Sticky partitioning**: fill a batch for one partition, then switch. Since Kafka 3.3 (KIP-794) the built-in logic also avoids overloading slow brokers (uniform sticky). Before Kafka 2.4 it was round-robin per record |
| Custom `Partitioner` | Your logic (for example, routing a very large tenant to dedicated partitions) |

Implications:

- **Key choice decides ordering and load distribution.** Key by `paymentId` (or `accountId`) to order events per entity. See [Ordering Guarantees](ordering.md).
- **Hot keys** (one merchant producing 30% of traffic) overload one partition. Options: a composite key (`merchantId + shard`) at the cost of per-merchant ordering, or a dedicated topic.
- **Increasing partitions remaps keys**: `hash % 24` ≠ `hash % 32`, so new events for an existing key may go to a different partition than older ones, temporarily breaking per-key ordering.
- Null keys give the best distribution but no ordering guarantees.

## Acknowledgements and durability

| `acks` | Meaning | Use |
|---|---|---|
| `0` | Don't wait for the broker | Metrics or logs where loss is acceptable |
| `1` | Leader appended | Legacy default (before 3.0). Loses data if the leader fails before replication |
| **`all`** | All ISR replicas have it (with `min.insync.replicas` enforced) | **Default since Kafka 3.0**. Use for business events |

## Retries, timeouts and their interaction

| Config | Default | Role |
|---|---|---|
| `retries` | `Integer.MAX_VALUE` (since 2.1) | Retries are bounded by time, not count |
| `retry.backoff.ms` | 100 ms (exponential up to `retry.backoff.max.ms`, 1 s, since 3.7) | Wait between retries |
| `request.timeout.ms` | 30 s | Max wait for one broker response |
| **`delivery.timeout.ms`** | **120 s** | **Upper bound on the total time from `send()` until success or failure**, including batching, waiting for metadata-independent sending, all retries and in-flight time. Must be ≥ `linger.ms` + `request.timeout.ms` |
| `max.block.ms` | 60 s | Max time `send()` (and metadata fetch, `partitionsFor`, transactions API) can block when the buffer is full or metadata is unavailable |
| `max.in.flight.requests.per.connection` | 5 | Unacknowledged requests per broker connection |

The upshot: **a send can fail up to two minutes after you called it** (by default). Your code must handle the future's failure. Fire-and-forget `send()` without a callback silently drops events when Kafka is unavailable longer than `delivery.timeout.ms`, or when the application exits with records still in the buffer (call `flush()`/`close()` on shutdown).

### Retriable vs non-retriable errors

- Retriable: `NotLeaderOrFollowerException`, `NetworkException`, `NotEnoughReplicasException`, request timeouts. The producer retries automatically.
- Non-retriable: `RecordTooLargeException` (exceeds `max.request.size`, default 1 MiB, or the broker's `message.max.bytes`), serialization errors, authorization errors, `InvalidTopicException`. Fail immediately.

## Idempotent producer

### The problem

A producer sends a batch, the broker writes it, but the acknowledgement is lost (network blip or timeout). The producer retries, and the broker writes the batch **again**: a duplicate. With multiple in-flight requests, a failed earlier batch retried after a later one also causes **reordering**.

### The solution (`enable.idempotence=true`, default since Kafka 3.0)

- Each producer gets a **producer id (PID)** and an **epoch** from the broker.
- Every batch carries a **sequence number** per (PID, partition), incrementing.
- The partition leader remembers the last sequence numbers for each producer (for the last 5 batches). It **rejects duplicates** (already-seen sequence numbers, the producer treats them as success) and **out-of-order sequences** (a gap means an earlier batch is missing, so the later one is retried until order is restored).

Requirements: `acks=all`, `retries > 0`, `max.in.flight.requests.per.connection ≤ 5`. With these, you get **exactly-once delivery into a partition per producer session, with ordering preserved, even with 5 in-flight requests.**

Scope limits:

- Deduplication is **per producer instance (PID) and per partition**. If your application **restarts** and resends the same business event, it gets a new PID, and Kafka sees a new record. Idempotence doesn't dedupe at the business level.
- It doesn't help if your code calls `send()` twice for the same event (for example an outbox relay crashing after send but before marking the row). That needs consumer-side idempotency or transactions.
- With a `transactional.id`, the PID and epoch persist across restarts and enable fencing of zombie instances. See [Transactions and Exactly-Once Semantics](transactions-eos.md).

## Throughput tuning: batching and compression

| Config | Default | Effect |
|---|---|---|
| `linger.ms` | **5 ms in Kafka 4.0** (was 0 before, see KIP-1030) | Wait up to this long to fill a batch. Larger means bigger batches, more throughput, slightly more latency |
| `batch.size` | 16384 bytes | Max batch size per partition. Larger (64–256 KiB) for high-throughput topics |
| `compression.type` | `none` | `lz4` or `zstd` give good ratios at low CPU. Compression works on whole batches, so it benefits from bigger batches |
| `buffer.memory` | 32 MiB | Total memory for unsent records. Exceeding it blocks `send()` |
| `max.request.size` | 1 MiB | Max size of a request (and effectively a record). Must align with broker and topic limits |

Even with `linger.ms=0`, batching happens naturally under load (records accumulate while the previous request is in flight). Setting a few milliseconds of linger usually improves throughput and reduces broker load with little latency cost. **Verify** the `linger.ms` default for your client version.

## Producer lifecycle and threading

- `KafkaProducer` is **thread-safe**. Share one instance per application (Spring's `KafkaTemplate` does). Creating a producer per request is expensive and leaks resources.
- Callbacks run on the producer's **I/O thread**. Keep them fast. Never block in them (no synchronous DB calls or another blocking `send().get()`).
- On shutdown, `close()` flushes buffered records (with a timeout). Spring's producer factory handles this on context close.

```java
// Plain client example: idempotent, durable, efficient
Properties p = new Properties();
p.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "kafka-1:9092,kafka-2:9092");
p.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
p.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, ByteArraySerializer.class);
p.put(ProducerConfig.ACKS_CONFIG, "all");
p.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
p.put(ProducerConfig.LINGER_MS_CONFIG, 10);
p.put(ProducerConfig.BATCH_SIZE_CONFIG, 64 * 1024);
p.put(ProducerConfig.COMPRESSION_TYPE_CONFIG, "lz4");
p.put(ProducerConfig.DELIVERY_TIMEOUT_MS_CONFIG, 120_000);

KafkaProducer<String, byte[]> producer = new KafkaProducer<>(p);
producer.send(new ProducerRecord<>("payment-events", paymentId, payload), (md, ex) -> {
    if (ex != null) {
        failedPublishes.increment();          // and keep the outbox row unpublished for retry
    }
});
```

## Reliable publishing from a service: the outbox

Because `send()` is asynchronous and separate from your database transaction, publishing directly from business code risks either lost events or events for rolled-back changes (see [Transaction Management](../03-spring-boot/transactions.md#the-dual-write-problem)). The reliable pattern:

1. Write the business change and an outbox row in one DB transaction.
2. A relay reads outbox rows, sends them, waits for the acknowledgement, then marks them published.
3. If the relay crashes after sending but before marking, the row is sent again, so consumers must dedupe by event id.

See [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md).

## Message design

- **Key:** the entity whose events must stay ordered (`paymentId`, `accountId`).
- **Value:** a versioned schema (Avro, Protobuf or JSON Schema with a schema registry, or carefully versioned JSON). Include an **`eventId`** (UUID) for consumer deduplication, an `eventType`, `occurredAt`, the aggregate version or sequence (to detect reordering), and a correlation or trace id.
- **Headers:** metadata (trace context, content type, schema version) without polluting the payload.
- **Size:** keep events small (kilobytes). Use the claim-check pattern for large payloads (store in object storage, send a reference).

## Real-world backend examples

- **Payment events:** key `paymentId`, `acks=all`, idempotence on, `lz4`, `linger.ms=10`, published by an outbox relay that marks rows only after the future succeeds.
- **High-volume clickstream or audit logs:** null keys (sticky partitioning), larger batches, `zstd`, possibly `acks=1` if loss is tolerable.
- **Large merchant hot partition:** a custom partitioner that spreads one merchant over a few partitions, with per-payment ordering preserved by including `paymentId` in the hashing for that merchant.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Broker unreachable for more than `delivery.timeout.ms` | Sends fail with `TimeoutException` | Handle failures, keep events in the outbox |
| Buffer full (slow brokers, high rate) | `send()` blocks up to `max.block.ms`, request threads stall | Monitor buffer usage, apply backpressure, increase capacity |
| App exits without `close()` | Buffered records lost | Graceful shutdown, outbox |
| Lost ack, retry | Without idempotence: duplicate. With it: deduplicated | Keep idempotence on |
| Retries with `max.in.flight > 1` and no idempotence | Reordering | Idempotence (or in-flight = 1) |
| Record too large | Immediate non-retriable failure | Size limits, claim check |
| Partition count increased | Key-to-partition mapping changes | Plan partitions up front. Handle transitional reordering |
| Synchronous `send().get()` per record | Throughput collapses (no batching) | Async sends with callbacks, or batch then flush |

## Performance considerations

- Async sends with callbacks, batching (`linger.ms`, `batch.size`) and compression maximise throughput.
- `acks=all` adds replication latency (a few milliseconds within a region).
- Monitor `record-send-rate`, `request-latency-avg`, `record-error-rate`, `buffer-available-bytes`, `batch-size-avg` and `compression-rate-avg` (producer JMX metrics, also exported via Micrometer).

## Trade-offs

| Setting | Higher throughput | Lower latency | Stronger durability |
|---|---|---|---|
| `linger.ms` | Higher | Lower | — |
| `batch.size` | Higher | — | — |
| `compression` | On (lz4/zstd) | Off for tiny messages | — |
| `acks` | `1` | `1` | `all` |
| Idempotence | Small cost | Small cost | On |

## Common mistakes and misconceptions

- **"`send()` returning means the message is in Kafka."**
- **Fire-and-forget without callbacks for business events.**
- **Turning off idempotence or setting `acks=1` for important data.**
- **Creating a producer per request.**
- **Blocking inside callbacks.**
- **Assuming idempotence deduplicates business-level duplicates across restarts.**
- **Changing partition counts on keyed topics casually.**

## Interview questions

<details>
<summary>1. What happens when you call send() on a Kafka producer?</summary>

The record goes through interceptors and serializers, the partitioner picks a partition (by key hash, sticky partitioning for null keys, or explicit), and it is appended to a per-partition batch in the record accumulator. `send()` returns a future immediately. A background sender thread sends batches when they're full or `linger.ms` expires, grouped by broker. The broker acknowledges according to `acks`, and the future completes with the offset, or after retries fails with an exception, bounded by `delivery.timeout.ms`.
</details>

<details>
<summary>2. How does the idempotent producer work?</summary>

The broker assigns a producer id and epoch. The producer numbers batches per partition with sequence numbers. The partition leader tracks the latest sequences per producer, discards duplicates from retries (acknowledging them as success), and rejects out-of-order sequences so earlier batches are retried first. With `acks=all` and up to 5 in-flight requests, this prevents both duplicates and reordering caused by retries, within one producer session and partition.
</details>

<details>
<summary>3. Does idempotence give exactly-once end to end?</summary>

No. It eliminates duplicates caused by the producer's own retries during one session. If the application restarts and resends, or the business logic sends the same event twice, or a consumer processes a record twice, duplicates still occur. End-to-end exactly-once needs transactions for Kafka-to-Kafka processing, or idempotent consumers with deduplication for external side effects.
</details>

<details>
<summary>4. How does key-based partitioning work, and what breaks it?</summary>

With a key, the default partitioner computes murmur2 of the key bytes modulo the number of partitions, so the same key goes to the same partition and its records stay ordered. Changing the number of partitions changes the mapping, so new records for an existing key may land elsewhere. Custom partitioners or explicitly chosen partitions also bypass it, and skewed keys create hot partitions.
</details>

<details>
<summary>5. How do linger.ms and batch.size affect performance?</summary>

`linger.ms` is how long the producer waits to fill a batch before sending. `batch.size` is the maximum batch size per partition. Larger values create bigger batches, which improve throughput and compression and reduce request overhead, at the cost of a little latency. Very small values send many small requests. Kafka 4.0 changed the `linger.ms` default from 0 to 5 ms for this reason.
</details>

<details>
<summary>6. What timeouts bound how long a send can take?</summary>

`max.block.ms` bounds how long `send()` can block the caller waiting for metadata or buffer space. `request.timeout.ms` bounds each broker request. `delivery.timeout.ms` (default 2 minutes) bounds the total time from `send()` to final success or failure, including retries. After it expires, the future fails and the application must handle it.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: During a 5-minute Kafka outage, request threads in the payment API got stuck and the API stopped responding.</summary>

`send()` blocked once the producer buffer filled (`max.block.ms`, default 60 s per call), or the code called `send().get()` synchronously in the request path. Decouple publishing from requests with the outbox pattern, so the API only writes to its database and a relay publishes when Kafka is back. If direct publishing stays, use async callbacks, a small `max.block.ms`, and a circuit breaker.
</details>

<details>
<summary>Scenario B: Throughput of an event producer is only 2,000 msgs/s, far below expectations.</summary>

Likely per-record synchronous sends (`send().get()`), `linger.ms=0` with small batches, no compression, or a single hot partition. Switch to async sends with callbacks, raise `linger.ms` (5–20 ms) and `batch.size`, enable lz4 or zstd, check the key distribution across partitions, and reuse a single producer instance.
</details>

## What an SDE-2 should know

- The full send path including the accumulator, sender thread and asynchronous futures.
- Partitioner behaviour for keyed and null-keyed records, hot keys, and key remapping on partition changes.
- `acks` levels and defaults since 3.0.
- Retries and the timeout hierarchy, especially `delivery.timeout.ms` and `max.block.ms`.
- How idempotence works and its limits.
- Batching and compression tuning.
- The outbox as the reliable way to publish from services.

## Quick revision summary

- `send()` is async: serialize → partition → batch → sender thread → broker → future.
- Key → `murmur2 % partitions`. Null key → sticky. Partition changes remap keys.
- Defaults since 3.0: `acks=all`, `enable.idempotence=true`, `retries=MAX`. `delivery.timeout.ms` = 120 s.
- Idempotence: PID + epoch + per-partition sequence numbers. Dedupes retries, preserves order with ≤ 5 in flight. Not business-level dedupe.
- Throughput: `linger.ms` (5 ms default in 4.0), `batch.size`, lz4/zstd.
- Handle send failures. Share one producer. Use the outbox for business events.

## Sources

- Apache Kafka documentation, Producer configs: https://kafka.apache.org/documentation/#producerconfigs
- Apache Kafka documentation, Producer API and design (batching, idempotence): https://kafka.apache.org/documentation/#theproducer
- `KafkaProducer` Javadoc: https://kafka.apache.org/39/javadoc/org/apache/kafka/clients/producer/KafkaProducer.html
- KIP-98, Exactly once delivery and transactional messaging (idempotent producer design): https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging
- KIP-480, Sticky partitioner: https://cwiki.apache.org/confluence/display/KAFKA/KIP-480%3A+Sticky+Partitioner
- KIP-794, Strictly uniform sticky partitioner: https://cwiki.apache.org/confluence/display/KAFKA/KIP-794%3A+Strictly+Uniform+Sticky+Partitioner
- KIP-91, Provide intuitive user timeouts in the producer (`delivery.timeout.ms`): https://cwiki.apache.org/confluence/display/KAFKA/KIP-91+Provide+Intuitive+User+Timeouts+in+The+Producer
- KIP-679, Producer will enable the strongest delivery guarantee by default: https://cwiki.apache.org/confluence/display/KAFKA/KIP-679%3A+Producer+will+enable+the+strongest+delivery+guarantee+by+default
- KIP-1030, Change constraints and default values for various configurations (Kafka 4.0): https://cwiki.apache.org/confluence/display/KAFKA/KIP-1030%3A+Change+constraints+and+default+values+for+various+configurations
