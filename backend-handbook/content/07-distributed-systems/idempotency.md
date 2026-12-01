# Idempotency

**Priority: Must know.** In payments, idempotency is the difference between a retry and a double charge. Interviewers ask you to design an idempotent payment API end to end: key scope, storage, concurrent duplicates, request fingerprinting, what to return for retries, failures midway, TTLs, and propagating idempotency to downstream PSPs and consumers. HTTP method idempotency is in [REST, HTTP Methods and Status Codes](../01-fundamentals/rest-http.md), and consumer idempotency in [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md).

## What it means

An operation is **idempotent** if performing it multiple times has the same effect as performing it once: `f(f(x)) = f(x)`. For APIs: **repeating a request does not repeat its side effects**, and the client gets a consistent answer.

## Why it's unavoidable

In a distributed system you can't tell a lost request from a lost response.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Payment API
    participant P as PSP
    C->>S: POST /payments (charge 1999)
    S->>P: charge
    P-->>S: success
    S-->>C: 201 Created
    Note over C,S: response lost (timeout, network drop, client crash)
    C->>S: POST /payments (retry, same intent)
    Note over S: Without idempotency: charges again
```

Clients **must** retry to survive transient failures, and mobile networks, load balancers, gateways and HTTP libraries retry too. Message brokers redeliver. Without idempotency, every retry is a potential duplicate charge, refund, payout or email.

## Natural vs engineered idempotency

| Operation | Idempotent? | How |
|---|---|---|
| `GET`, `PUT` (full replace), `DELETE` | By HTTP semantics | Same effect when repeated |
| `UPDATE ... SET status = 'CAPTURED' WHERE id = ? AND status = 'AUTHORIZED'` | Yes | Conditional state transition: the second execution affects 0 rows |
| Upsert by natural key | Yes | `INSERT ... ON CONFLICT (key) DO UPDATE/NOTHING` |
| `balance = balance - 100` | **No** | Needs a dedupe key |
| `POST /payments` (create a charge) | **No** | Needs an idempotency key |
| Sending an email | **No** | Dedupe by event id |

Prefer designs that are naturally idempotent (state transitions, upserts, client-generated ids). Use idempotency keys for operations that create new effects.

## Idempotency keys for APIs

The client generates a unique key per **logical operation** (a UUID v4), sends it with the request (conventionally the `Idempotency-Key` header, an IETF draft standard and Stripe's convention), and **reuses the same key for every retry of that operation**. The server stores the key with the outcome and, for repeated requests, returns the stored outcome instead of executing again.

### Design decisions

| Decision | Recommendation |
|---|---|
| **Who generates the key** | The client, before the first attempt. A server-generated key can't protect against a lost first response |
| **Scope** | Per client or merchant: unique on `(merchant_id, idempotency_key)`. Never global across tenants |
| **Which endpoints** | All non-idempotent state-changing endpoints (create payment, refund, payout, transfer). Optional or mandatory: mandatory for money movement |
| **Fingerprint** | Store a hash of the significant request parameters. If the same key arrives with a **different body**, reject (422 or 400): it's a client bug, not a retry |
| **What to store** | Key, fingerprint, state, response status code and body, resource id, timestamps |
| **TTL** | Long enough to cover realistic retry windows (Stripe documents 24 hours). Then prune |
| **Concurrent duplicates** | A second request arriving while the first is still in progress gets **409 Conflict** (or waits briefly), never a second execution |
| **Failed attempts** | Decide per failure type: validation errors are stored and replayed. Transient server errors before any side effect may allow a retry to re-execute. Errors after a side effect need recovery logic |

### States

```mermaid
stateDiagram-v2
    [*] --> IN_PROGRESS: first request claims key (unique insert)
    IN_PROGRESS --> COMPLETED: success, response stored
    IN_PROGRESS --> FAILED_FINAL: non-retryable failure stored (e.g. declined)
    IN_PROGRESS --> RECOVERABLE: crash or timeout mid-way, recovery point recorded
    RECOVERABLE --> IN_PROGRESS: retry resumes from recovery point
    COMPLETED --> [*]: retries get stored response
    FAILED_FINAL --> [*]: retries get stored error
