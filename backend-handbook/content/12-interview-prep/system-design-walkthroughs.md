# System Design Walkthroughs

SDE-2 system design rounds expect a working design for a well-scoped problem, with sound data modeling, APIs, failure handling and trade-offs. Deep expertise in one or two components matters more than drawing many boxes. This chapter gives a framework and five walkthroughs relevant to fintech: a payment gateway, a wallet and ledger, a notification system, a rate limiter and a URL shortener.

The numbers in the estimates are illustrative. In an interview, agree on them with the interviewer.

## Framework (45–60 minutes)

| Step | Time | Output |
|---|---|---|
| 1. Requirements | 5–8 min | Functional scope (3–5 core features), non-functional targets (scale, latency, availability, consistency, durability), explicit out-of-scope items |
| 2. Estimates | 3–5 min | Requests per second (average and peak), storage growth, read/write ratio. Only the numbers that drive decisions |
| 3. API | 5 min | Main endpoints or events, with idempotency and pagination where relevant |
| 4. Data model | 5–8 min | Entities, keys, indexes, which store and why |
| 5. High-level design | 10 min | Components and the main request flows |
| 6. Deep dives | 15 min | The two or three hardest parts: consistency, concurrency, failure, scale |
| 7. Wrap-up | 3–5 min | Bottlenecks, monitoring, what you'd do next |

Habits that score well:

- Ask what matters most (correctness, latency, cost) before designing.
- Explain **why** a component exists. Don't add Kafka, Redis and a service mesh by reflex.
- Discuss failure explicitly: "what if this call times out?"
- Mention observability and rollout briefly.

Useful numbers: a day has 86,400 seconds (round to 10⁵); 1 million requests/day ≈ 12 RPS average; peak is often 3–10× average; a well-indexed PostgreSQL primary on good hardware commonly handles thousands to tens of thousands of simple transactions per second (**Verify** for your workload); Redis handles roughly 100k+ simple operations per second per node.

---

## 1. Payment gateway

Design a service that lets merchants accept payments (cards, UPI, net banking) by routing them to external payment service providers (PSPs) or acquiring banks.

### Requirements

Functional:

- Create a payment for an order, authorize and capture it through a PSP, support refunds.
- Notify merchants of status changes via webhooks; let them query status.
- Route to multiple PSPs (cost, success rate, failover).

Non-functional:

- **Correctness first**: never charge twice, never lose a payment's state.
- Availability 99.95%+ for payment creation; latency dominated by PSPs (hundreds of ms to seconds).
- Auditability and PCI DSS compliance.
- Scale: 10 million payments/day ≈ 115 TPS average, plan for 1,000+ TPS peak (sales).

Out of scope: fraud models, settlement accounting details (covered in the ledger design), merchant onboarding.

### API

```http
POST /v1/payments
Idempotency-Key: 7c1e...           # required
{ "order_id": "ord_123", "amount": 49900, "currency": "INR",
  "method": { "type": "card", "token": "tok_abc" }, "capture": "automatic" }

→ 201 { "id": "pay_8f2k", "status": "processing" }
→ 200 same body on retry with same key and payload
→ 422 on mismatched payload for an existing key

GET  /v1/payments/{id}
POST /v1/payments/{id}/capture
POST /v1/payments/{id}/refunds      (Idempotency-Key required)
Webhook → merchant: payment.captured, payment.failed, refund.processed (signed)
```

Amounts are integers in minor units (paise). Never floating point.

### Data model (PostgreSQL)

```sql
payments(id PK, merchant_id, order_id, amount_minor, currency, method_type,
         status, psp, psp_reference, created_at, updated_at, version)
  UNIQUE (merchant_id, order_id)             -- optional business uniqueness
payment_attempts(id PK, payment_id FK, psp, request_id UNIQUE, status, error_code, latency_ms, created_at)
refunds(id PK, payment_id FK, amount_minor, status, psp_reference, created_at)
idempotency_keys(merchant_id, key, request_hash, response, status, created_at,
                 PRIMARY KEY (merchant_id, key))
payment_events(id PK, payment_id, from_status, to_status, payload, created_at)  -- audit trail
outbox(id PK, aggregate_id, type, payload, created_at, published_at)
```

