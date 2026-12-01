# Spring Data MongoDB and Spring Kafka

**Priority: Should know.** These are the two integrations in your current stack, so interviewers will ask how you used them and what can go wrong. This chapter covers the Spring layer only. Database internals are in [MongoDB Fundamentals and Internals](../04-databases/mongodb.md), and Kafka semantics are in [Module 06](../06-kafka/architecture.md), especially [Offsets and Delivery Semantics](../06-kafka/offsets-delivery.md) and [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md).

## Part 1: Spring Data MongoDB

### MongoTemplate vs repositories

| API | Use when |
|---|---|
| `MongoRepository<T, ID>` / derived queries | Simple CRUD and finders |
| `@Query` on repository methods | Fixed JSON queries |
| **`MongoTemplate`** | Atomic updates (`$inc`, `$push`, `$set` with conditions), `findAndModify`, upserts, aggregations, bulk operations, anything performance-sensitive |

The repository's `save()` **replaces the whole document**. Two concurrent read-modify-save cycles lose each other's changes. For concurrent updates, use targeted atomic updates or optimistic locking:

```java
// Atomic conditional state transition: safe under concurrency and for duplicate webhooks
UpdateResult r = mongoTemplate.updateFirst(
        Query.query(Criteria.where("_id").is(paymentId).and("status").is("AUTHORIZED")),
        new Update().set("status", "CAPTURED").set("capturedAt", Instant.now())
                    .push("history", new StatusChange("CAPTURED", Instant.now())),
        Payment.class);
boolean transitioned = r.getModifiedCount() == 1;
```

### Mapping

```java
@Document("payments")
@CompoundIndex(name = "merchant_status_created", def = "{'merchantId': 1, 'status': 1, 'createdAt': -1}")
public class Payment {
    @Id private String id;
    @Indexed(unique = true) private String idempotencyKey;
    private String merchantId;
    @Field(targetType = FieldType.DECIMAL128) private BigDecimal amount;   // store as Decimal128, not String
    private String currency;
    private String status;
    private Instant createdAt;
    @Version private Long version;                                        // optimistic locking
}
```

Points that matter:

- **Index creation is not automatic** by default (`spring.data.mongodb.auto-index-creation=false` since Spring Data MongoDB 3.0). Annotations like `@Indexed` are only applied if you enable it or create indexes yourself. Most teams manage indexes explicitly (migration tools such as Mongock, or startup code using `IndexOperations`) so production index builds are controlled.
- **`BigDecimal` mapping:** Spring Data MongoDB has historically converted `BigDecimal` to **`String`** by default, which breaks numeric queries and sorting. Annotate with `@Field(targetType = FieldType.DECIMAL128)` or configure the converters. Defaults changed in recent Spring Data versions, so **verify** for yours.
- `@Version` enables optimistic locking on `save()`: a stale version throws `OptimisticLockingFailureException`.
- Auditing (`@CreatedDate`, `@LastModifiedDate`) with `@EnableMongoAuditing`.
- A `_class` type hint field is written by default for polymorphic mapping. It can be customised or removed.

### Write concern, read preference and transactions

