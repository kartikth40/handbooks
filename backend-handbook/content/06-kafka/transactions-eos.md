# Transactions and Exactly-Once Semantics

**Priority: Should know.** Kafka transactions make a set of writes to multiple partitions, plus consumer offset commits, **atomic**. Combined with the idempotent producer and `read_committed` consumers, that gives exactly-once processing for **read-process-write pipelines inside Kafka**. You should explain how transactions work, how zombie producers are fenced, what `read_committed` and the last stable offset mean, and, crucially, what transactions don't cover (your database and external APIs). Delivery semantics in general are in [Offsets and Delivery Semantics](offsets-delivery.md).

## The problem transactions solve

A stream processor consumes from `payments-raw`, enriches each payment, and produces to `payments-enriched`. With at-least-once:

1. It produces the enriched record, then crashes before committing the input offset. On restart it reprocesses and **produces a duplicate** output.
2. Or a "zombie" instance that lost its partitions (long GC pause) keeps producing outputs while the new owner also does.

Idempotence alone doesn't help: the restart gets a new producer id, and the zombie is a different producer instance.

Transactions make **"produce outputs + commit input offsets"** one atomic unit, and fence zombies.

## The API

```java
Properties p = new Properties();
p.put(ProducerConfig.TRANSACTIONAL_ID_CONFIG, "payment-enricher-" + partitionGroupOrInstanceId);
p.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);      // implied by transactional.id
KafkaProducer<String, Enriched> producer = new KafkaProducer<>(p);
producer.initTransactions();                                  // registers with the coordinator, fences older epochs

consumerProps.put(ConsumerConfig.ISOLATION_LEVEL_CONFIG, "read_committed");
consumerProps.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);

while (running) {
    ConsumerRecords<String, RawPayment> records = consumer.poll(Duration.ofMillis(500));
    if (records.isEmpty()) continue;
    try {
        producer.beginTransaction();
        for (ConsumerRecord<String, RawPayment> r : records) {
            producer.send(new ProducerRecord<>("payments-enriched", r.key(), enrich(r.value())));
        }
        producer.sendOffsetsToTransaction(nextOffsets(records), consumer.groupMetadata());   // offsets join the transaction
        producer.commitTransaction();
    } catch (ProducerFencedException | OutOfOrderSequenceException | AuthorizationException e) {
        producer.close();                                     // fatal: another instance took over, stop
        throw e;
    } catch (KafkaException e) {
        producer.abortTransaction();                          // outputs discarded, offsets not committed
        rewindToLastCommitted(consumer, records.partitions()); // reprocess the batch
    }
}
```

## How it works internally

```mermaid
sequenceDiagram
    participant P as Producer (transactional.id = T1)
    participant TC as Transaction coordinator<br/>(__transaction_state)
    participant OUT as Output partitions
    participant GC as Group coordinator<br/>(__consumer_offsets)
    P->>TC: InitProducerId(T1) → PID, epoch+1 (fences older instances of T1)
    P->>TC: AddPartitionsToTxn(outputs) (implicitly on first send)
    P->>OUT: produce records (marked transactional, part of PID/epoch)
    P->>TC: AddOffsetsToTxn(group)
    P->>GC: TxnOffsetCommit(offsets) (pending, not yet visible)
    P->>TC: EndTxn(COMMIT)
    TC->>TC: write PREPARE_COMMIT to __transaction_state
    TC->>OUT: write COMMIT control markers to each partition
    TC->>GC: write COMMIT marker → offsets become visible
    TC->>TC: write COMPLETE_COMMIT
```

Components:

- **`transactional.id`**: a stable identifier the application chooses. It survives restarts, unlike the producer id. The coordinator maps it to a PID and an **epoch**.
- **Transaction coordinator**: a broker role (the leader of the `__transaction_state` partition for that transactional id). It records transaction state in that internal, replicated log.
- **Two-phase commit inside Kafka:** the coordinator first durably records "prepare commit", then writes **control markers** (commit or abort) into every partition the transaction touched, including the `__consumer_offsets` partition. Once markers are written, the transaction is complete. If the coordinator fails mid-way, the new coordinator resumes from its log.
- **Transactional records** are written to partitions immediately, interleaved with other data. Visibility is controlled by markers and the consumer's isolation level.

### Zombie fencing

