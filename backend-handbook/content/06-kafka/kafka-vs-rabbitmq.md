# Kafka vs RabbitMQ

**Priority: Must know.** "Why Kafka and not RabbitMQ (or SQS)?" is common, especially when Kafka is on your CV. A good answer compares the **models** (log vs queue), not slogans, and maps them to requirements: replay, fan-out, ordering, routing, per-message acknowledgement, delayed delivery and operational cost.

## The fundamental difference

| | Kafka | RabbitMQ (classic and quorum queues) |
|---|---|---|
| Model | **Distributed log.** Messages are appended and retained. Consumers track their own position | **Message broker with queues.** Messages are routed into queues and **removed when acknowledged** |
| Consumption | **Pull**: consumers fetch batches by offset | **Push** to consumers (with prefetch limits), pull also possible |
| Who tracks progress | The consumer group (offsets) | The broker, per message (acked, unacked, redelivered) |
| Replay | Yes: reset offsets, reprocess history within retention | Not for ordinary queues (consumed messages are gone). **RabbitMQ Streams** (3.9+) add log semantics |
| Multiple consumers of the same data | Many independent consumer groups read the same topic | Fan-out via exchanges to one queue per consumer |
| Scaling consumers | Up to the number of partitions per group | Competing consumers on a queue, effectively unlimited |
| Ordering | Per partition | Per queue, but competing consumers and redeliveries break it in practice. Single active consumer restores it |
| Routing | By topic and partition key. Logic lives in producers and consumers | **Rich routing** in the broker: direct, topic (wildcards), fanout, headers exchanges, bindings |
| Per-message features | Limited (no per-message TTL, priority or delay natively) | Per-message TTL, priorities, dead-letter exchanges, delayed messages (plugin), per-message ack/nack/requeue |
| Throughput | Very high (sequential I/O, batching) | High, lower than Kafka at extreme volumes |
| Retention | Time or size based, or compacted. Days to forever | Until consumed (plus optional TTL and limits) |
| Replication | Partition replicas with ISR | Quorum queues (Raft), streams |
| Protocol | Kafka binary protocol | AMQP 0-9-1 (plus AMQP 1.0, MQTT, STOMP) |

## How RabbitMQ works, briefly

```mermaid
flowchart LR
    P[Producer] -->|publish with routing key| X{Exchange}
    X -->|binding: payment.captured| Q1[(Queue: ledger)]
    X -->|binding: payment.*| Q2[(Queue: notifications)]
    X -->|binding: #| Q3[(Queue: audit)]
    Q1 --> C1[Consumer A]
    Q1 --> C2[Consumer B<br/>competing consumers]
    Q2 --> C3[Consumer C]
```

- Producers publish to an **exchange** with a routing key. **Bindings** route copies of the message into queues.
- Consumers receive messages from a queue up to their **prefetch** (QoS) limit and **ack** each one. Unacked messages are redelivered if the consumer's channel or connection closes. `nack`/`reject` can requeue or dead-letter.
- **Dead-letter exchanges (DLX)** receive rejected or expired messages, which supports retry-with-delay patterns via TTL queues.
- **Quorum queues** (Raft-replicated) are the recommended durable, highly available queue type. Classic mirrored queues are deprecated and removed in RabbitMQ 4.0.
- **Publisher confirms** give at-least-once publishing. Consumers ack after processing for at-least-once consumption.

Delivery is at-least-once in both systems with the right configuration. Consumers must be idempotent either way.

## Choosing

| Requirement | Better fit | Why |
|---|---|---|
| Event streaming, many independent consumers, replay, audit history | **Kafka** | Retained log, consumer groups, offset reset |
| Very high throughput (hundreds of thousands to millions of msgs/s), CDC pipelines, stream processing | **Kafka** | Sequential I/O, batching, Kafka Streams and Connect ecosystem |
| Per-key ordering at scale | **Kafka** | Partitioned ordering with parallelism |
| Task or work queues with per-message ack, retries and visibility of individual jobs | **RabbitMQ** (or SQS) | Per-message state, competing consumers |
| Complex routing (wildcards, headers, per-consumer filters) | **RabbitMQ** | Exchanges and bindings |
| Delayed messages, priorities, per-message TTL | **RabbitMQ** | Native or plugin support |
| Request-reply (RPC over messaging) | RabbitMQ | Reply queues and correlation ids are idiomatic |
| Low operational overhead in AWS | **SQS/SNS** | Fully managed, no capacity planning |
| Long-term event store or event sourcing | Kafka (with care) or a database | Retention and compaction |

Kafka 4.0 introduced **Queues for Kafka** (KIP-932, share groups) as early access, adding queue-like consumption with per-record acknowledgement on top of topics. It's not production-ready in 4.0. **Verify** its status before considering it.

## Amazon SQS and SNS in one table

| | SQS Standard | SQS FIFO | SNS |
|---|---|---|---|
| Delivery | At-least-once | Exactly-once processing within a 5-minute deduplication window | Push fan-out to subscribers (SQS, Lambda, HTTP) |
| Ordering | Best effort | **Per message group id** | — |
| Throughput | Nearly unlimited | Limited per API action (high-throughput mode raises it) | High |
| Key mechanism | **Visibility timeout**: a received message is hidden until deleted, and reappears if not deleted in time | Same, plus message group ordering and deduplication ids | Topics and subscriptions |
| Replay | No | No | No |

Common AWS pattern: SNS topic → multiple SQS queues (fan-out), each consumed by a service. It's comparable to a Kafka topic with several consumer groups, without replay.

## Real-world backend examples

