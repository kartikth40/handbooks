# Distributed Transactions: 2PC and Saga

**Priority: Must know.** "How do you keep data consistent across microservices?" is one of the most common SDE-2 design questions. You should explain why a local ACID transaction doesn't stretch across services, how two-phase commit works and why it's rarely used between microservices, and how to design a Saga with compensations, including orchestration vs choreography, the isolation problem, and failure handling. Payments are the classic example.

## The problem

```mermaid
flowchart LR
    O[Order service<br/>orders DB] --> P[Payment service<br/>payments DB]
    P --> I[Inventory service<br/>inventory DB]
    I --> S[Shipping service<br/>shipping DB]
```

Placing an order must create the order, charge the customer, reserve stock and schedule shipping. Each service owns its database (database-per-service), so there's no single transaction across them. If inventory reservation fails after the charge succeeded, the system is inconsistent unless something undoes or completes the remaining steps.

Options:

1. **Distributed (atomic) commit**: 2PC or XA, making all participants commit or abort together.
2. **Saga**: a sequence of local transactions with compensating actions, giving eventual consistency.
3. **Avoid the need**: redesign boundaries so the invariant lives in one service and one database.

Option 3 is often the best and is under-used: if two pieces of data must change atomically, ask whether they belong to the same service.

## Two-phase commit (2PC)

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant A as Participant A (orders DB)
    participant B as Participant B (payments DB)
    Note over C,B: Phase 1: prepare (voting)
    C->>A: PREPARE
    C->>B: PREPARE
    A->>A: write changes + prepare record durably, hold locks
    B->>B: write changes + prepare record durably, hold locks
    A-->>C: YES (I can commit and will not change my mind)
    B-->>C: YES
    Note over C,B: Phase 2: commit
    C->>C: write COMMIT decision durably
    C->>A: COMMIT
    C->>B: COMMIT
    A-->>C: ACK
    B-->>C: ACK
```

1. **Prepare:** the coordinator asks each participant to prepare. A participant that votes YES has made the changes durable and **promises** it can commit. It holds its locks and can't unilaterally abort afterwards.
2. **Decision:** if all vote YES, the coordinator durably records COMMIT and tells everyone to commit. If any votes NO or times out, it records ABORT and tells everyone to roll back.

Standards and implementations: X/Open **XA** (JTA in Java, `JtaTransactionManager` with Atomikos or Narayana), PostgreSQL's `PREPARE TRANSACTION` (disabled by default with `max_prepared_transactions = 0`), MySQL XA. Internally, Kafka transactions and some distributed databases use 2PC-like protocols among their own nodes.

### Why 2PC is rarely used between microservices

- **Blocking:** if the coordinator crashes after participants voted YES but before they learned the decision, participants are **in doubt**: they must hold locks until the coordinator recovers. Rows stay locked, possibly for a long time.
- **Availability:** every participant must be up for any transaction to commit. Availability multiplies (see [Sync vs Async](../01-fundamentals/sync-vs-async.md)).
- **Latency and lock duration:** multiple round trips with locks held across network calls.
- **Technology support:** many systems don't support XA (most NoSQL stores, Kafka as an XA resource, HTTP APIs, third-party PSPs).
- **Coupling:** all participants share fate and a coordinator.

**Three-phase commit (3PC)** adds a pre-commit phase to reduce blocking, but it assumes bounded network delays and isn't safe under network partitions. It's rarely used. Consensus-based commit (Paxos/Raft-replicated coordinators, as in Spanner) removes the single coordinator failure point inside a database system.

2PC is appropriate **inside** a single distributed database (Spanner, CockroachDB, Vitess) where the system manages it, not across independently owned services.

## Saga

A **saga** (Garcia-Molina and Salem, 1987) splits a business transaction into a sequence of **local transactions** T1, T2, ..., Tn. Each local transaction commits in its own service and publishes an event or reply that triggers the next step. If a step fails, the saga runs **compensating transactions** C(k−1), ..., C1 to semantically undo the completed steps.

```mermaid
sequenceDiagram
    participant O as Order
    participant P as Payment
    participant I as Inventory
    O->>O: T1: create order (PENDING)
    O->>P: authorize payment
    P->>P: T2: authorize (hold funds)
    P-->>O: authorized
    O->>I: reserve stock
    I->>I: T3: reserve fails (out of stock)
    I-->>O: reservation failed
    O->>P: compensate: void authorization
    P->>P: C2: void / release hold
    O->>O: C1: mark order CANCELLED