```

### Implementation (PostgreSQL + Spring)

```sql
CREATE TABLE idempotency_keys (
    merchant_id     text        NOT NULL,
    idem_key        text        NOT NULL,
    request_hash    text        NOT NULL,
    status          text        NOT NULL,          -- IN_PROGRESS | COMPLETED | FAILED_FINAL
    recovery_point  text,                          -- e.g. STARTED | PSP_CHARGED
    response_code   int,
    response_body   jsonb,
    resource_id     text,
    locked_until    timestamptz,                   -- lease for in-progress processing
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (merchant_id, idem_key)
);
```

```java
public ResponseEntity<PaymentResponse> createPayment(String merchantId, String key, CreatePaymentRequest req) {
    String hash = Fingerprint.of(req);

    // 1. Claim the key atomically. The unique PK makes concurrent duplicates lose.
    IdemRecord rec = tx.execute(s -> idemRepo.insertIfAbsent(merchantId, key, hash, Duration.ofSeconds(30))
            .orElseGet(() -> idemRepo.findForUpdate(merchantId, key)));

    if (!rec.requestHash().equals(hash)) {
        throw new IdempotencyKeyReuseException();                 // 422: same key, different request
    }
    switch (rec.status()) {
        case COMPLETED, FAILED_FINAL -> { return rec.storedResponse(); }   // replay original outcome
        case IN_PROGRESS -> {
            if (!rec.claimedByThisRequest() && rec.leaseActive()) {
                throw new RequestInProgressException();             // 409: retry later
            }
        }
    }

    // 2. Local transaction: create the payment in PENDING (recovery point STARTED)
    Payment p = tx.execute(s -> payments.createPending(merchantId, key, req));

    // 3. External call OUTSIDE any DB transaction, with an idempotency key derived from ours
    PspResult r = psp.charge(p.toPspRequest(), "pay:" + merchantId + ":" + key);

    // 4. Record the outcome and the response atomically (plus an outbox event)
    return tx.execute(s -> {
        Payment done = payments.applyPspResult(p.getId(), r);
        outbox.save(OutboxEvent.paymentUpdated(done));
        ResponseEntity<PaymentResponse> resp = ResponseEntity.status(201).body(PaymentResponse.of(done));
        idemRepo.complete(merchantId, key, resp, done.getId());
        return resp;
    });
}
```

Key points in this design:

- The **unique constraint** is the arbiter for concurrent duplicates. Never check-then-insert without it (see [Distributed Locks](../05-redis-caching/distributed-locks.md) for why locks alone aren't enough).
- **No remote call inside a DB transaction** (see [Transactions](../03-spring-boot/transactions.md)).
- The **PSP call carries its own idempotency key**, derived deterministically from ours, so a retry after a crash between steps 3 and 4 doesn't charge twice at the PSP.
- **Recovery:** if the process crashes after step 3, the key stays `IN_PROGRESS` with an expired lease. A retry (or a background recovery job) re-executes from the recovery point. Because the PSP call is idempotent, re-calling it returns the original result rather than charging again. This is the "atomic phases with recovery points" approach described by Brandur Leach in "Implementing Stripe-like Idempotency Keys in Postgres".
- **Store the response** so retries get byte-for-byte the same answer (status code and body), including for business failures such as a decline.

### Redis vs database for the key store

| | Database (same DB as the payment) | Redis |
|---|---|---|
| Atomic with the business write | **Yes**: same transaction | No |
| Durability | Durable | Can lose keys on failover or eviction |
| Latency | Milliseconds | Sub-millisecond |
| Use | **Source of truth for money movement** | Fast pre-check, or for low-stakes operations |

A common hybrid: Redis `SET NX` as a fast in-flight guard to reject concurrent duplicates early, and the database unique constraint as the real guarantee.

## End-to-end idempotency chain

Idempotency must hold at **every hop**, or the weakest link re-executes:

```mermaid
flowchart LR
    C[Client<br/>generates Idempotency-Key] --> GW[API gateway<br/>retries only idempotent requests]
    GW --> API[Payment API<br/>idempotency_keys table]
    API --> PSP[PSP<br/>PSP idempotency key derived from ours]
    API --> OB[(Outbox<br/>stable event_id)]
    OB --> K[Kafka<br/>idempotent producer]
    K --> L[Ledger consumer<br/>inbox / unique source_event_id]
    K --> N[Notification consumer<br/>dedupe by event_id]
