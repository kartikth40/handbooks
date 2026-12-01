# Outbox, Inbox and CDC

**Priority: Must know.** "How do you update the database and publish an event reliably?" The answer interviewers want is the **transactional outbox**, plus an understanding of the two relay styles (polling and change data capture), ordering, duplicates, cleanup, and the consumer-side **inbox**. The dual-write problem itself was introduced in [Transaction Management](../03-spring-boot/transactions.md#the-dual-write-problem).

## The dual-write problem

A service must change its database **and** notify other services:

```java
@Transactional
public void capture(String paymentId) {
    payments.markCaptured(paymentId);                       // DB write
    kafka.send("payment-events", paymentId, captured(...)); // broker write
}
```

Two independent systems, no shared transaction:

| Failure | Result |
|---|---|
| Send succeeds, DB commit fails | Consumers act on a capture that never happened |
| DB commits, process crashes before send (or send fails after retries) | Event lost. Downstream (ledger, notifications) never learns |
| Send happens before commit and a consumer reads the DB too early | Consumer sees old state |

Retrying, reordering the calls or catching exceptions narrows the window but never closes it. You need **one** atomic write.

## The transactional outbox

Write the event into an **outbox table in the same database, in the same local transaction** as the business change. A separate **relay** reads the outbox and publishes to the broker.

```mermaid
sequenceDiagram
    participant S as Payment service
    participant DB as Payments DB
    participant R as Outbox relay
    participant K as Kafka
    participant C as Consumers
    S->>DB: BEGIN
    S->>DB: UPDATE payments SET status='CAPTURED'
    S->>DB: INSERT INTO outbox(event_id, aggregate_id, type, payload)
    S->>DB: COMMIT (both or neither)
    R->>DB: read unpublished outbox rows (poll) or tail the WAL (CDC)
    R->>K: publish (key = aggregate_id)
    K-->>R: ack
    R->>DB: mark published (polling) / advance position (CDC)
    K->>C: deliver (at-least-once)
```

Guarantees:

- The event exists **if and only if** the business change committed.
- Events are published **at least once**: a relay crash after publishing but before marking causes a re-publish, so **consumers must be idempotent**.
- Publication is **asynchronous**: consumers see the event shortly after the commit (milliseconds to seconds).

### Outbox table design

```sql
CREATE TABLE outbox (
    id            bigserial PRIMARY KEY,             -- relay order within the table
    event_id      uuid        NOT NULL UNIQUE,       -- stable id for consumer deduplication
    aggregate_type text       NOT NULL,              -- 'payment'
    aggregate_id  text        NOT NULL,              -- Kafka key: preserves per-aggregate order
    event_type    text        NOT NULL,              -- 'PaymentCaptured'
    payload       jsonb       NOT NULL,              -- event body (versioned schema)
    headers       jsonb,                             -- trace id, schema version
    created_at    timestamptz NOT NULL DEFAULT now(),
    published_at  timestamptz                        -- null until published (polling relay)
);
CREATE INDEX idx_outbox_unpublished ON outbox (id) WHERE published_at IS NULL;   -- PostgreSQL partial index
```

```java
@Transactional
public void capture(String paymentId) {
    Payment p = payments.findByIdForUpdate(paymentId).orElseThrow();
    p.capture();                                                     // state transition + version bump
    outbox.save(OutboxEvent.of(UUID.randomUUID(), "payment", p.getId(),
            "PaymentCaptured", toJson(PaymentCaptured.from(p))));     // same transaction
}
```

Payload guidelines: include an **event id**, the **aggregate version** (so consumers can detect stale or out-of-order events, see [Ordering](../06-kafka/ordering.md)), occurred-at time, and enough data for consumers (event-carried state transfer) or just ids (notification events).

## Relay option 1: polling publisher

A scheduled job reads unpublished rows in order, publishes them, and marks them.

```java
@Scheduled(fixedDelay = 200)
public void relay() {
    List<OutboxRow> batch = tx.execute(s -> jdbc.query("""
            SELECT id, event_id, aggregate_id, event_type, payload
            FROM outbox
            WHERE published_at IS NULL
            ORDER BY id
            LIMIT 100
            FOR UPDATE SKIP LOCKED
            """, rowMapper));                    // lock rows so other relay instances skip them
    // NOTE: simplified. In practice, keep the transaction open while publishing,
    // or claim rows with a status column so locks don't need to span the Kafka calls.
    for (OutboxRow r : batch) {
        kafka.send("payment-events", r.aggregateId(), r.toRecord()).get(5, TimeUnit.SECONDS);
    }
    jdbc.update("UPDATE outbox SET published_at = now() WHERE id = ANY(?)", idsArray(batch));
}
```

| Pros | Cons |
|---|---|
| Simple, no extra infrastructure | Polling latency and DB load (queries every N ms) |
| Works with any database | Needs care for ordering and concurrency across relay instances |
| Easy to reason about and test | Table cleanup required |

Ordering and concurrency:

- **Per-aggregate ordering** requires publishing rows for the same aggregate in `id` order, and not having two relay workers publish the same aggregate's rows concurrently. Options: a single relay instance (leader election or ShedLock), partitioning relay work by `hash(aggregate_id)`, or `SKIP LOCKED` with care (it can let a later row of the same aggregate be published by another worker while an earlier one is locked).
- **Commit order vs id order:** `bigserial` ids are assigned at insert time, not commit time, so a row with a lower id can commit *after* a higher one. A relay reading `WHERE id > lastSeen` can skip the late-committing row. Prefer `published_at IS NULL` scanning (as above) instead of a high-water mark, or use CDC, which reads in commit order.

## Relay option 2: change data capture (log tailing)

Read the database's **transaction log** (PostgreSQL WAL via logical decoding, MySQL binlog in ROW format, MongoDB change streams) and turn outbox inserts into events. **Debezium** (Kafka Connect source connectors) is the standard tool, with an **outbox event router** transform that routes outbox rows to topics using `aggregate_type`, keys by `aggregate_id` and copies the payload.

```mermaid
flowchart LR
    APP[Service] -->|tx: business row + outbox row| DB[(PostgreSQL)]
    DB -->|WAL logical decoding<br/>replication slot| DBZ[Debezium connector<br/>Kafka Connect]
    DBZ -->|outbox event router| K[(Kafka topic payment-events)]
```

| Pros | Cons |
|---|---|
| Events in **commit order**, near real time | Extra infrastructure (Kafka Connect, Debezium) and expertise |
| No polling load on tables | PostgreSQL **replication slots retain WAL** while the connector is down: disk can fill |
| Doesn't require marking rows published (rows can be deleted right after insert, or the table pruned) | Schema changes and connector upgrades need care |
| Same mechanism can stream any table's changes | At-least-once: connector restarts can redeliver |

Operational notes:

- Monitor replication slot lag (`pg_replication_slots`, `confirmed_flush_lsn`) and set `max_slot_wal_keep_size` (PostgreSQL 13+) as a safety valve.
- MySQL needs `binlog_format=ROW` and `binlog_row_image=FULL`.
- Debezium snapshots the existing data when first started (configurable).
- Since the outbox rows are only needed in the log, many setups **delete outbox rows in the same transaction** or immediately after, keeping the table tiny.

### CDC without an outbox

Debezium can stream changes from business tables directly (each row change becomes an event). It's simple and needs no application changes, but it **exposes your internal schema as the public contract**: renaming a column breaks consumers, events reflect row changes rather than business intent ("status changed from A to B" rather than "PaymentCaptured"), and multi-table changes aren't grouped. The outbox decouples the published event schema from the internal tables. A good compromise: CDC on business tables for internal derived stores (search index, warehouse), and an outbox for integration events to other teams.

## Polling vs CDC

| | Polling relay | CDC (Debezium) |
|---|---|---|
| Latency | Poll interval (100 ms–seconds) | Sub-second |
| Ordering | Needs care (see above) | Commit order |
| DB load | Periodic queries | Reads the log |
| Infrastructure | None extra | Kafka Connect cluster, connectors |
| Failure risks | Relay lag, table growth | WAL retention filling disk, connector failures |
| Best for | Small to medium volume, simple setups | High volume, many services, a platform team |

## Cleanup

- Polling: delete or archive rows with `published_at` older than N days in batches (or partition the outbox by day and drop partitions).
- CDC: delete immediately or keep a short window for debugging.
- Keep the outbox small: a huge outbox table slows the relay query and vacuum.

## The inbox (consumer side)

The mirror image of the outbox: the consumer records **received event ids** in an inbox table in the same transaction as processing, so redeliveries (at-least-once) are recognised and skipped.

```sql
CREATE TABLE inbox (
    consumer    text        NOT NULL,
    event_id    uuid        NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);
```

Processing: `INSERT ... ON CONFLICT DO NOTHING`. If no row was inserted, it's a duplicate, so skip. Otherwise apply the side effects in the same transaction. Details and code in [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md).

Some designs store the incoming message in the inbox first and process it asynchronously from there, which decouples receipt from processing and gives a local retry queue.

## Listen to yourself (alternative)

Publish the event first, then have the service consume its own event to update its database. One write (to Kafka), so no dual write. Trade-off: the service's own state is updated asynchronously, so a read immediately after the request may not reflect it, and validation must happen before publishing. Useful in event-sourced or highly asynchronous designs, less natural for request/response APIs.

## Real-world backend examples

- **Payment capture:** status update + outbox row in one transaction. Debezium outbox router publishes `PaymentCaptured` to `payment-events` keyed by payment id. The ledger consumer dedupes with an inbox table.
- **Smaller service without Kafka Connect:** polling relay every 200 ms with a single active instance (leader via ShedLock), marking rows published, nightly cleanup.
- **Saga commands:** the order orchestrator writes "AuthorizePayment" commands to its outbox in the same transaction as the saga state change (see [Distributed Transactions](distributed-transactions.md)).
- **Search index:** CDC from business tables directly into an OpenSearch sink connector (internal use, no public contract).

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Relay crashes after publish, before marking | Duplicate publish | Idempotent consumers (event id) |
| Relay down for hours | Events delayed, table grows | Alert on outbox age (oldest unpublished row) |
| Debezium down, replication slot retains WAL | Primary disk fills | Monitor slot lag, `max_slot_wal_keep_size`, alerts |
| Two relay instances publish concurrently | Reordering per aggregate, duplicates | Single active relay or partitioned work |
| High-water-mark polling with sequence ids | Skipped rows that committed late | Scan unpublished rows, or CDC |
| Event schema change | Consumer failures | Versioned schemas, schema registry, additive changes |
| Business transaction rolled back | No outbox row, no event | That's the point |

## Common mistakes and misconceptions

- **"Publishing after commit is good enough."** A crash in between loses events.
- **"Kafka transactions solve this."** They can't include your database.
- **"The outbox gives exactly-once delivery."** It gives at-least-once. Consumers still dedupe.
- **Generating a new event id when republishing.**
- **Unbounded outbox tables.**
- **Exposing raw table CDC to other teams as an API.**

## Interview questions

<details>
<summary>1. What is the dual-write problem?</summary>

When a service must update its database and send a message to a broker (or another system), the two writes aren't atomic. A crash or failure between them leaves the systems inconsistent: either an event is published for a change that rolled back, or a committed change is never announced. Retries and ordering tricks only narrow the window.
</details>

<details>
<summary>2. How does the transactional outbox pattern work?</summary>

The service writes the business change and an event row into an outbox table in the same local database transaction, so the event exists exactly when the change commits. A separate relay, either a poller that reads unpublished rows or a CDC connector tailing the transaction log, publishes the events to the broker and marks them published or advances its log position. Delivery is at-least-once, so consumers deduplicate by event id.
</details>

<details>
<summary>3. Polling publisher vs CDC?</summary>

Polling is simple and needs no extra infrastructure, but adds latency and database load, and needs care with ordering (late-committing rows) and concurrent relay instances. CDC with Debezium reads the WAL or binlog, delivering events in commit order with low latency and no polling, but requires Kafka Connect, careful monitoring of replication slots (WAL retention), and connector operations.
</details>

<details>
<summary>4. Why not just use CDC on the business tables?</summary>

It turns the internal schema into a public contract: schema changes break consumers, events describe row changes rather than business events, and related changes across tables aren't grouped. An outbox lets you publish deliberate, versioned business events while keeping table design private. Table-level CDC is fine for internal derived stores.
</details>

<details>
<summary>5. What is the inbox pattern?</summary>

The consumer-side counterpart: the consumer stores the ids of events it has processed (or the incoming messages themselves) in an inbox table, in the same transaction as the processing side effects, so redelivered events are detected and skipped. It makes at-least-once delivery effectively-once in the consumer's database.
</details>

<details>
<summary>6. How do you preserve per-aggregate ordering with an outbox?</summary>

Use the aggregate id as the Kafka key so all its events land in one partition, publish each aggregate's rows in commit order, and avoid concurrent relays publishing the same aggregate's rows: use a single active relay, partition relay work by aggregate, or use CDC, which follows commit order. Include an aggregate version in events so consumers can detect anything out of order.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Notifications for some captured payments are never sent. The code publishes to Kafka after the DB commit.</summary>

Crashes, deploys or Kafka errors between the commit and the send lose events, and fire-and-forget sends may fail silently after the method returns. Introduce an outbox written in the capture transaction, a relay (polling or Debezium) that publishes with acknowledgements, idempotent notification consumers, and an alert on the age of the oldest unpublished outbox row. Backfill missing events from the payments table for the affected period.
</details>

<details>
<summary>Scenario B: After introducing Debezium, the PostgreSQL primary ran out of disk during a weekend.</summary>

The Debezium connector stopped (or lagged) and its replication slot kept retaining WAL. Restore the connector or drop the slot (after assessing the event backlog). Prevent it with alerts on slot lag and retained WAL size, `max_slot_wal_keep_size` as a cap, connector health monitoring, and runbooks.
</details>

## What an SDE-2 should know

- The dual-write problem and why naive fixes fail.
- The transactional outbox: schema, same-transaction write, at-least-once publishing.
- Polling vs CDC relays, ordering pitfalls and operational risks (replication slots).
- Outbox vs raw CDC as a public contract.
- The inbox pattern and consumer idempotency.
- Cleanup and monitoring (outbox age, slot lag).

## Quick revision summary

- Dual write = DB + broker without atomicity → lost or phantom events.
- Outbox: business change + outbox row in one local transaction. Relay publishes. At-least-once.
- Polling: simple, latency, watch ordering and concurrent relays. Avoid high-water marks on sequence ids.
- CDC (Debezium): commit order, low latency, watch replication slot WAL retention.
- Outbox decouples event schema from tables.
- Inbox: dedupe by event id in the consumer's transaction.

## Sources

- microservices.io, Transactional outbox: https://microservices.io/patterns/data/transactional-outbox.html
- microservices.io, Polling publisher: https://microservices.io/patterns/data/polling-publisher.html
- microservices.io, Transaction log tailing: https://microservices.io/patterns/data/transaction-log-tailing.html
- Debezium documentation, Outbox event router: https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html
- Debezium blog, "Reliable Microservices Data Exchange With the Outbox Pattern": https://debezium.io/blog/2019/02/19/reliable-microservices-data-exchange-with-the-outbox-pattern/
- Debezium documentation, PostgreSQL connector (replication slots, WAL retention): https://debezium.io/documentation/reference/stable/connectors/postgresql.html
- PostgreSQL documentation, Logical decoding: https://www.postgresql.org/docs/current/logicaldecoding.html
- PostgreSQL documentation, `max_slot_wal_keep_size`: https://www.postgresql.org/docs/current/runtime-config-replication.html