```

### Compensations are semantic, not rollbacks

The original transaction committed, and others may have seen its effects. Compensation is a **new business action** that counteracts it:

| Step | Compensation |
|---|---|
| Authorize card payment | **Void** the authorization (release the hold) |
| Capture payment | **Refund** (can't "un-capture" after settlement) |
| Reserve inventory | Release reservation |
| Send confirmation email | Send correction email (some actions can't truly be undone) |
| Credit loyalty points | Debit points (if not already spent, otherwise handle the exception) |

### Step types

- **Compensatable transactions:** can be undone by a compensation (authorize → void, reserve → release).
- **Pivot transaction:** the point of no return. After it succeeds the saga must complete (for example, capture or ship).
- **Retriable transactions:** steps after the pivot that must eventually succeed, so they're retried until they do (idempotently).

Design rule: **order steps so that the hard-to-reverse actions come last**, ideally after all checks that can fail. In payments, *authorize* early (reversible via void), and *capture* only after inventory is reserved and the order is confirmed.

### Choreography vs orchestration

**Choreography:** services react to each other's events. No central controller.

```mermaid
flowchart LR
    O[Order: OrderCreated] -->|event| P[Payment: authorizes → PaymentAuthorized]
    P -->|event| I[Inventory: reserves → StockReserved / StockFailed]
    I -->|StockFailed| P2[Payment: voids → PaymentVoided]
    P2 -->|event| O2[Order: cancels]
    I -->|StockReserved| O3[Order: confirms]
```

**Orchestration:** a central **orchestrator** (often in the service that owns the business process) tells participants what to do and tracks the saga's state.

```mermaid
flowchart TB
    OR[Order saga orchestrator<br/>persistent state machine]
    OR -->|1 authorize| P[Payment]
    OR -->|2 reserve| I[Inventory]
    OR -->|3 capture| P
    OR -->|4 schedule| S[Shipping]
    OR -.->|on failure: void / release| P & I
```

| | Choreography | Orchestration |
|---|---|---|
| Coupling | Services know each other's events | Participants know only commands from the orchestrator |
| Visibility | Flow is implicit, spread across services | Flow is explicit in one place (state machine) |
| Adding steps | Touches several services | Change the orchestrator |
| Risk | Cyclic dependencies, hard to reason about failures | Orchestrator becomes a central component (not a single point of failure if persistent and replicated) |
| Good for | Simple flows with 2–3 steps | Complex flows, many steps, timeouts, human tasks |

Tools: **Temporal** (durable workflow execution), Camunda / Zeebe (BPMN), AWS Step Functions, Axon (event sourcing and sagas), or a hand-built state machine persisted in the orchestrator's database.

### The isolation problem

Sagas are **ACD** without the I: intermediate states are visible to other transactions. Anomalies:

- **Dirty reads:** another flow sees an order as "paid" that's about to be cancelled.
- **Lost updates:** a compensation overwrites a change made by another saga in between.
- **Non-repeatable reads:** values change between saga steps.

Countermeasures (from Chris Richardson's catalogue):

| Countermeasure | How |
|---|---|
| **Semantic lock** | Mark records with a pending state (`APPROVAL_PENDING`, `RESERVED`), and other flows treat them accordingly (wait, reject or skip) |
| **Commutative updates** | Design operations so order doesn't matter (debit/credit amounts rather than setting balances) |
| **Pessimistic view** | Reorder steps to minimise business risk from dirty reads (do risky, reversible things first) |
| **Reread value** | Before updating, verify the value hasn't changed (optimistic check) |
| **Version file** | Record operations so they can be reordered correctly when they arrive out of order |
| **By value** | Choose the mechanism per request risk (high-value payments use 2PC-like or stricter flows) |

### Reliability requirements for sagas

1. **Each step's local transaction and its outgoing message must be atomic**, otherwise a crash leaves the saga stuck. Use the [transactional outbox](outbox-cdc.md).
2. **Messages are at-least-once**, so every step and compensation must be **idempotent** (see [Idempotency](idempotency.md)).
3. **Compensations must not fail permanently.** Retry them until they succeed. If they truly can't (refund rejected), escalate to a human queue.
4. **Timeouts:** a step that never replies must be detected (orchestrator timers), then retried or compensated. Beware: a timed-out step may still complete later, so the compensation must handle "the step actually succeeded".
5. **Persist saga state** so the orchestrator resumes after crashes.
6. **Observability:** correlation id across all steps, saga state visible in dashboards, alerts for stuck sagas.

## TCC: Try-Confirm-Cancel

A variant where each participant exposes three operations: **Try** (reserve resources tentatively), **Confirm** (make it final), **Cancel** (release the reservation). The coordinator calls Try on all, then Confirm on all if every Try succeeded, otherwise Cancel. It's a business-level two-phase protocol without database locks. Card payments naturally follow it: **authorize (try) → capture (confirm) or void (cancel)**. Reservations must expire if neither confirm nor cancel arrives.

## Real-world payments example: order checkout saga (orchestrated)

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> PAYMENT_AUTHORIZED: authorize ok
    PENDING --> CANCELLED: authorize declined
    PAYMENT_AUTHORIZED --> STOCK_RESERVED: reserve ok
    PAYMENT_AUTHORIZED --> VOIDING: reserve failed / timeout
    VOIDING --> CANCELLED: void ok (retried until success)
    STOCK_RESERVED --> CAPTURED: capture ok (pivot)
    STOCK_RESERVED --> RELEASING: capture failed (non-retriable)
    RELEASING --> VOIDING: stock released
    CAPTURED --> SHIPPING_SCHEDULED: schedule (retriable until success)
    SHIPPING_SCHEDULED --> [*]
    CANCELLED --> [*]
```