- **Payment events platform on Kafka:** many consumers (ledger, notifications, fraud, analytics, search), replay for rebuilding projections, CDC from databases, and Kafka Streams for real-time aggregation.
- **Document generation jobs on RabbitMQ:** "generate invoice PDF" tasks with priorities and per-job retries, where jobs are independent and replay is irrelevant.
- **Webhook delivery:** either RabbitMQ with delayed retries via DLX and TTL queues, or Kafka retry topics. RabbitMQ's per-message features make delays simpler.
- **Mixed estates:** many companies run Kafka for event streaming and RabbitMQ or SQS for task queues.

## Common mistakes and misconceptions

- **"Kafka is a queue."** It's a log. Queue-like behaviour comes from consumer groups.
- **"RabbitMQ can't scale."** It handles high throughput. Kafka is built for much larger sustained volumes and retention.
- **"Kafka guarantees exactly-once, RabbitMQ doesn't."** Both deliver at-least-once in practice. Kafka's exactly-once applies only to Kafka-to-Kafka processing.
- **Using Kafka for per-job workflows** that need priorities, delays and per-message retries, then reinventing them badly.
- **Using RabbitMQ as an event store** for replay.

## Interview questions

<details>
<summary>1. What's the core difference between Kafka and RabbitMQ?</summary>

Kafka is a distributed append-only log: messages are retained regardless of consumption, consumers pull by offset, and many independent consumer groups can read and replay the same data. RabbitMQ is a broker that routes messages through exchanges into queues and deletes them once acknowledged, pushing to competing consumers with per-message acknowledgement, rich routing and features like TTL, priorities and dead-letter exchanges.
</details>

<details>
<summary>2. When would you choose RabbitMQ over Kafka?</summary>

For task queues where each message is an independent job that needs per-message acknowledgement, retries, priorities or delays, for complex routing via exchanges and bindings, for request-reply messaging, and where retention and replay aren't needed. Also when throughput is moderate and the team values its simpler per-message semantics.
</details>

<details>
<summary>3. When would you choose Kafka?</summary>

For event streaming with many independent consumers, when you need replay (rebuilding projections, reprocessing after bugs), very high sustained throughput, per-key ordering with parallelism, CDC and integration pipelines (Kafka Connect), and stream processing (Kafka Streams).
</details>

<details>
<summary>4. How do ordering guarantees compare?</summary>

Kafka orders per partition, so per-key ordering is preserved while scaling across partitions. RabbitMQ preserves order within a queue for a single consumer, but competing consumers, prefetch and redeliveries interleave messages, so strict ordering requires a single active consumer per queue, which limits parallelism. Sharding messages across queues by key recovers per-key ordering.
</details>

<details>
<summary>5. How does SQS compare to Kafka?</summary>

SQS is a fully managed queue: at-least-once delivery with visibility timeouts in standard queues, ordering per message group and deduplication in FIFO queues, and no replay. Kafka offers retention, replay, consumer groups and higher-level streaming tools, at the cost of running (or paying for) a cluster. SNS plus SQS gives fan-out similar to multiple consumer groups, without replay.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The team must pick a broker for (1) payment events consumed by ledger, analytics and notifications and (2) a task queue for generating PDF invoices.</summary>

Payment events: Kafka. Several independent consumers, replay for new consumers and recovery, per-payment ordering by key, and high throughput. Invoice tasks: either works. RabbitMQ (or Kafka with a consumer group) suits work queues with per-message acknowledgement, priorities and competing consumers; if Kafka is already run well, a separate topic avoids operating a second system. Operational familiarity often decides the second case.
</details>

<details>
<summary>Scenario B: A consumer needs per-message delayed retries (retry this one message in 10 minutes) without blocking others.</summary>

RabbitMQ supports this naturally with per-message TTL plus dead-letter exchanges, or the delayed message plugin. Kafka has no per-message delay; use retry topics with fixed delays per tier (Spring Kafka `@RetryableTopic`), where each retry consumer pauses until the record is due. That gives delays per tier, not arbitrary per-message delays, and breaks per-key ordering.
</details>

## What an SDE-2 should know

- Log vs queue models and their consequences: replay, fan-out, consumer scaling, ordering.
- RabbitMQ's exchanges, bindings, acks, prefetch, DLX and quorum queues.
- A requirement-driven decision table, including SQS/SNS.
- That both are at-least-once in practice, so consumers must be idempotent.

## Quick revision summary

- Kafka: retained, partitioned log, pull, offsets per group, replay, huge throughput, per-partition order.
- RabbitMQ: exchanges route to queues, push with prefetch, ack deletes, rich routing, TTL, priorities, DLX, quorum queues.
- Kafka for event streaming, many consumers, replay, CDC. RabbitMQ or SQS for job queues and routing-heavy workflows.
- SQS FIFO: per-group ordering, 5-minute dedupe. Standard: at-least-once, best-effort order.
- Idempotent consumers in all of them.

## Sources

- Apache Kafka documentation, Introduction and design: https://kafka.apache.org/documentation/#introduction
- RabbitMQ documentation, AMQP 0-9-1 model explained (exchanges, bindings, queues): https://www.rabbitmq.com/tutorials/amqp-concepts
- RabbitMQ documentation, Consumer acknowledgements and publisher confirms: https://www.rabbitmq.com/docs/confirms
- RabbitMQ documentation, Quorum queues: https://www.rabbitmq.com/docs/quorum-queues
- RabbitMQ documentation, Streams: https://www.rabbitmq.com/docs/streams
- RabbitMQ documentation, Dead letter exchanges: https://www.rabbitmq.com/docs/dlx
- KIP-932, Queues for Kafka: https://cwiki.apache.org/confluence/display/KAFKA/KIP-932%3A+Queues+for+Kafka
- Amazon SQS Developer Guide, Standard and FIFO queues: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-queue-types.html
- Amazon SQS Developer Guide, Visibility timeout: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html
