# Synchronous vs Asynchronous Communication

**Priority: Must know.** The choice between calling a service and publishing a message shapes availability, latency, consistency and operational complexity. It is the entry point to Kafka, Saga, and outbox discussions, so the vocabulary here is reused throughout the handbook.

## Terminology first

The word "async" is overloaded. Separate three ideas:

| Concept | Question it answers | Example |
|---|---|---|
| **Blocking vs non-blocking** | Does the *thread* wait for the I/O to complete? | `RestTemplate` blocks the thread. `WebClient` and NIO do not |
| **Synchronous vs asynchronous (call style)** | Does the *caller* wait for the result before continuing its logical flow? | `CompletableFuture` lets the caller continue, even if a thread blocks elsewhere |
| **Synchronous vs asynchronous (communication)** | Must the *receiver* be available and respond *now*? | HTTP request/response vs publishing to a queue |

This chapter is mostly about the third meaning: **inter-service communication style**. The first two are programming-model concerns (see [CompletableFuture](../02-java-jvm/completable-future.md) and [Virtual Threads](../02-java-jvm/virtual-threads.md)). An async *API* can still be implemented with blocking threads, and a sync *API* can use non-blocking I/O internally. Do not conflate them in interviews.

## Synchronous communication

The caller sends a request and **waits for the response** before continuing. Typical protocols: HTTP/REST, gRPC unary calls.

```mermaid
sequenceDiagram
    participant O as Order service
    participant P as Payment service
    participant I as Inventory service
    O->>P: POST /payments (waits)
    P-->>O: 201 Authorized
    O->>I: POST /reservations (waits)
    I-->>O: 201 Reserved
    O-->>O: Confirm order
```

Properties:

- **Temporal coupling:** both services must be up at the same time.
- **Simple mental model:** straightforward control flow, errors propagate as exceptions or status codes, easy to debug with a stack trace or trace.
- **Immediate feedback:** the caller knows the outcome now.
- **Latency adds up:** end-to-end latency is the sum of the chain. Tail latency worsens with depth.
- **Availability multiplies:** if a request needs three services each at 99.9%, the best case is about 99.7% (0.999 x 0.999 x 0.999 is roughly 0.997), before counting network and your own service.
- **Failure propagates:** a slow dependency holds your threads (see [Request Path](request-path.md)).

Use when the caller genuinely needs the answer to proceed: authorisation of a card before showing "payment successful", reading a balance, validating a coupon, fetching a user profile.

## Asynchronous communication

The sender hands a message to an intermediary (a broker or queue) or returns early, and **does not wait for the work to finish**. Processing happens later, possibly elsewhere.

```mermaid
sequenceDiagram
    participant O as Order service
    participant K as Kafka
    participant L as Ledger service
    participant N as Notification service
    O->>K: Publish OrderPaid event
    O-->>O: Return to caller immediately
    K->>L: Deliver event
    K->>N: Deliver event
    L-->>L: Post ledger entries
    N-->>N: Send email / push
```

Properties:

- **Temporal decoupling:** the producer succeeds even if consumers are down, because the broker buffers messages.
- **Load levelling:** a queue absorbs bursts, and consumers drain at their own pace.
- **Fan-out:** many consumers can react to one event without the producer knowing them.
- **Eventual consistency:** state across services converges later, not atomically.
- **Harder reasoning:** no stack trace spans services, ordering, duplicates and retries become your concern.
- **Delivery semantics:** at-most-once, at-least-once, exactly-once (see [Offsets and Delivery Semantics](../06-kafka/offsets-delivery.md)). The practical default is at-least-once, so **consumers must be idempotent**.
- **Operational cost:** a broker to run, monitor lag, handle poison messages and dead-letter queues.

### Asynchrony patterns

| Pattern | Description | Typical tech | Use case |
|---|---|---|---|
| Fire and forget | Publish and move on | Kafka, SQS, RabbitMQ | Audit logs, analytics |
| Command message | Ask one specific service to do something | Queue | "Send this email" |
| Event notification | Announce that something happened, payload minimal | Kafka topic | Triggers in other services, which query back for details |
| Event-carried state transfer | Event contains the data consumers need | Kafka | Consumers keep local read models and avoid calling back |
| Request-reply over messaging | Reply on a correlation-id'd reply queue | RabbitMQ RPC, Kafka request/reply | Rare. Usually sync HTTP is simpler |
| Async over HTTP | `202 Accepted` and poll or webhook | REST | Long-running jobs, partner integrations |
| Streaming | Server push over a long-lived connection | SSE, WebSocket, gRPC streaming | Live updates, dashboards |