Implementation notes:

- The orchestrator stores the saga state and the current step in its database. Each transition writes the new state **and** the outgoing command to an outbox in one transaction.
- Commands carry the saga id and step as an **idempotency key** to participants (and to the PSP).
- Replies are processed idempotently: a reply for a step already completed is ignored.
- Timers (scheduled jobs or Temporal timers) detect missing replies. On timeout for "authorize", query the PSP for the payment status before deciding (the authorization may have succeeded).
- A reconciliation job compares saga states with PSP and inventory records daily.

## Failure scenarios and edge cases

| Scenario | Risk | Handling |
|---|---|---|
| Crash after local commit, before publishing the next command | Saga stuck | Outbox makes commit and publish atomic |
| Duplicate command delivery | Double charge or reservation | Idempotent participants keyed by saga id + step |
| Timeout but the step actually succeeded | Compensate something you didn't know happened, or leave it dangling | Query status before compensating. Compensations tolerate "already done" and "never happened" |
| Compensation fails (refund rejected) | Inconsistent state | Retry with backoff, then manual intervention queue |
| Concurrent sagas on the same entity | Lost updates, dirty reads | Semantic locks, version checks |
| 2PC coordinator crash after prepare | Locks held, participants blocked | Avoid 2PC across services. Use recovery logs if you must |
| Message reordering (reply arrives after timeout handling) | Conflicting transitions | Persisted state machine rejects invalid transitions |

## Trade-offs

| Approach | Consistency | Availability | Complexity | Use |
|---|---|---|---|---|
| Single service, local ACID transaction | Strong | High | Lowest | **When the invariant can live in one service** |
| 2PC / XA | Atomic | Low (blocking) | Medium (infrastructure) | Inside one distributed database. Rarely between services |
| Saga (orchestrated) | Eventual, with compensations | High | High (explicit) | Multi-service business processes |
| Saga (choreographed) | Eventual | High | High (implicit) | Short, simple flows |
| TCC | Eventual, reservation-based | High | Medium | Resources with natural reservations (payments, inventory, bookings) |

## Common mistakes and misconceptions

- **"Sagas give ACID across services."** They give eventual consistency without isolation.
- **Compensations that assume the forward step completed exactly once.**
- **Publishing saga events without the outbox.**
- **Long choreography chains** nobody can reason about.
- **Using 2PC across microservices** and discovering blocking in production.
- **Putting irreversible steps (capture, shipping, emails) early in the saga.**
- **Ignoring timeouts and "unknown outcome" states.**

## Interview questions

<details>
<summary>1. How does two-phase commit work, and what are its problems?</summary>

A coordinator asks every participant to prepare. Each one makes its changes durable, holds its locks, and votes yes (promising it can commit) or no. If all vote yes, the coordinator durably records commit and tells participants to commit, otherwise it tells them to abort. Problems: it's blocking (if the coordinator fails after prepare, participants hold locks in doubt until it recovers), it requires all participants to be available, it adds latency with locks held across round trips, and many technologies (NoSQL stores, brokers, HTTP APIs) don't support XA.
</details>

<details>
<summary>2. What is a Saga?</summary>

A way to implement a business transaction spanning services as a sequence of local transactions, each committed in its own service and triggering the next step through messages. If a step fails, previously completed steps are semantically undone by compensating transactions. It provides eventual consistency without distributed locks, but no isolation between concurrent sagas.
</details>

<details>
<summary>3. Choreography vs orchestration?</summary>

In choreography, services publish and react to events with no central controller, which suits short flows but spreads the process logic across services and makes it hard to follow and change. In orchestration, a central orchestrator, usually a persistent state machine, sends commands and handles replies, timeouts and compensations, making the flow explicit and easier to monitor at the cost of a central coordinating component.
</details>