A relational database fits because state transitions need transactions, constraints and audit. Card data is **tokenized** by a separate vault service (PCI scope), so the gateway stores only tokens.

### High-level design

```mermaid
flowchart LR
  M[Merchant] --> GW[API gateway: auth, rate limit, WAF]
  GW --> PAY[Payment service]
  PAY --> DB[(Payments DB)]
  PAY --> RT[Routing engine]
  RT --> AD1[PSP adapter A]
  RT --> AD2[PSP adapter B]
  AD1 --> PSPA[PSP A]
  AD2 --> PSPB[PSP B]
  PSPA -- webhook --> WH[Webhook ingest]
  PSPB -- webhook --> WH
  WH --> PAY
  PAY -- outbox/CDC --> K[(Kafka)]
  K --> NOTIF[Merchant webhook dispatcher]
  K --> LED[Ledger service]
  K --> REC[Reconciliation]
  VAULT[Token vault, PCI zone] -.-> AD1
```

### Payment state machine

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> PROCESSING: sent to PSP
  PROCESSING --> AUTHORIZED: PSP authorized
  PROCESSING --> FAILED: PSP declined
  PROCESSING --> UNKNOWN: timeout / no response
  UNKNOWN --> AUTHORIZED: status check / webhook
  UNKNOWN --> FAILED: status check / reconciliation
  AUTHORIZED --> CAPTURED: capture
  AUTHORIZED --> VOIDED: void / auth expiry
  CAPTURED --> PARTIALLY_REFUNDED
  CAPTURED --> REFUNDED
  PARTIALLY_REFUNDED --> REFUNDED
```

Transitions are applied with a conditional update (`UPDATE payments SET status = :to, version = version + 1 WHERE id = :id AND status = :from`), so webhooks, status polling and API calls racing each other can't apply invalid or duplicate transitions.

### Key flow: create payment

1. Gateway authenticates the merchant (API key or OAuth client credentials), rate-limits per merchant.
2. Payment service checks the idempotency key: if a completed record exists with the same request hash, return the stored response; if in progress, return 409; otherwise insert the key row (unique constraint resolves races).
3. Insert the payment (`CREATED`) and the key in one transaction.
4. The routing engine picks a PSP based on method, BIN or bank, PSP health (success rate and latency over the last minutes), cost and merchant preferences.
5. Call the PSP adapter **outside** any DB transaction, with a timeout, passing our attempt `request_id` as the PSP idempotency reference.
6. Record the outcome as a state transition plus an outbox event in one transaction.
7. Return the response; store it on the idempotency key.

### Deep dives

**Timeouts and unknown outcomes.** On PSP timeout, mark `UNKNOWN`, return `processing` to the merchant, and resolve via PSP status API polling with back-off and PSP webhooks. Never retry with a new reference on another PSP unless the first attempt is confirmed failed; otherwise the customer may be charged twice. Reconciliation with PSP settlement files is the final authority.

**PSP failover and routing.** Circuit breakers per PSP (and per PSP × method) based on error rates and timeouts. Route new payments away from an unhealthy PSP; attempts already in flight stay with their PSP. A success-rate-based router (with exploration) improves conversion. See [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).

**Webhooks in.** Verify signatures, store raw events, ack quickly, process asynchronously and idempotently (dedupe on PSP event ID), and tolerate out-of-order delivery through the state machine.

**Webhooks out to merchants.** Consumer of Kafka events; sign payloads (HMAC with timestamp), retry with exponential back-off for hours to days, a per-merchant queue so one slow merchant doesn't block others, and a dashboard/API for replay. Merchants must dedupe on event ID.

**Events.** Outbox plus CDC to Kafka, keyed by payment ID for ordering. Ledger, notifications, analytics and reconciliation consume independently. See [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md).

**Security and compliance.** Tokenization keeps PAN out of the gateway; mTLS to PSPs; secrets in a vault; audit table of every state change; no sensitive data in logs. See [Building a Secure Payment API](../08-api-security/secure-payment-api.md).

**Scale.** 1,000 TPS of writes with several rows per payment is fine for one well-tuned PostgreSQL primary initially. Partition tables by month for retention and vacuum efficiency; shard by merchant ID later if needed. Stateless payment service pods scale horizontally; DB connection count (pods × pool) is the constraint to watch.

### Monitoring

Payment success rate per PSP, method and bank; PSP latency and error rates; count of payments in `UNKNOWN` and their age; webhook delivery lag; outbox lag; reconciliation mismatches. SLO on payment creation availability and on time-to-final-state.

### Follow-up questions to expect

- How do you handle a merchant retrying with the same idempotency key but a different amount? (422, keys bind to request hash.)
- What if Kafka is down? (Outbox accumulates; payments still succeed; events publish later.)
- How do you add a new PSP safely? (Adapter behind a flag, shadow or 1% routing, compare success rates.)
- How do you support multi-region? (Region per merchant or active-passive with careful failover; avoid active-active writes for the same payment.)

---

## 2. Wallet and ledger

Design a digital wallet where users hold a balance, top up from a bank, pay merchants and transfer to other users. Underneath is a double-entry ledger.

### Requirements

- Top up, pay, peer-to-peer transfer, view balance and transaction history.
- **Balances must never go negative and money must never be created or destroyed**: every movement balances.
- Strong consistency for balances; history can be slightly delayed.
- 50 million users, 5 million transactions/day (≈ 60 TPS average, 1,000 TPS peak). History reads are 10× writes.

### Double-entry ledger

Each transaction creates two or more **entries** that sum to zero: debit one account, credit another.

| Transaction | Entry | Account | Amount |
|---|---|---|---|
| Top-up ₹500 | 1 | Bank settlement (asset) | −500 |
| | 2 | User wallet A | +500 |
| A pays merchant ₹200 | 3 | User wallet A | −200 |
| | 4 | Merchant payable | +200 |

```sql
accounts(id PK, owner_id, type, currency, balance_minor, version, status,
         CHECK (type <> 'USER_WALLET' OR balance_minor >= 0))