### Polling, webhooks, SSE and WebSockets

| Mechanism | Direction | Notes |
|---|---|---|
| Polling | Client pulls repeatedly | Simple but wasteful. Use backoff and `ETag` |
| Long polling | Client pulls, server holds until data | Fewer wasted calls, holds a connection |
| Webhook | Server calls the client's URL | Needs receiver auth (signatures), retries, idempotent handling |
| SSE | Server to client stream over HTTP | One-way, auto-reconnect, easy |
| WebSocket | Full duplex | Stateful connections complicate scaling |

## Choosing between them

| Question | Leans synchronous | Leans asynchronous |
|---|---|---|
| Does the caller need the result to proceed? | Yes | No |
| Is the work quick and bounded? | Yes | Slow, variable, or retry-heavy |
| Must it succeed or fail atomically for the user now? | Yes | Eventual consistency is acceptable |
| Is the downstream often unavailable or rate limited? | No | Yes, buffering helps |
| Many consumers need the same fact? | No | Yes, pub/sub |
| Traffic bursty compared to processing capacity? | No | Yes, load levelling |
| Is strong ordering or immediate consistency crucial? | Yes | Possible with partitioning, but harder |

Most real flows are **hybrid**. A checkout does a synchronous card authorisation (the user needs the answer) and then publishes events for fulfilment, ledger posting, receipts and analytics.

```mermaid
flowchart LR
    U[User] -->|sync| API[Checkout API]
    API -->|sync, timeout 3s| PSP[Card network]
    API -->|local transaction:<br/>order + outbox row| DB[(DB)]
    DB -.->|relay| K[Kafka: order-paid]
    K --> L[Ledger]
    K --> N[Notifications]
    K --> F[Fulfilment]
```

The dual-write problem (updating the DB and publishing to Kafka atomically) is solved with the transactional outbox. See [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md).

## Spring Boot examples

Synchronous call with timeouts and a fallback decision:

```java
@Service
class FraudClient {
    private final RestClient client;
    FraudClient(RestClient fraudRestClient) { this.client = fraudRestClient; }

    FraudDecision check(PaymentRequest req) {
        try {
            return client.post().uri("/v1/checks").body(req)
                    .retrieve().body(FraudDecision.class);
        } catch (RestClientException e) {
            // Decide deliberately: fail closed (reject) or degrade (manual review)
            return FraudDecision.manualReview();
        }
    }
}
```

Asynchronous event publishing (outbox row written in the same transaction, relay publishes later):

```java
@Transactional
public Order pay(PayCommand cmd) {
    Order order = orders.save(Order.paid(cmd));
    outbox.save(OutboxEvent.of("order-paid", order.getId(), toJson(order)));
    return order;   // Kafka publish happens after commit via the relay
}
```

Consuming with an idempotent handler:

```java
@KafkaListener(topics = "order-paid", groupId = "ledger")
void onOrderPaid(OrderPaid event) {
    if (processed.existsById(event.eventId())) return;   // duplicate delivery
    ledger.post(event);
    processed.save(new ProcessedEvent(event.eventId()));  // same transaction as the ledger write
}
```

Local asynchrony inside a service, a different concern:

```java
CompletableFuture<Risk> risk = CompletableFuture.supplyAsync(() -> riskClient.score(req), ioExecutor);
CompletableFuture<Limits> limits = CompletableFuture.supplyAsync(() -> limitsClient.get(req), ioExecutor);
Decision d = risk.thenCombine(limits, Decision::of).orTimeout(2, TimeUnit.SECONDS).join();
```

This parallelises two synchronous remote calls. The communication with both services is still synchronous request/response.

## Failure scenarios and edge cases

| Scenario | Sync impact | Async impact | Mitigation |
|---|---|---|---|
| Downstream is down | Request fails or hangs | Messages accumulate in the broker | Sync: timeout, circuit breaker, fallback. Async: monitor lag, alert |
| Slow downstream | Threads exhausted, cascading failure | Consumer lag grows | Bulkheads, backpressure, scaling consumers |
| Duplicate delivery | Client retries can duplicate | At-least-once duplicates | Idempotency keys and idempotent consumers |
| Message loss | Not applicable | Producer failure before ack, or misconfigured durability | Acks, replication, outbox |
| Out-of-order events | Rare | Possible across partitions or retries | Partition by key, version numbers, tolerate reordering |
| Poison message | Not applicable | Consumer fails repeatedly, blocks the partition | DLQ, bounded retries, skip with alert |
| Timeout with unknown outcome | Caller unsure whether it ran | Fewer, but ack timeouts possible | Idempotency, reconciliation, status endpoints |
| Eventual consistency visible to users | None | User sees stale data momentarily | Read-your-writes strategies, UI states ("pending"), versioned reads |
| Broker outage | Not applicable | Producers fail or buffer | Outbox decouples the business transaction from broker availability |
| Dual write inconsistency | Not applicable | DB committed, event never published | Transactional outbox, CDC |