```

| Hop | Mechanism |
|---|---|
| Client → API | `Idempotency-Key` header, client reuses it on retry |
| Gateway / LB | Retry only safe or keyed requests (see [Resilience Patterns](resilience-patterns.md)) |
| API → database | Unique constraint on key, conditional state transitions |
| API → PSP | PSP-level idempotency key (most PSPs support one), or query-before-retry |
| DB → broker | Outbox with stable event ids. Idempotent producer prevents producer-retry duplicates |
| Broker → consumers | Inbox table or unique constraints on derived records |
| Webhooks to merchants | Event id in each delivery so receivers dedupe |

## Edge cases interviewers probe

| Case | Correct behaviour |
|---|---|
| Same key, same body, first request completed | Return the stored response (same status code, same body) |
| Same key, same body, first still in progress | 409 Conflict (client retries later), or block briefly then return the result |
| Same key, **different body** | Reject (422/400). Don't execute, don't overwrite |
| First request failed validation (400) | Store and replay the 400, or don't store (allowing a corrected retry with the same key). Pick one and document it. Stripe stores results including errors (except some cases) |
| First request hit a 5xx before any side effect | Allow re-execution on retry |
| Crash after the PSP charged but before recording | Recovery: retry calls the PSP with the same PSP idempotency key, getting the original result, then completes |
| Key expired (after TTL) and client retries | Treated as a new request. Choose TTL longer than any client retry window, and dedupe by business keys (order id) as a second line of defence |
| Client generates a new key per retry | Duplicates. Document and enforce correct client behaviour, and add business-level uniqueness (one payment per order id) |

## Business-level idempotency

Keys protect retries of the same request. Business uniqueness protects against different requests for the same intent:

- One capture per authorization: conditional transition.
- One payment per order: unique `(merchant_id, order_reference)` where the business demands it.
- One payout per settlement batch: unique batch id.
- One ledger entry per source event: unique `source_event_id`.

## Real-world backend examples

- **Stripe-style API:** `Idempotency-Key` required on POSTs, stored for 24 hours with the response, 409 on concurrent use, error on parameter mismatch.
- **UPI or bank transfer integrations:** the bank requires a unique transaction reference per attempt. Your system derives it from the idempotency key, and on timeout you **query status by that reference** before retrying.
- **Refund endpoint:** idempotency key plus a check that total refunds don't exceed the capture (conditional update), so concurrent refund requests with different keys still can't over-refund.
- **Ledger consumer:** unique constraint on `(source_event_id, entry_type)`, so redelivered events can't double-post.

## Failure scenarios summary

| Scenario | Without idempotency | With idempotency |
|---|---|---|
| Lost response, client retries | Double charge | Stored response returned |
| Two concurrent submits (double click) | Two payments | One wins on the unique key, the other gets 409 or the result |
| Crash between PSP charge and DB update | Retry charges again | PSP key dedupes, recovery completes |
| Kafka redelivers PaymentCaptured | Double ledger entry | Inbox or unique constraint skips |
| Gateway retries a POST on timeout | Duplicate | Same key, deduplicated |

## Common mistakes and misconceptions

- **Server-generated idempotency keys.**
- **Check-then-insert without a unique constraint.**
- **Keys global across tenants.**
- **Not comparing request fingerprints.**
- **Storing keys in Redis only for money movement.**
- **Ignoring the downstream PSP's idempotency.**
- **Remote calls inside the DB transaction that claims the key.**
- **Returning a different response (or status) for retries than the original.**

## Interview questions

<details>
<summary>1. What is idempotency and why is it critical in payments?</summary>

An operation is idempotent if repeating it has the same effect as doing it once. In distributed systems you can't distinguish a failed request from a lost response, so clients, gateways and brokers retry. In payments, any non-idempotent retry risks double charges, refunds or payouts, so every money-moving operation must be safe to repeat.
</details>

<details>
<summary>2. Design an idempotent POST /payments endpoint.</summary>

Require an `Idempotency-Key` header generated by the client per logical payment and reused on retries. Store `(merchant_id, key)` with a unique constraint, a request fingerprint, a status, and the final response. On each request: insert the key (the unique constraint resolves concurrent duplicates), reject mismatched fingerprints, return the stored response if completed, return 409 if in progress. Otherwise create the payment in a short transaction, call the PSP outside any transaction with a PSP idempotency key derived from ours, then record the result, the stored response and an outbox event in one transaction. Use a lease and recovery points so crashed attempts resume safely, and expire keys after about 24 hours.
</details>

<details>
<summary>3. How do you handle two identical requests arriving at the same time?</summary>

Let the database decide: both try to insert the key, the unique constraint lets one win, and the other either sees an in-progress record and gets 409 Conflict (or waits briefly and returns the completed result). Never rely on an in-memory or check-then-insert approach.
</details>

<details>
<summary>4. What if the same idempotency key is sent with a different request body?</summary>

It's a client error, not a retry: reject it (422 or 400) without executing or changing the stored record. That's why a fingerprint of the significant request parameters is stored with the key.
</details>

<details>
<summary>5. What happens if the server crashes after charging the PSP but before saving the result?</summary>

The key stays in progress with an expired lease. On the client's retry (or via a recovery job), the server resumes: it calls the PSP again with the same PSP idempotency key, which returns the original charge rather than creating a new one, then records the outcome and completes the key. If the PSP has no idempotency support, query the charge status by your reference before retrying.
</details>

<details>
<summary>6. How do you make Kafka consumers idempotent?</summary>

Use stable event ids generated once by the producer (outbox), and record processed ids in an inbox table (or a unique constraint on the derived record) in the same database transaction as the side effects, skipping events already recorded. Alternatively make the operation naturally idempotent with conditional updates and version checks.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Customers occasionally get charged twice when the mobile app retries after a timeout, even though the API supports Idempotency-Key.</summary>

Check whether the app generates a new key per retry (a common client bug), whether the gateway retries without the header, whether the key store is Redis-only and lost the key, and whether the PSP call lacks its own idempotency key (so a server-side retry after a crash recharged). Fix each link: key generated once per checkout attempt and persisted on the device, header forwarded, database-backed keys, PSP idempotency keys, and a business uniqueness rule (one successful charge per order).
</details>

<details>
<summary>Scenario B: The idempotency_keys table has grown to 2 billion rows and inserts are slow.</summary>

Keys are never pruned. Delete keys older than the TTL in batches (or partition the table by day and drop old partitions), keep the table narrow (store large responses compactly or reference the resource id), and ensure the primary key index matches the access pattern. Retain business-level uniqueness (order references) for longer-term protection.
</details>

## What an SDE-2 should know

- Why idempotency is mandatory (ambiguous failures, ubiquitous retries).
- Natural idempotency vs idempotency keys.
- A complete key-based design: scope, fingerprint, states, stored response, 409 handling, TTL, recovery.
- Database vs Redis for key storage.
- Idempotency at every hop: PSP keys, outbox event ids, consumer inbox, webhooks.
- Business-level uniqueness as a second line of defence.

## Quick revision summary

- Idempotent = repeat without repeating side effects. Required because lost responses look like failures.
- Client-generated key per operation, reused on retries. Unique `(tenant, key)` in the DB.
- Store fingerprint, status, response. Replay stored response. 409 if in progress. 422 if body differs.
- Short transactions, PSP call outside, PSP idempotency key, recovery points, TTL ~24 h.
- Chain: client → gateway → API → PSP → outbox → Kafka → consumer inbox.
- Add business uniqueness (order id, source event id).

## Sources

- Stripe API reference, Idempotent requests: https://docs.stripe.com/api/idempotent_requests
- Stripe engineering blog, "Designing robust and predictable APIs with idempotency": https://stripe.com/blog/idempotency
- Brandur Leach, "Implementing Stripe-like Idempotency Keys in Postgres": https://brandur.org/idempotency-keys
- IETF draft, The Idempotency-Key HTTP Header Field: https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
- RFC 9110, Idempotent methods: https://www.rfc-editor.org/rfc/rfc9110#name-idempotent-methods
- AWS Builders' Library, "Making retries safe with idempotent APIs": https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/
- microservices.io, Idempotent consumer: https://microservices.io/patterns/communication-style/idempotent-consumer.html