<details>
<summary>4. What are compensating transactions, and what makes them hard?</summary>

Business operations that counteract a completed step, such as voiding an authorization, refunding a capture or releasing a reservation. They're hard because the original step committed and may have had visible effects, some actions can't truly be undone (emails, settled funds), compensations must be idempotent and retried until they succeed, and they must handle uncertainty: the forward step may or may not have happened if it timed out.
</details>

<details>
<summary>5. How do you handle the lack of isolation in Sagas?</summary>

With countermeasures: semantic locks (pending states that other flows respect), commutative updates, ordering steps so risky actions are reversible and come first, rereading values or using version checks before updates, and, for high-risk operations, stricter mechanisms. The system must also tolerate users seeing intermediate states, for example showing "processing".
</details>

<details>
<summary>6. How would you design a checkout spanning payment and inventory?</summary>

An orchestrated saga in the order service: create the order in a pending state, authorize the payment (reversible), reserve stock, then capture (pivot), then schedule shipping (retriable). Each transition persists state and the next command in an outbox, commands carry idempotency keys, participants are idempotent, timeouts trigger status queries before compensating (void the authorization, release stock), and a reconciliation job catches anything stuck.
</details>

<details>
<summary>7. What is TCC?</summary>

Try-Confirm-Cancel: participants first tentatively reserve resources (try), then the coordinator confirms all reservations if every try succeeded, or cancels them otherwise. Reservations expire if neither arrives. It's a business-level two-phase protocol without database locks, matching card payment authorize/capture/void naturally.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A customer was charged, but the order shows as failed.</summary>

The saga failed after capture without completing the forward path or refunding, or the order service missed the payment-succeeded reply, or a timeout treated an unknown outcome as failure. Reconcile with the PSP (source of truth for charges), then either complete the order or refund. Fix the design: capture only after the order can be fulfilled, query PSP status on timeouts, persist saga state transitions with an outbox, and run a reconciliation job comparing orders and PSP records.
</details>

<details>
<summary>Scenario B: The team proposes XA transactions between the order and payment databases to "keep it simple".</summary>

Point out that XA couples the services' availability, holds locks across network round trips, blocks on coordinator failure, and doesn't extend to the PSP or Kafka. If the data must change atomically, consider merging the boundary into one service. Otherwise use a saga with outbox and idempotent steps, accepting eventual consistency with clear intermediate states.
</details>

## What an SDE-2 should know

- Why local ACID doesn't span services, and "fix the boundary" as the first option.
- 2PC mechanics, blocking and why it isn't used across services.
- Sagas: local transactions, compensations, pivot and retriable steps, step ordering.
- Choreography vs orchestration trade-offs.
- Isolation anomalies and countermeasures.
- Reliability requirements: outbox, idempotency, timeouts, persisted state, reconciliation.
- TCC and its fit with card payments.

## Quick revision summary

- No cross-service ACID. First ask: should this be one service?
- 2PC: prepare (vote yes = durable promise + locks), then commit or abort. Blocking on coordinator failure. Fine inside a distributed DB, not between services.
- Saga: T1..Tn local transactions + compensations C. Eventual consistency, no isolation.
- Order: reversible steps first, pivot (capture), then retriable steps.
- Orchestration for complex flows. Choreography for simple ones.
- Outbox + idempotency + timeouts + reconciliation make sagas reliable.
- Card payments = TCC: authorize / capture / void.

## Sources

- Garcia-Molina and Salem, "Sagas" (SIGMOD 1987): https://www.cs.cornell.edu/andru/cs711/2002fa/reading/sagas.pdf
- microservices.io, Saga pattern: https://microservices.io/patterns/data/saga.html
- Chris Richardson, *Microservices Patterns*, chapter 4 "Managing transactions with sagas" (book).
- Microsoft Azure Architecture Center, Saga distributed transactions pattern: https://learn.microsoft.com/en-us/azure/architecture/reference-architectures/saga/saga
- Microsoft Azure Architecture Center, Compensating Transaction pattern: https://learn.microsoft.com/en-us/azure/architecture/patterns/compensating-transaction
- PostgreSQL documentation, `PREPARE TRANSACTION`: https://www.postgresql.org/docs/current/sql-prepare-transaction.html
- Temporal documentation, Sagas and durable execution: https://docs.temporal.io/
- Pat Helland, "Life beyond Distributed Transactions: an Apostate's Opinion": https://queue.acm.org/detail.cfm?id=3025012
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 9, "Atomic commit and two-phase commit" (book).