## Performance and scalability considerations

- **Latency vs throughput:** async trades per-request latency visibility for throughput and resilience. A queue adds delay but lets you scale consumers independently.
- **Backpressure:** unbounded queues hide overload until memory or disk runs out. Bound them and monitor lag and age of the oldest message, not just depth.
- **Batching:** async pipelines allow batching (Kafka producers, bulk DB writes), improving efficiency.
- **Connection and thread cost:** sync fan-out to N services holds a thread for the sum of calls unless you parallelise. Virtual threads or reactive clients reduce the cost of waiting.
- **Fan-out amplification:** one sync request that triggers 10 downstream calls multiplies load. Async events can multiply too, so size consumers accordingly.

## Trade-offs and alternatives

| Aspect | Synchronous | Asynchronous |
|---|---|---|
| Coupling | Temporal and often schema | Schema (event contracts), not temporal |
| Consistency | Easier to keep immediate | Eventual |
| Debuggability | Simple traces | Requires correlation ids, tracing across messages |
| Failure handling | Timeouts, retries, circuit breakers | Retries, DLQ, idempotency, replay |
| Throughput under burst | Limited by slowest hop | Buffered |
| Operational burden | Lower | Broker operations, lag monitoring |
| User experience | Immediate result | "Processing..." states, notifications |

Orchestration vs choreography (who coordinates a multi-step async workflow) is covered in [Distributed Transactions: 2PC and Saga](../07-distributed-systems/distributed-transactions.md).

## Common mistakes and misconceptions

- **"Async is always better for scalability."** It trades complexity and consistency for decoupling. Use it where the business tolerates eventual consistency.
- **"Async means non-blocking."** Different axes.
- **"Using Kafka makes the system loosely coupled."** Shared event schemas and implicit ordering assumptions still couple teams.
- **Synchronous call chains five services deep** with no timeouts or fallbacks.
- **Publishing to Kafka inside a DB transaction method and assuming atomicity.** If the commit fails after publishing, or publishing fails after commit, state diverges.
- **Assuming exactly-once delivery** instead of designing idempotent consumers.
- **Using a queue as a database or a log of record without retention planning.**
- **Request-reply over Kafka for everything,** reinventing HTTP with extra latency.
- **No visibility into lag or oldest message age.**

## Interview questions

<details>
<summary>1. When would you choose asynchronous communication over synchronous calls?</summary>

When the caller does not need the result to continue, the work is slow, bursty, or depends on an unreliable downstream, several consumers need the same event, or you want to absorb load spikes. In exchange you accept eventual consistency, delivery semantics to handle (duplicates, ordering), and the operational cost of a broker. I would still keep synchronous calls where the user needs the answer immediately, such as card authorisation.
</details>

<details>
<summary>2. What is temporal coupling and how does asynchronous messaging reduce it?</summary>

Temporal coupling means services must be available at the same moment to complete a flow. With a durable broker between them, the producer can publish while the consumer is down, and the consumer processes when it recovers. Coupling moves from "available now" to "agree on message contracts".
</details>

<details>
<summary>3. Why does serial synchronous calling reduce availability?</summary>

A request that requires every dependency to succeed has availability roughly equal to the product of the dependencies' availabilities, so three 99.9% services give about 99.7% in the best case. Latency also adds up and tail latency worsens. Mitigations: reduce chain depth, parallelise independent calls, make non-critical calls optional (graceful degradation), cache, or make some steps asynchronous.
</details>

<details>
<summary>4. How do you make a database write and a Kafka publish consistent?</summary>

You cannot make two independent systems commit atomically without a distributed transaction. Use the transactional outbox: write the business change and an outbox record in the same local transaction, then a relay (poller or CDC such as Debezium) publishes the outbox rows. Consumers deduplicate because delivery is at-least-once. See [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md).
</details>

<details>
<summary>5. Is CompletableFuture asynchronous communication?</summary>