transactions(id PK, idempotency_key UNIQUE, type, status, created_at)
entries(id PK, transaction_id FK, account_id FK, amount_minor, created_at)  -- immutable, append-only
-- invariant: SUM(amount_minor) per transaction_id = 0
```

Entries are never updated or deleted. Corrections are new reversing transactions. This gives a complete audit trail and lets you recompute any balance.

### Transfer flow

```sql
BEGIN;
-- lock both accounts in a consistent order (lower id first) to avoid deadlocks
SELECT id, balance_minor FROM accounts WHERE id IN (:a, :b) ORDER BY id FOR UPDATE;
-- check sufficient funds in application code (or rely on the CHECK constraint)
INSERT INTO transactions (id, idempotency_key, type, status) VALUES (...);
INSERT INTO entries (...) VALUES (:tx, :a, -:amt), (:tx, :b, :amt);
UPDATE accounts SET balance_minor = balance_minor - :amt, version = version + 1 WHERE id = :a;
UPDATE accounts SET balance_minor = balance_minor + :amt, version = version + 1 WHERE id = :b;
INSERT INTO outbox (...);   -- wallet.transfer.completed
COMMIT;
```

The balance column is a cached sum of entries maintained in the same transaction, so reads are fast and checks are atomic. A nightly job verifies `balance = SUM(entries)` per account.

### Architecture

```mermaid
flowchart LR
  APP[Mobile app] --> API[Wallet API]
  API --> LEDGER[Ledger service]
  LEDGER --> DB[(Ledger DB: PostgreSQL)]
  LEDGER -- outbox/CDC --> K[(Kafka)]
  K --> HIST[History service] --> HDB[(History store: read model)]
  K --> NOTIF[Notifications]
  API --> PG[Payment gateway: bank top-ups]
  PG -- events --> LEDGER
  REC[Reconciliation with bank statements] --> DB
