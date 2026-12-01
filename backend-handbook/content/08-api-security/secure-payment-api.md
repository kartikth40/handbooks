# Secure Payment API Design

**Priority: Must know.** This chapter brings the handbook together for the domain you work in: designing a payment API that is secure, correct under retries and failures, and compliant. It covers PCI DSS scope reduction and tokenization, authentication and request integrity for merchants, idempotency, amount handling, webhooks, strong customer authentication, audit and reconciliation. It links to the detailed chapters rather than repeating them.

## Threats and requirements

| Concern | Threats | Requirement |
|---|---|---|
| Cardholder data | Theft of card numbers and security codes | Minimise exposure. Never store sensitive authentication data. Tokenize |
| Authentication | Stolen API keys, impersonated merchants | Strong client authentication, rotation, sender constraints |
| Integrity | Tampered amounts or currencies, replayed requests | TLS, request signing, idempotency, replay windows |
| Correctness | Double charges, lost payments, wrong amounts | Idempotency keys, state machines, integer money, reconciliation |
| Authorization | Cross-merchant access, unauthorised refunds or payouts | Tenant scoping, maker-checker, limits |
| Abuse | Card testing, refund fraud, account takeover | Velocity limits, fraud scoring, 3DS/SCA |
| Availability | Outages causing lost revenue | Resilience patterns, PSP failover |
| Accountability | Disputes, regulatory audits | Immutable audit logs, ledger |

## PCI DSS and scope reduction

**PCI DSS** (Payment Card Industry Data Security Standard) applies to any system that stores, processes or transmits cardholder data. **Version 4.0 replaced 3.2.1** (retired in March 2024), with additional "future-dated" requirements effective from 31 March 2025. v4.0.1 is the current revision at the time of writing. **Verify** the current version and requirements with your compliance team: this section is an engineer's orientation, not compliance advice.

### Data categories

| Data | Examples | May be stored after authorisation? |
|---|---|---|
| **Cardholder data (CHD)** | Primary account number (PAN), cardholder name, expiry date, service code | Yes, if protected (PAN rendered unreadable: tokenization, truncation, strong encryption, or hashing as permitted) |
| **Sensitive authentication data (SAD)** | Full track data, **CVV/CVC (card verification code)**, PIN and PIN block | **No**, not even encrypted, once authorisation is complete |

Display rules: show at most the first six and last four digits (masking), unless there's a business need for more. The exact permitted digits depend on PAN length and brand rules, so **verify**.

### Reduce scope instead of protecting everything

The most effective security and compliance measure is to **never let raw card data touch your systems**:

```mermaid
flowchart LR
    B[Customer browser / app] -->|card details| HF[PSP-hosted fields / iframe /<br/>mobile SDK<br/>out of your scope]
    HF -->|tokenize| PSP[(PSP vault)]
    PSP -->|token tok_abc| B
    B -->|token + order info| API[Your payment API<br/>never sees PAN]
    API -->|charge token| PSP
```

| Approach | Your PCI scope |
|---|---|
| **Hosted payment page or PSP-hosted fields / iframes / SDKs** | Smallest: card data goes directly from the customer to the PSP. You handle tokens only |
| Client-side encryption to the PSP's public key | Small: you transmit encrypted blobs you can't decrypt |
| Your servers receive raw PANs and pass them to the PSP | Large: every system on that path, and connected systems, is in scope |
| You store PANs (your own vault) | Largest: requires a hardened, segmented cardholder data environment, key management, and audits |

**Network tokens** (issued by card schemes) and **PSP tokens** replace PANs for recurring payments and card-on-file.

### Engineering consequences

- Never log PANs, CVVs, track data or full tokens. Add **log redaction** (for example pattern-based masking in the logging layer) and test it.
- Don't put card data in URLs, analytics, error messages, support tools or Kafka topics outside the cardholder data environment.
- Segment networks: the cardholder data environment is isolated from the rest.
- Encrypt stored sensitive data with keys in a **KMS or HSM** (envelope encryption: data keys encrypted by a master key that never leaves the KMS), with rotation and access controls.

## Authenticating merchants and ensuring integrity

| Mechanism | Protects against | Notes |
|---|---|---|
| **TLS 1.2+ (prefer 1.3)** | Eavesdropping, tampering in transit | Mandatory. HSTS for browser-facing endpoints (see [DNS and TLS](../01-fundamentals/dns-tls.md)) |
| **API keys / OAuth2 client credentials** | Anonymous access | Scoped, hashed at rest, rotatable, separate test and live keys (see [Authentication](authn-authz.md)) |
| **mTLS** | Stolen bearer credentials alone being enough | Common for bank and partner integrations |
| **Request signing (HMAC or asymmetric)** | Tampering beyond TLS termination points, replay, credential leakage via logs | Sign method + path + timestamp + body hash. Verify the timestamp window and reject replays |
| **IP allowlisting** | Use of credentials from unexpected networks | Defence in depth for server-to-server APIs |