No. It is an asynchronous programming model inside a process. If the future wraps a blocking HTTP call, the remote communication is still synchronous request/response, and a thread from the executor is blocked. It helps parallelise calls and avoid blocking the request thread, but it does not give the temporal decoupling or buffering that a broker does.
</details>

<details>
<summary>6. How do you give users feedback for an asynchronous operation?</summary>

Return `202 Accepted` with an operation or resource id and status URL. Show a "processing" state in the UI, then update through polling, SSE, WebSocket or push notification when the operation completes. The status resource should expose clear terminal states and failure reasons, and the whole flow should be idempotent.
</details>

<details>
<summary>7. What can go wrong with event-driven designs in production?</summary>

Consumer lag, poison messages blocking a partition, duplicates, out-of-order processing, schema evolution breaking consumers, silent data loss from misconfigured producers, dual-write inconsistency, retry storms, and weak observability. Counter with idempotent consumers, DLQs, schema registry and compatibility rules, outbox, partition keys that preserve needed ordering, and metrics on lag and oldest message age with tracing across messages.
</details>

<details>
<summary>8. Event notification vs event-carried state transfer?</summary>

A notification event says "order 42 changed" and consumers call back for details, so the producer stays authoritative but consumers are coupled to its availability at read time. Event-carried state transfer includes the data consumers need, so they can maintain their own copy and avoid callbacks, at the cost of larger events, schema coupling, data duplication and eventual consistency.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Checkout calls payment, inventory, loyalty and email services synchronously. p99 is 4 s and any failure fails the checkout. Redesign.</summary>

Identify what the user must know immediately: payment authorisation and stock reservation. Keep those synchronous with timeouts and circuit breakers, parallelise independent calls if possible. Move loyalty points and email to events published after the order commits (using an outbox). Treat loyalty failure as non-fatal. Result: lower latency, fewer failure points on the critical path, and retries for non-critical steps happen in consumers with a DLQ.
</details>

<details>
<summary>Scenario B: A consumer of "payment-captured" events crashed mid-processing and on restart some events were processed twice, double-crediting merchant balances. What do you do?</summary>

Delivery was at-least-once, which is the normal Kafka behaviour when offsets are committed after processing. Make processing idempotent: record processed event ids (or use natural idempotency such as upserting by payment id) in the *same database transaction* as the balance update, protected by a unique constraint. Reconcile past duplicates by comparing ledger entries to source events and correct with compensating entries. See [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md).
</details>

<details>
<summary>Scenario C: Your partner's webhook endpoint is down for two hours. What should your webhook sender do?</summary>

Retry with exponential backoff and jitter over a bounded period (hours to days), persist pending deliveries so restarts do not lose them, sign each payload and include an event id so the receiver can deduplicate, offer an event replay or list API so the partner can backfill, disable or alert on endpoints that keep failing, and expose delivery status in a dashboard. Document that delivery is at-least-once and unordered.
</details>

## What an SDE-2 should know

- The distinct meanings of blocking, async programming, and async communication.
- The trade-offs of temporal coupling, availability maths, latency adds, and eventual consistency.
- Common async patterns and when to choose them, including `202` flows and webhooks.
- At-least-once delivery means idempotent consumers, and how the outbox solves dual writes.
- Hybrid designs: sync for what the user needs now, async for the rest.

## Quick revision summary

- Sync = caller waits, temporally coupled, simple, availability multiplies. Async = decoupled in time, buffered, eventually consistent, needs idempotency.
- Blocking/non-blocking and `CompletableFuture` are programming-model topics, not communication style.
- Use sync for answers needed now, async for fan-out, slow work and burst absorption.
- Outbox beats dual writes. Monitor lag and oldest-message age.
- `202` plus status resource or webhook for long-running operations.

## Sources

- Martin Fowler, "What do you mean by Event-Driven?": https://martinfowler.com/articles/201701-event-driven.html
- Microsoft Azure Architecture Center, Asynchronous messaging options: https://learn.microsoft.com/en-us/azure/architecture/guide/technology-choices/messaging
- microservices.io, Transactional outbox pattern: https://microservices.io/patterns/data/transactional-outbox.html
- Apache Kafka documentation, delivery semantics: https://kafka.apache.org/documentation/#semantics
- Google SRE Book, "Addressing Cascading Failures": https://sre.google/sre-book/addressing-cascading-failures/
- Spring Framework reference, REST clients (`RestClient`, `WebClient`): https://docs.spring.io/spring-framework/reference/integration/rest-clients.html
- RFC 9110, `202 Accepted`: https://www.rfc-editor.org/rfc/rfc9110