When a new producer instance calls `initTransactions()` with the same `transactional.id`, the coordinator **bumps the epoch** and aborts any open transaction from the old epoch. Any later request from the old instance (the zombie) fails with `ProducerFencedException`. Only one live instance per `transactional.id` can commit.

Historically you needed one `transactional.id` per input partition to fence correctly across rebalances. **KIP-447 (Kafka 2.5, "EOS v2")** made fencing work through the consumer group metadata passed to `sendOffsetsToTransaction`, so a single transactional producer per application instance suffices. Kafka Streams' `exactly_once_v2` uses this.

### read_committed and the last stable offset

| `isolation.level` | Consumer sees |
|---|---|
| `read_uncommitted` (**default**) | All records, including those from open and aborted transactions |
| **`read_committed`** | Only non-transactional records and records from **committed** transactions. Aborted records are filtered out |

A `read_committed` consumer can only read up to the **last stable offset (LSO)**: the first offset of the earliest still-open transaction in the partition. A long-running or stuck transaction **holds back the LSO**, so `read_committed` consumers stall (lag grows) until it commits, aborts, or times out after `transaction.timeout.ms` (default 60 s on the producer, capped by the broker's `transaction.max.timeout.ms`, default 15 minutes).

## What exactly-once covers, and what it doesn't

| Scenario | Exactly-once with Kafka transactions? |
|---|---|
| Consume from Kafka, produce to Kafka, commit offsets (stream processing) | **Yes** |
| Kafka Streams with `processing.guarantee=exactly_once_v2` (includes state store changelogs) | **Yes** |
| Producer writing to several topics atomically (all or none visible) | **Yes** (for `read_committed` consumers) |
| Consume from Kafka, write to PostgreSQL | **No.** The DB write isn't part of the Kafka transaction. Use idempotent consumers or store offsets in the DB |
| Consume from Kafka, call a PSP or send an email | **No.** External side effects can't be rolled back. Use idempotency keys |
| Write to a DB and publish to Kafka atomically from a service | **No.** Use the transactional outbox (see [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md)) |
| Consumers using `read_uncommitted` | **No.** They see aborted records |

### Kafka and database transactions together

Spring can **synchronise** a `KafkaTransactionManager` with a JDBC or JPA transaction manager (for example, `@Transactional` with a DB transaction while the Kafka template participates in a Kafka transaction committed right after the DB commit). That narrows the window, but it's **best-effort one-phase commit, not atomic**: a crash after the DB commit and before the Kafka commit leaves them inconsistent. There's no XA two-phase commit support in Kafka. For DB ↔ Kafka consistency, use:

- **Outbox** for DB → Kafka.
- **Idempotent consumers** (inbox, or offsets stored in the DB) for Kafka → DB.

## Costs and operational concerns

- **Latency:** every commit involves extra coordinator round trips and markers. Throughput suffers with tiny transactions, so batch many records per transaction (commit every N records or T milliseconds).
- **Consumer lag:** `read_committed` consumers wait for the LSO. Long transactions delay everyone downstream.
- **Transactional ids:** must be stable per instance (for example derived from the pod ordinal in a StatefulSet). Duplicate ids across active instances cause constant fencing.
- **Errors:** `ProducerFencedException` is fatal for that producer. Close it and stop (another instance owns the work). Many other errors require aborting and reprocessing the batch.
- **Retention of `__transaction_state`** and coordinator load matter at large scale (many transactional ids).

## Real-world backend examples

- **Fraud scoring stream:** consumes `payments-authorized`, joins with a customer risk table (Kafka Streams KTable), emits `fraud-scores`. Runs with `exactly_once_v2`, so scores are neither duplicated nor lost across restarts and rebalances.
- **Event splitter:** consumes a batch-settlement topic and fans out per-merchant settlement events to several topics atomically, so downstream `read_committed` consumers never see a partial fan-out.
- **Not a fit:** the ledger consumer writing to PostgreSQL uses at-least-once delivery plus an inbox table, because Kafka transactions can't include the database.

## Interview questions

<details>
<summary>1. How does Kafka achieve exactly-once semantics?</summary>

Through three pieces: the idempotent producer (PID and sequence numbers remove duplicates from retries), transactions (a transactional producer writes to multiple partitions and commits consumer offsets through `sendOffsetsToTransaction`, all committed or aborted atomically via a coordinator that writes commit or abort markers), and `read_committed` consumers that only see committed data. Together they give exactly-once for read-process-write pipelines within Kafka. Side effects outside Kafka aren't covered.
</details>

<details>
<summary>2. What is a transactional.id and how does fencing work?</summary>

A stable, application-chosen identifier for a transactional producer that persists across restarts. When an instance calls `initTransactions()`, the coordinator returns the PID with an incremented epoch and aborts any open transaction from earlier epochs. Requests from older epochs (zombie instances) are rejected with `ProducerFencedException`, so only the newest instance can commit. With EOS v2 (KIP-447), consumer group metadata passed with offsets also lets the broker fence zombies across rebalances.
</details>

<details>
<summary>3. What is the last stable offset?</summary>

The offset of the first record belonging to a still-open transaction in a partition (or the high watermark if none are open). `read_committed` consumers can only read up to it, so a long or stuck transaction delays them until it completes or times out.
</details>

<details>
<summary>4. Can Kafka transactions include a database write?</summary>

No. Kafka transactions cover Kafka partitions and consumer offsets only. Spring can synchronise a Kafka transaction with a DB transaction, but a crash between the two commits leaves them inconsistent. For DB-to-Kafka, use the outbox pattern. For Kafka-to-DB, use idempotent consumers or store offsets in the same DB transaction.
</details>

<details>
<summary>5. What are the costs of transactions?</summary>

Additional latency per commit (coordinator round trips and control markers), lower throughput with small transactions, `read_committed` consumers lagging behind open transactions, careful management of stable transactional ids, and handling of fatal errors like fencing.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A team enabled Kafka transactions in their payment consumer that writes to PostgreSQL and expects duplicates to disappear. They don't.</summary>

The PostgreSQL writes aren't part of the Kafka transaction. On redelivery the DB write happens again. Kafka transactions only make Kafka outputs and offsets atomic. Make the DB processing idempotent (inbox table with unique event id, or offsets stored in the DB transaction), and remove transactions if they produce no Kafka outputs.
</details>

<details>
<summary>Scenario B: Downstream read_committed consumers periodically stall for a minute with lag growing, then catch up.</summary>

A producer opens transactions that take long to commit, or crashes leaving transactions open until `transaction.timeout.ms` aborts them, holding back the last stable offset. Find the producer (transactional ids, coordinator logs), commit transactions in smaller batches, handle failures by aborting promptly, and shut producers down gracefully.
</details>

## What an SDE-2 should know

- What transactions add on top of idempotence, and the API flow including `sendOffsetsToTransaction`.
- Coordinator, `__transaction_state`, control markers, epochs and fencing (EOS v2).
- `read_committed` vs `read_uncommitted`, and the last stable offset.
- What exactly-once covers and doesn't, and the correct patterns for databases and external systems.

## Quick revision summary

- Transactions: atomic writes across partitions + offset commits. Requires `transactional.id`.
- `initTransactions` bumps epoch → zombies get `ProducerFencedException`. EOS v2 (KIP-447) simplifies fencing.
- Coordinator writes prepare, then commit/abort markers to all partitions.
- `read_committed` consumers read up to the LSO. Default isolation is `read_uncommitted`.
- Exactly-once = Kafka→Kafka (and Kafka Streams `exactly_once_v2`). Not databases or APIs: use outbox and idempotent consumers.

## Sources

- Apache Kafka documentation, Message delivery semantics and transactions: https://kafka.apache.org/documentation/#semantics
- `KafkaProducer` Javadoc (transactional API and examples): https://kafka.apache.org/39/javadoc/org/apache/kafka/clients/producer/KafkaProducer.html
- KIP-98, Exactly once delivery and transactional messaging: https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging
- KIP-447, Producer scalability for exactly once semantics: https://cwiki.apache.org/confluence/display/KAFKA/KIP-447%3A+Producer+scalability+for+exactly+once+semantics
- Confluent blog, "Transactions in Apache Kafka": https://www.confluent.io/blog/transactions-apache-kafka/
- Apache Kafka Streams documentation, `processing.guarantee`: https://kafka.apache.org/documentation/streams/developer-guide/config-streams.html#processing-guarantee
- Spring for Apache Kafka reference, Transactions: https://docs.spring.io/spring-kafka/reference/kafka/transactions.html