```

### Deep dives

**Hot accounts.** A merchant or the bank settlement account receives thousands of credits per second, and row locks serialize them. Options: split the hot account into N sub-accounts (credits pick one at random; the balance is the sum), or batch credits to the hot account asynchronously (credits to merchant payable don't need a balance check, unlike debits from user wallets).

**Top-up from bank.** External and slow: create a pending top-up, call the gateway, and post ledger entries only when the bank confirms (webhook or status check). Use a pending/holds model: authorize a hold (reduce available balance) before confirming debits that depend on external systems.

**Idempotency.** Every ledger transaction has a unique idempotency key; replays return the existing transaction.

**History.** Served from a read model (a separate table or store indexed by user and time, with cursor pagination), built from events; acceptable lag of a second or two. The balance itself always comes from the ledger primary.

**Scale.** 1,000 TPS of short transactions fits one PostgreSQL primary with headroom. To scale beyond, shard by account ID. Cross-shard transfers then need a saga (debit on shard 1 with a pending entry, credit on shard 2, finalize) or routing users to shards to make most transfers local. See [Distributed Transactions: 2PC and Sagas](../07-distributed-systems/distributed-transactions.md).

**Multi-currency.** Accounts are single-currency; FX is a transaction across four entries through FX accounts at a recorded rate.

**Follow-ups:** How do you reverse a transaction? (New reversing transaction.) What isolation level? (Read committed with explicit `FOR UPDATE` row locks, or serializable with retries.) How do you prove the books balance? (Sum of all entries = 0; per-account verification; reconciliation with bank statements.)

---

## 3. Notification system

Design a service that sends transactional notifications (payment successful, OTP, refund processed) and marketing messages over SMS, email, push and WhatsApp.

### Requirements

- Producers (other services) submit notification requests; the system renders templates, respects user preferences and sends via third-party providers.
- OTPs and transactional messages: high priority, delivered in seconds. Marketing: bulk, lower priority, rate-limited.
- At-least-once with deduplication (no duplicate OTPs or payment messages), delivery status tracking, retries and provider failover.
- Scale: 50 million notifications/day, bursts of 10× during campaigns.

### Design

```mermaid
flowchart LR
  S[Services] -- event or API --> NAPI[Notification API]
  NAPI --> V[Validate, dedupe, preferences, template]
  V --> KT[(Kafka: notifications.transactional)]
  V --> KM[(Kafka: notifications.marketing)]
  KT --> WS[SMS workers] & WE[Email workers] & WP[Push workers]
  KM --> WS & WE & WP
  WS --> P1[SMS provider A / B]
  WE --> P2[Email provider]
  WP --> P3[FCM / APNs]
  WS & WE & WP --> ST[(Status store)]
  P1 -- delivery receipts --> RCPT[Receipt ingest] --> ST