### Request signing example

```
Canonical string:
  POST\n/v1/payouts\n1741000000\nsha256(body)
Header:
  X-Signature: t=1741000000, v1=hex(HMAC_SHA256(secret, canonical))
```

Server verification:

1. Recompute the HMAC over the **raw** request body (before parsing) and compare in **constant time** (`MessageDigest.isEqual`).
2. Reject if the timestamp is outside a tolerance window (for example 5 minutes).
3. Reject replays within the window by remembering signature or nonce values (Redis with TTL), or rely on idempotency keys.
4. Support key rotation (multiple active secrets, versioned signature schemes).

## Request design and validation

```json
POST /v1/payments
Idempotency-Key: 5f0c8d3e-6c1a-4b4e-9a65-1f9a3b2c7d10

{
  "amount": 199900,                  // integer minor units (₹1,999.00)
  "currency": "INR",                 // ISO 4217
  "payment_method": "pm_tok_8f2k",   // token, never a PAN
  "order_reference": "ord_77812",    // merchant's reference (also a business uniqueness key)
  "capture": "manual",               // authorize now, capture later
  "customer": { "id": "cus_3321" },
  "metadata": { "channel": "app" }
}
```

- **Money as integers in minor units** (or decimal strings) with an explicit **currency**. Never floating point. Know each currency's exponent (JPY 0, INR 2, KWD 3). In Java use `long` minor units or `BigDecimal` with explicit scale and rounding mode (see [API Design](../01-fundamentals/api-design.md)).
- **Validate** amounts (positive, below limits), currencies (supported for this merchant), and references (length, charset) at the boundary (see [Exception Handling and Validation](../03-spring-boot/exceptions-validation.md)).
- **Server decides prices** where possible: don't trust client-sent amounts for your own checkout (recompute from the order).
- Use explicit DTOs (no mass assignment, see [OWASP API Top 10](owasp-api-top10.md)).

## Correctness: idempotency and state machines

- **Idempotency keys are mandatory** on all money-moving POSTs: payments, captures, refunds, payouts, transfers. See [Idempotency](../07-distributed-systems/idempotency.md) for the full design.
- **Explicit state machine** with conditional transitions:

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> REQUIRES_ACTION: 3DS challenge needed
    REQUIRES_ACTION --> AUTHORIZED: customer completed SCA
    CREATED --> AUTHORIZED: authorised
    CREATED --> FAILED: declined / error
    REQUIRES_ACTION --> FAILED: abandoned / failed
    AUTHORIZED --> CAPTURED: capture (full or partial)
    AUTHORIZED --> VOIDED: void / authorization expired
    CAPTURED --> PARTIALLY_REFUNDED: refund < captured
    CAPTURED --> REFUNDED: refund = captured
    PARTIALLY_REFUNDED --> REFUNDED
    CAPTURED --> DISPUTED: chargeback