- Configure through the connection string (`mongodb://.../payments?w=majority&readPreference=primary&retryWrites=true`) or a `MongoClientSettingsBuilderCustomizer`. Majority is the default write concern from MongoDB 5.0 (see [MongoDB](../04-databases/mongodb.md#write-concern)).
- **Transactions are not enabled automatically.** Define a `MongoTransactionManager` bean. `@Transactional` then uses MongoDB sessions. They require a **replica set** (also in tests: the MongoDB Testcontainer starts a single-node replica set).
- With both JPA and MongoDB in one app, you have two transaction managers: name them and use `@Transactional("mongoTransactionManager")`. **There is no atomicity across the two databases.**

### Common pitfalls

| Pitfall | Effect | Fix |
|---|---|---|
| Repository `save()` for concurrent updates | Lost updates | Atomic `Update`s or `@Version` |
| `@Indexed` annotations assumed active | Collection scans in production | Explicit index management |
| `BigDecimal` stored as String | Wrong sorting, no numeric range queries | Decimal128 mapping |
| Derived query with `findAll` and in-memory filtering | Loads everything | Push filters into queries, add indexes |
| `skip`-based pagination on large collections | Slow deep pages | Range queries on indexed fields |
| Unbounded `@DBRef` usage | Extra round trips per reference (N+1), no cascading | Embed or store ids and query explicitly |

## Part 2: Spring for Apache Kafka

### Producing

```java
@Service
class PaymentEventPublisher {
    private final KafkaTemplate<String, PaymentEvent> kafka;
    PaymentEventPublisher(KafkaTemplate<String, PaymentEvent> kafka) { this.kafka = kafka; }

    CompletableFuture<SendResult<String, PaymentEvent>> publish(PaymentEvent e) {
        // key = paymentId: all events for one payment go to the same partition, so they stay ordered
        return kafka.send("payment-events", e.paymentId(), e)
                .whenComplete((res, ex) -> {
                    if (ex != null) log.error("Publish failed for {}", e.paymentId(), ex);
                });
    }
}
```

```yaml
spring:
  kafka:
    bootstrap-servers: kafka:9092
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.springframework.kafka.support.serializer.JsonSerializer
      acks: all                        # default for Kafka clients 3.0+, set explicitly anyway
      properties:
        enable.idempotence: true       # default true since Kafka clients 3.0
        delivery.timeout.ms: 120000
        linger.ms: 5
```

- `send()` is **asynchronous**. Since Spring Kafka 3.0 it returns `CompletableFuture` (2.x returned `ListenableFuture`). Returning from your method doesn't mean the broker has the record. Handle the future, or block with a timeout where you need confirmation.
- The **key** determines the partition and therefore ordering. See [Producers](../06-kafka/producers.md).
- Publishing inside a database transaction is a dual write. Use the outbox pattern for events that must match database state (see [Transactions](transactions.md#the-dual-write-problem)).

### Consuming

```java
@Component
class LedgerConsumer {

    @KafkaListener(topics = "payment-events", groupId = "ledger-service", concurrency = "3")
    void onPaymentEvent(PaymentEvent event,
                        @Header(KafkaHeaders.RECEIVED_PARTITION) int partition,
                        @Header(KafkaHeaders.OFFSET) long offset) {
        ledgerService.applyIdempotently(event);   // dedupe by event id inside the DB transaction
    }
}
```

How it works:

- A `ConcurrentMessageListenerContainer` creates `concurrency` **`KafkaMessageListenerContainer`s**, each with one `KafkaConsumer` and its own thread. Partitions are distributed among them. Concurrency above the partition count leaves idle consumers.
- Each container thread runs the poll loop: `poll()` → invoke your listener for each record (or batch) → commit offsets according to the **ack mode**.

### Ack modes and offset commits

Spring Kafka sets `enable.auto.commit=false` by default (unless you set it) and commits offsets itself:

| AckMode | Commits | Notes |
|---|---|---|
| **BATCH** (default) | After all records returned by one `poll()` have been processed by the listener | Fewer commits. A crash redelivers the whole batch from the last commit |
| RECORD | After each record is processed | More commits, smaller redelivery window |
| TIME / COUNT / COUNT_TIME | After a time or count threshold | |
| MANUAL | When you call `Acknowledgment.acknowledge()`, committed at the end of the batch | Explicit control |
| MANUAL_IMMEDIATE | Immediately when `acknowledge()` is called | |

All modes give **at-least-once delivery** when processing completes before the commit. A crash or rebalance after processing but before the commit redelivers records, so **the listener must be idempotent**. Theory is in [Offsets and Delivery Semantics](../06-kafka/offsets-delivery.md).

### Error handling: DefaultErrorHandler

Since Spring Kafka 2.8, **`DefaultErrorHandler`** is the default error handler for record and batch listeners (replacing `SeekToCurrentErrorHandler`). When the listener throws:

1. It seeks the failed record (and the remaining unprocessed records from the batch) back so they are redelivered by the next poll.
2. It retries the failed record according to a `BackOff` (default: **9 retries with no delay, so 10 attempts in total**: `FixedBackOff(0, 9)`).
3. After retries are exhausted, it calls the **recoverer** (default: log the failure and skip the record).

```java
@Bean
DefaultErrorHandler errorHandler(KafkaTemplate<Object, Object> template) {
    var recoverer = new DeadLetterPublishingRecoverer(template);          // publishes to <topic>-dlt by default
    var backOff = new ExponentialBackOffWithMaxRetries(4);
    backOff.setInitialInterval(500);
    backOff.setMultiplier(2.0);
    backOff.setMaxInterval(5_000);
    var handler = new DefaultErrorHandler(recoverer, backOff);
    handler.addNotRetryableExceptions(ValidationException.class,          // poison: no point retrying
                                      DeserializationException.class);
    return handler;
}
```

Spring Boot applies a single `CommonErrorHandler` bean to the auto-configured listener container factory.

Some exception types are already classified as **fatal (not retried)** by default, including `DeserializationException`, `MessageConversionException`, `ConversionException`, `MethodArgumentResolutionException`, `NoSuchMethodException` and `ClassCastException`. They go straight to the recoverer. Add your own domain validation exceptions to that list, as in the example.

Important consequences:

- **Blocking retries stall the partition:** while a record is retried, later records in that partition wait. Long back-offs can exceed `max.poll.interval.ms` (default 5 minutes) and trigger a rebalance. Keep blocking retries short.
- **Non-blocking retries:** `@RetryableTopic` sends failed records to retry topics (`payment-events-retry-0`, `-retry-1`, ...) with delays, then a DLT, so the main partition keeps flowing. The trade-off is **losing ordering** for the retried records. See [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md).
- **Deserialization errors** happen before your listener, inside the consumer, and would loop forever. Wrap deserializers with **`ErrorHandlingDeserializer`** so the failure is passed to the error handler and the record can go to the DLT.

```yaml
spring:
  kafka:
    consumer:
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        spring.deserializer.key.delegate.class: org.apache.kafka.common.serialization.StringDeserializer
        spring.deserializer.value.delegate.class: org.springframework.kafka.support.serializer.JsonDeserializer
        spring.json.trusted.packages: com.acme.payments.events
      auto-offset-reset: earliest
      max-poll-records: 100
```

### JSON serialization notes

- `JsonSerializer` adds **type headers** (`__TypeId__`) by default and `JsonDeserializer` uses them, which couples consumers to producers' class names. Many teams disable type headers and configure the target type explicitly, or use a schema-based format (Avro or Protobuf with a schema registry) for cross-team contracts.
- `JsonDeserializer` only deserializes types from **trusted packages** (to prevent deserialization attacks). Configure `spring.json.trusted.packages` narrowly rather than `*`.

### Transactions and exactly-once

- Setting `spring.kafka.producer.transaction-id-prefix` enables a `KafkaTransactionManager` and transactional producers.
- **Read-process-write within Kafka** (consume, produce results, commit offsets atomically) can be exactly-once with transactions and `isolation.level=read_committed` consumers. See [Transactions and Exactly-Once Semantics](../06-kafka/transactions-eos.md).
- **Kafka + database** is never atomic. Spring can synchronize the two transactions (commit one after the other), but a crash in between still leaves them inconsistent. Use the outbox for DB → Kafka, and idempotent consumers for Kafka → DB.

### Lifecycle and shutdown

- Listener containers are `SmartLifecycle` beans. On graceful shutdown they stop polling, finish the current records (up to `shutdownTimeout`), commit offsets and leave the group, which triggers a rebalance.
- `spring.kafka.listener.immediate-stop` controls whether to stop after the current record or the current batch.
- Static membership (`group.instance.id`) and cooperative rebalancing reduce rebalance churn during rolling deploys (see [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)).

### Observability

Enable observation for Micrometer tracing across Kafka (`spring.kafka.template.observation-enabled=true`, `spring.kafka.listener.observation-enabled=true`) so trace context flows from producer to consumer through record headers. Monitor consumer lag per group and partition (see [Observability](../11-observability-cicd/three-pillars.md)).

## Real-world backend examples

- **Payment status service on MongoDB:** conditional atomic updates for state transitions, `@Version` on documents edited by operators, explicit index creation, majority write concern.
- **Ledger consumer:** `@KafkaListener` with RECORD or BATCH acks, idempotent processing (unique event id stored in the same DB transaction as ledger entries), `DefaultErrorHandler` with a few short retries for transient DB errors, non-retryable classification for validation failures, DLT with alerting and a replay tool.
- **Notifications:** `@RetryableTopic` with exponential delays because ordering doesn't matter and the email provider is flaky.
- **Outbox relay:** reads outbox rows and publishes with `KafkaTemplate`, marking rows only after the send future completes successfully.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| Duplicate ledger entries after a deploy | Rebalance or crash after processing, before commit | Idempotent consumer |
| Consumer stuck on one record forever | Deserialization failure without `ErrorHandlingDeserializer`, or infinite retries | `ErrorHandlingDeserializer`, bounded retries + DLT |
| Rebalance storms during processing spikes | Processing a poll's records takes longer than `max.poll.interval.ms` (including blocking retries) | Smaller `max-poll-records`, shorter back-offs, faster processing |
| Events lost on producer side | Fire-and-forget `send()` with failures ignored, app exits before flush | Handle futures, graceful shutdown, `acks=all`, outbox |
| Consumers idle | `concurrency` > partitions | Match partitions to desired parallelism |
| Mongo writes slow after enabling transactions | Transaction overhead, conflicts | Prefer single-document atomic updates |
| `ClassNotFoundException` on deserialization | Type headers referencing producer classes | Disable type headers, configure value type |

## Interview questions

<details>
<summary>1. How do you update a MongoDB document safely under concurrency in Spring?</summary>

Avoid read-modify-save with repository `save()`, which replaces the document and loses concurrent changes. Use `MongoTemplate` atomic update operators with conditions in the query (`updateFirst` with `status = AUTHORIZED` and `$set`, `$inc`, `$push`), checking `modifiedCount`, or use `@Version` for optimistic locking with retries.
</details>

<details>
<summary>2. What ack mode does Spring Kafka use by default, and what delivery guarantee results?</summary>

`BATCH`: offsets for all records from a poll are committed after the listener has processed them, with Kafka's auto-commit disabled. That gives at-least-once delivery: a crash or rebalance after processing but before the commit causes redelivery, so listeners must be idempotent.
</details>

<details>
<summary>3. How does DefaultErrorHandler work?</summary>

When a listener throws, it seeks the failed and remaining records so they're redelivered, retries the failed record per its `BackOff` (default 10 attempts without delay), and once exhausted calls a recoverer (by default logging, commonly a `DeadLetterPublishingRecoverer` that sends to a DLT), then commits past the record. Exceptions classified as non-retryable go straight to the recoverer.
</details>

<details>
<summary>4. Blocking retries vs @RetryableTopic?</summary>

Blocking retries (in the error handler) keep ordering but stall the partition while retrying, and long back-offs can exceed the poll interval and cause rebalances. `@RetryableTopic` moves failed records to delayed retry topics and finally a DLT, so the main topic keeps flowing, at the cost of per-key ordering and more topics to manage. Use blocking retries for short transient failures where order matters, and non-blocking for slow-recovering dependencies where order doesn't.
</details>

<details>
<summary>5. Why use ErrorHandlingDeserializer?</summary>

Deserialization happens inside the Kafka consumer before the listener runs. A malformed record would throw on every poll and block the partition indefinitely. `ErrorHandlingDeserializer` catches the failure and passes it to the error handler as a `DeserializationException`, so the record can be dead-lettered and consumption continues.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A downstream database outage of 2 minutes causes the ledger consumer group to rebalance repeatedly and reprocess many events.</summary>

The error handler's blocking retries plus processing time exceed `max.poll.interval.ms`, so consumers are kicked out, rebalances occur, and uncommitted records are redelivered. Use a short bounded back-off, then pause the container (or use a circuit breaker and `KafkaListenerEndpointRegistry` to stop or pause consumption) during the outage. Keep processing idempotent so redeliveries are harmless, and alert on lag rather than rebalances.
</details>

<details>
<summary>Scenario B: A malformed event from a new producer version blocked a partition for hours.</summary>

No `ErrorHandlingDeserializer`, or the error handler retried indefinitely. Add `ErrorHandlingDeserializer`, classify deserialization and validation exceptions as non-retryable, route them to a DLT with alerting, and introduce schema governance (schema registry with compatibility checks) so incompatible changes are rejected at produce time.
</details>

## What an SDE-2 should know

- `MongoTemplate` atomic updates vs repository `save()`, `@Version`, index management, Decimal128 mapping, transaction manager setup.
- `KafkaTemplate` asynchronous sends and keys for ordering.
- Listener containers, concurrency vs partitions, ack modes and at-least-once.
- `DefaultErrorHandler`, back-offs, non-retryable exceptions, DLT, `@RetryableTopic`, `ErrorHandlingDeserializer`.
- Why Kafka + DB is not atomic, and graceful shutdown of listeners.

## Quick revision summary

- Mongo: `save()` replaces documents. Use atomic `Update`s with conditions. Indexes aren't auto-created. Map `BigDecimal` to Decimal128. Transactions need `MongoTransactionManager` + replica set.
- Kafka producer: `send()` is async (`CompletableFuture` in 3.x). Key = partition = ordering.
- Consumer: container per thread, concurrency ≤ partitions. Default ack BATCH, auto-commit off, at-least-once → idempotent listeners.
- `DefaultErrorHandler`: seek, retry (default 10 attempts), recoverer (DLT). Non-retryable classification. `ErrorHandlingDeserializer` for poison pills.
- `@RetryableTopic` = non-blocking retries, no ordering.

## Sources

- Spring Data MongoDB reference: https://docs.spring.io/spring-data/mongodb/reference/
- Spring Data MongoDB reference, Index creation: https://docs.spring.io/spring-data/mongodb/reference/mongodb/mapping/mapping-index-management.html
- Spring Data MongoDB reference, Custom conversions (BigDecimal): https://docs.spring.io/spring-data/mongodb/reference/mongodb/mapping/custom-conversions.html
- Spring Data MongoDB reference, Sessions and transactions: https://docs.spring.io/spring-data/mongodb/reference/mongodb/client-session-transactions.html
- Spring for Apache Kafka reference: https://docs.spring.io/spring-kafka/reference/
- Spring for Apache Kafka reference, Committing offsets (ack modes): https://docs.spring.io/spring-kafka/reference/kafka/receiving-messages/message-listener-container.html#committing-offsets
- Spring for Apache Kafka reference, Container error handlers (DefaultErrorHandler): https://docs.spring.io/spring-kafka/reference/kafka/annotation-error-handling.html
- Spring for Apache Kafka reference, Non-blocking retries: https://docs.spring.io/spring-kafka/reference/retrytopic.html
- Spring for Apache Kafka reference, Serialization (ErrorHandlingDeserializer, JSON): https://docs.spring.io/spring-kafka/reference/kafka/serdes.html
- Spring for Apache Kafka reference, Transactions: https://docs.spring.io/spring-kafka/reference/kafka/transactions.html
- Spring Boot reference, Kafka support: https://docs.spring.io/spring-boot/reference/messaging/kafka.html
- Apache Kafka producer configs (idempotence and acks defaults in 3.0): https://kafka.apache.org/documentation/#producerconfigs