```

- **Separate topics or consumer pools by priority**, so a 20-million-message campaign never delays OTPs.
- **Dedup** on a producer-provided notification ID (unique key in the status store, or Redis `SET NX` with TTL as a fast path).
- **Preferences and compliance**: opt-outs, quiet hours for marketing, DND registry rules for SMS in India (TRAI/DLT template registration). Transactional messages bypass marketing opt-outs but not channel restrictions.
- **Provider abstraction** with per-provider rate limits (token bucket), circuit breakers and failover (SMS provider A down → B).
- **Retries** with back-off for transient errors; no retries for permanent ones (invalid number). DLQ for inspection.
- **OTPs**: short TTL; retry with a different provider quickly; don't resend after the OTP expired.
- **Status tracking**: `QUEUED → SENT → DELIVERED / FAILED` with provider receipts, queryable by producers.

Storage: status and history in a store suited to high write volume with simple key access (Cassandra, DynamoDB or MongoDB with TTL indexes), templates and preferences in a relational DB with caching.

**Follow-ups:** How do you avoid sending a payment-success SMS twice after a consumer rebalance? (Dedup by notification ID before calling the provider, and pass an idempotency reference to providers that support it; accept that some providers can't guarantee it.) How do you throttle a campaign? (Rate limiter on the marketing consumers, scheduled sending windows.)

---

## 4. Rate limiter

Design a distributed rate limiter for the API gateway: limits per merchant API key (for example 1,000 requests per minute) and per IP for unauthenticated endpoints.

### Requirements

- Decide allow/deny in under 1–2 ms added latency for 50,000 RPS across 30 gateway instances.
- Limits configurable per merchant and endpoint class.
- Return `429` with `Retry-After` and rate-limit headers.
- Degrade gracefully if the limiter store is unavailable.

### Design

- **Algorithm:** token bucket per key (burst plus sustained rate) or sliding window counter. See [Rate Limiting Algorithms](../01-fundamentals/rate-limiting.md).
- **Store:** Redis Cluster, key `rl:{merchant}:{class}`, state updated atomically by a Lua script (read tokens and timestamp, refill, consume, write back with TTL). Use Redis server time (`TIME`) rather than gateway clocks.

```lua
-- KEYS[1] = bucket key; ARGV = capacity, refill_per_ms, requested
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local cap, rate, req = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local tokens = tonumber(b[1]) or cap
local ts = tonumber(b[2]) or now
tokens = math.min(cap, tokens + (now - ts) * rate)
local allowed = tokens >= req
if allowed then tokens = tokens - req end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate) * 2)
return { allowed and 1 or 0, tokens }
```

- **Latency and load:** one Redis round trip per request (sub-millisecond in the same zone). For very high volumes, use **local token buckets** per gateway instance with a share of the global limit (limit / N instances) and periodic sync, trading accuracy for zero network calls.
- **Failure mode:** if Redis is down, **fail open** for most limits (availability over strict limiting) with local fallback limits, but **fail closed** for security-critical limits (login attempts, OTP verification).
- **Hot keys:** a single very large merchant hashes to one Redis shard; local pre-aggregation or splitting the key helps.
- **Config:** limits in a config service cached locally, changeable without deploys.
- **Observability:** metrics on allowed/denied per merchant class, Redis latency, fail-open events.

**Follow-ups:** fixed window boundary burst, why Lua (atomicity without round trips), how to limit concurrency rather than rate (semaphore with leases), and where else to limit (service-level bulkheads, per-user in the app).

---

## 5. URL shortener

A classic warm-up design; good for practicing estimates, ID generation and caching. Example: short links for payment links (`pay.example/abc123`).

### Requirements

- Create a short code for a long URL (optionally custom alias and expiry); redirect short → long.
- Read-heavy: 100 million redirects/day (≈ 1,200 RPS average, ~10,000 peak), 1 million creates/day.
- Redirect latency under 20 ms at p99; codes not guessable for payment links.
- Storage: 1 million/day × 5 years ≈ 1.8 billion links × ~500 bytes ≈ 1 TB.

### Key decisions

**Code generation:**

| Approach | Pros | Cons |
|---|---|---|
| Hash of URL (truncated) | Same URL → same code | Collisions to handle; predictable |
| Counter + base62 | Short, no collisions | Sequential codes are enumerable; needs a distributed counter (ranges allocated per instance) |
| Random 7–8 chars base62 | Unguessable (62⁸ ≈ 2.2 × 10¹⁴) | Check-and-insert on collision (rare; unique constraint) |

For payment links, use **random codes** with a unique constraint and retry on conflict, since enumeration would expose links.

**Storage:** a key-value access pattern (code → URL, expiry, owner) fits DynamoDB, Cassandra or a sharded relational table keyed by code.

**Redirect path:** CDN or edge cache for popular links → Redis cache → database. Use `302` (or `307`) for payment links so each click hits your service (analytics, expiry, revocation); `301` lets browsers cache permanently.

**Analytics:** emit click events to Kafka asynchronously; never on the redirect's critical path.

**Abuse:** validate destination URLs (malware and phishing lists), rate-limit creation, and allow takedown.

**Follow-ups:** expiry handling (TTL in store, check at redirect), custom aliases (uniqueness on the same key space), and multi-region reads (replicated store, regional caches).

---

## Practice list

Try these with the framework, timing yourself:

- Payout system for merchant settlements (batching, bank file generation, reconciliation).
- UPI-style collect request flow with expiry and notifications.
- Fraud and risk check service with a 50 ms budget in the payment path.
- Transaction history and statements for 100 million users (read models, archival, cursor pagination).
- Idempotent webhook delivery platform for merchants.
- Distributed job scheduler (recurring payments, mandates).
- Ledger reconciliation against bank statements.

## Related

- [Architecture Trade-off Questions](architecture-tradeoffs.md)
- [Idempotency](../07-distributed-systems/idempotency.md), [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md), [Distributed Transactions: 2PC and Sagas](../07-distributed-systems/distributed-transactions.md)
- Martin Kleppmann, *Designing Data-Intensive Applications* (O'Reilly): https://dataintensive.net/
- Stripe engineering blog, Designing robust and predictable APIs with idempotency: https://stripe.com/blog/idempotency
- Martin Fowler, Accounting patterns: https://martinfowler.com/eaaDev/AccountingNarrative.html