```

- Transitions as **conditional updates** (`WHERE status = 'AUTHORIZED'`), so duplicate or concurrent requests can't double-capture.
- **Refund limits** enforced atomically: `refunded + :amount <= captured`.
- **Unknown outcomes** (PSP timeout): keep the payment in a pending state, query the PSP by your reference, never blindly retry a charge without the PSP's idempotency key, and **reconcile**.
- **Double-entry ledger** for balances (immutable entries, debits equal credits), so every money movement is traceable and balances are derivable.

## Strong customer authentication and 3-D Secure

- **3-D Secure 2 (3DS2)** authenticates the cardholder with the issuer during online card payments (frictionless based on risk data, or a challenge such as OTP or biometrics). It shifts fraud chargeback liability to the issuer in many cases.
- **Regulatory SCA:** PSD2 in Europe requires strong customer authentication for most electronic payments, with exemptions (low value, transaction risk analysis, trusted beneficiaries). India mandates an additional factor of authentication for most domestic card-not-present transactions. Requirements vary by region, so **verify** for your markets.
- API design implication: payments can enter `REQUIRES_ACTION` with a redirect or SDK challenge, then complete asynchronously, so clients must handle that state and webhooks.

## Webhooks (notifying merchants)

Payment outcomes are often asynchronous (3DS, bank transfers, UPI collect, disputes), so you send **webhooks** to merchants. Design them like a public API:

| Aspect | Design |
|---|---|
| Authenticity | **Sign each delivery**: `HMAC-SHA256(secret, timestamp + "." + raw_body)` in a header with the timestamp. Merchants verify with a constant-time comparison and a tolerance window (Stripe uses a similar scheme with a 5-minute default tolerance) |
| Delivery semantics | **At-least-once**, no ordering guarantee. Include an **event id** for receiver dedupe and a sequence or version for ordering |
| Payload | Event type, object snapshot (or id to fetch), created time, API version |
| Retries | Exponential backoff with jitter over hours to days. Disable endpoints that fail persistently and notify the merchant |
| Timeouts | Short (a few seconds). Receivers should respond 2xx quickly and process asynchronously |
| Security | HTTPS only, SSRF protection on registered URLs (see [OWASP API7](owasp-api-top10.md)), secret rotation |
| Recovery | An events API (`GET /v1/events?created_after=...`) so merchants can backfill missed events |
| Implementation | Outbox → Kafka → dispatcher with retry topics → DLT (see [Retries, DLQs](../06-kafka/retries-dlq-idempotency.md)) |

**Receiving** webhooks from PSPs: verify signatures on the **raw body** before parsing, check timestamps, dedupe by event id, respond quickly, process asynchronously, and **confirm critical state by querying the PSP API** rather than trusting the webhook payload alone.

## Fraud and abuse controls

- Velocity limits per card fingerprint, device, IP, customer and merchant (card testing defence, [OWASP API6](owasp-api-top10.md)).
- Risk scoring (rules and machine learning), with step-up (3DS challenge) or manual review.
- Merchant-level monitoring: decline rates, refund ratios, chargeback ratios, unusual payout account changes.
- Step-up MFA and cooling periods for changing payout bank accounts, a frequent account-takeover target.
- Refunds can't exceed captures, refunds go to the original payment method, and large refunds require approval.

## Audit, logging and monitoring

- **Immutable audit logs** for security-relevant and money-relevant actions: who did what, when, from where, with what result. Include configuration changes, user management, payout account changes, refunds and approvals.
- Structured logs with correlation ids and **redaction** of sensitive data.
- Security monitoring: authentication failures, authorization denials, signature failures, rate-limit hits, anomalies.
- Business monitoring: authorisation rates by PSP and issuer, latency, error codes, reconciliation discrepancies.

## Reconciliation

Distributed systems produce occasional inconsistencies, so payment systems **reconcile** against external sources of truth:

1. Daily (or more frequent) **settlement files** from PSPs and acquirers, and **bank statements**.
2. Match by reference: your payment id, PSP reference, amount, currency, date.
3. Classify mismatches: missing locally, missing at the PSP, amount differences, status differences, duplicates.
4. Resolve with automated corrections (complete stuck payments, issue refunds for orphan captures) or manual investigation queues.
5. Ledger adjustments as new entries (never edit history).

## Secrets and key management

- Secrets (API keys, PSP credentials, webhook secrets, DB passwords) in a **vault or cloud secrets manager**, injected at runtime, rotated, never in code, images or config repositories.
- Encryption keys in a KMS or HSM. Envelope encryption for data at rest. Separate keys per environment and purpose.
- Least-privilege access to secrets, audited.

## Putting it together

```mermaid
flowchart LR
    C[Merchant server / app SDK] -->|TLS, API key or OAuth2,<br/>signature, Idempotency-Key| GW[API gateway<br/>authN, rate limits, WAF, size limits]
    GW --> PAY[Payment service<br/>validation, tenant authZ,<br/>idempotency, state machine]
    PAY -->|token only| PSP[PSP]
    PAY --> DB[(Payments DB<br/>+ outbox + ledger)]
    DB -->|CDC / relay| K[Kafka]
    K --> LED[Ledger / reporting]
    K --> WH[Webhook dispatcher<br/>signed, retried]
    K --> FR[Fraud / monitoring]
    REC[Reconciliation job] --> DB
    REC --> PSPF[PSP settlement files]
```

## Interview questions

<details>
<summary>1. How do you minimise PCI DSS scope for a payment API?</summary>

Never let raw card data reach your servers: collect it with PSP-hosted fields, iframes or SDKs that tokenize directly at the PSP, and work only with tokens (or network tokens). Never store sensitive authentication data such as CVV. Keep any unavoidable cardholder data in a segmented environment with strong encryption and key management, and ensure logs, analytics and messages can't capture card data.
</details>

<details>
<summary>2. How do you ensure a payment request isn't tampered with or replayed?</summary>

TLS for transport, strong client authentication (scoped API keys, OAuth2 client credentials, mTLS), and request signing over the method, path, timestamp and body hash, verified in constant time with a timestamp tolerance and replay detection. Idempotency keys make legitimate retries safe and also neutralise replays of creation requests.
</details>

<details>
<summary>3. How would you design webhooks for payment events?</summary>

Generate events from an outbox, deliver them at least once via a dispatcher with exponential backoff and a dead-letter queue, sign each delivery with an HMAC over the timestamp and raw body, include event ids for dedupe and versions for ordering, use short timeouts, protect registered URLs against SSRF, support secret rotation, disable failing endpoints with notification, and offer an events API for backfill.
</details>

<details>
<summary>4. How do you handle a PSP timeout during authorisation?</summary>

Treat it as an unknown outcome: keep the payment pending, don't report failure to the customer as final, and query the PSP using your reference or idempotency key (or retry with the same PSP idempotency key so a duplicate can't be created). Update the state when the outcome is known (or a webhook arrives), and let reconciliation catch anything left.
</details>

<details>
<summary>5. How should money amounts be represented and validated?</summary>

As integers in minor units (or decimal strings) together with an ISO 4217 currency code, respecting each currency's exponent, never as floating point. Validate positivity, limits and supported currencies at the boundary, compute prices server-side for your own checkout, and enforce invariants such as "refunds ≤ captured" with atomic conditional updates in the database.
</details>

<details>
<summary>6. What controls protect payout flows?</summary>

Strong authentication with step-up MFA, a cooling period and notifications for payout bank account changes, maker-checker approval for large payouts, limits per merchant and per period, idempotency keys, sender-constrained credentials (mTLS) for partner payout APIs, fraud monitoring for unusual patterns, immutable audit logs, and reconciliation with bank statements.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A security review finds full card numbers in application logs.</summary>

Treat it as an incident: stop the leakage (fix the logging statement, add redaction filters), purge or secure the affected logs according to the incident process, assess access to those logs, and inform compliance. Then prevent recurrence: remove the code path that receives PANs (move to hosted fields or tokenization), add automated tests and log scanners that detect PAN patterns, and review other sinks (traces, Kafka topics, error trackers).
</details>

<details>
<summary>Scenario B: Design the end-to-end flow for a card payment with 3DS and manual capture.</summary>

Client collects card data in PSP-hosted fields → token. `POST /v1/payments` with an idempotency key and `capture=manual` → payment CREATED, PSP called with the token and our idempotency reference. If the PSP requires authentication → REQUIRES_ACTION with challenge data returned to the client. The client completes 3DS, the PSP confirms by webhook (verified signature, dedupe), and the payment becomes AUTHORIZED (conditional update). An outbox event goes to Kafka, and the merchant webhook is sent. When the order ships, `POST /v1/payments/{id}/capture` (idempotent, conditional AUTHORIZED → CAPTURED) produces ledger entries. Authorization expiry triggers a void. Daily reconciliation matches against the PSP settlement file.
</details>

## What an SDE-2 should know

- PCI DSS basics: CHD vs SAD, never storing CVV, scope reduction through tokenization, logging hygiene.
- Merchant authentication options and request signing with replay protection.
- Amount representation and validation, server-side pricing.
- Idempotency, state machines, conditional transitions, unknown outcomes, ledgers.
- 3DS/SCA and the `REQUIRES_ACTION` state.
- Secure webhook sending and receiving.
- Fraud controls, audit logging, reconciliation, secrets and key management.

## Quick revision summary

- Don't touch PANs: hosted fields, tokens. Never store CVV. Redact logs.
- TLS + scoped credentials (+ mTLS / signing for high value). Signatures over raw body + timestamp, constant-time compare, replay window.
- Integer minor units + ISO currency. Validate. Server-side prices.
- Mandatory idempotency keys. Explicit state machine with conditional updates. Unknown outcomes → query and reconcile.
- 3DS/SCA → `REQUIRES_ACTION`. Webhooks: signed, at-least-once, event ids, retries, SSRF-safe.
- Velocity limits, step-up for payout changes, maker-checker, audit logs, daily reconciliation, KMS/vault.

## Sources

- PCI Security Standards Council, PCI DSS document library (v4.0.1): https://www.pcisecuritystandards.org/document_library/
- PCI SSC, "PCI DSS v4.x: Information Supplement / FAQs" and summary of changes (via document library): https://www.pcisecuritystandards.org/standards/pci-dss/
- PCI SSC, Tokenization guidelines information supplement: https://www.pcisecuritystandards.org/documents/Tokenization_Guidelines_Info_Supplement.pdf
- EMVCo, EMV 3-D Secure: https://www.emvco.com/emv-technologies/3-d-secure/
- European Banking Authority, Regulatory technical standards on strong customer authentication (PSD2): https://www.eba.europa.eu/regulation-and-policy/payment-services-and-electronic-money/regulatory-technical-standards-on-strong-customer-authentication-and-secure-communication-under-psd2
- Stripe documentation, Webhook signatures: https://docs.stripe.com/webhooks#verify-events
- Stripe API reference, Idempotent requests: https://docs.stripe.com/api/idempotent_requests
- OWASP API Security Top 10 (2023): https://owasp.org/API-Security/editions/2023/en/0x11-t10/
- OWASP Logging Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html
- OWASP Secrets Management Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html
- AWS KMS concepts, Envelope encryption: https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html#enveloping
