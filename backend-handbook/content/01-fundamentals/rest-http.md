# REST, HTTP Methods and Status Codes

**Priority: Must know.** "Is PUT idempotent?", "401 or 403?", "What does REST actually mean?" appear in nearly every backend loop. Correct answers also set up the idempotency and payment-API discussions later.

## What REST is

**REST** (Representational State Transfer) is an architectural style described in Roy Fielding's doctoral dissertation. It is a set of constraints for networked systems, not a protocol and not a synonym for "JSON over HTTP". The constraints:

| Constraint | Meaning | Consequence |
|---|---|---|
| Client-server | Separate UI concerns from data/logic concerns | Independent evolution |
| Stateless | Each request carries all information needed to process it. No server-side session context between requests | Horizontal scaling, simple failover. Larger requests (tokens each time) |
| Cacheable | Responses declare whether they can be cached | Less load, lower latency |
| Uniform interface | Resources identified by URIs, manipulated through representations, self-descriptive messages, and hypermedia as the engine of application state (HATEOAS) | Decoupled clients and servers |
| Layered system | Clients cannot tell whether they talk to the origin or an intermediary | Proxies, CDNs, gateways |
| Code on demand (optional) | Server can send executable code | Rarely relevant |

### Resources and representations

A **resource** is a conceptual thing (`payment 42`, `the list of orders for customer 7`) identified by a URI. A **representation** is a concrete serialization of its current state (JSON, XML). The same resource can have several representations selected through content negotiation (`Accept` header).

### Richardson Maturity Model

A practical yardstick for "how RESTful":

| Level | Description | Example |
|---|---|---|
| 0 | One endpoint, one method, an RPC tunnel | `POST /api` with an action in the body |
| 1 | Individual resources | `/payments/42` |
| 2 | Correct HTTP verbs and status codes | `GET /payments/42`, `POST /payments` returns 201 |
| 3 | Hypermedia controls (links drive navigation) | Responses contain links like `"cancel": {"href": ...}` |

Most production APIs sit at level 2. Level 3 (HATEOAS) is rare in practice, and saying "most of our APIs are level 2" is an honest, acceptable answer. Do not claim that an API is "not REST" simply because it lacks HATEOAS in a casual conversation, but you should know the distinction.

## HTTP message anatomy

```
POST /v1/payments HTTP/1.1
Host: api.example.com
Authorization: Bearer eyJ...
Content-Type: application/json
Idempotency-Key: 7f1b2e4c-...

{"orderId":"o-123","amount":"1999","currency":"INR"}
```

```
HTTP/1.1 201 Created
Location: /v1/payments/pay_789
Content-Type: application/json

{"id":"pay_789","status":"AUTHORIZED"}
```

Request line (method, target, version), headers, optional body. Response: status line, headers, optional body. Headers carry metadata for caching, content negotiation, authentication, conditional requests, and more.

## Methods: safe, idempotent, cacheable

Definitions (RFC 9110):

- **Safe:** the request is read-only in intent. It should not change server state that the client is accountable for.
- **Idempotent:** *sending the same request N times has the same intended effect on server state as sending it once.* It says nothing about the response being identical. A second `DELETE` may return 404 where the first returned 204, and it is still idempotent.
- **Cacheable:** responses may be stored and reused.

| Method | Purpose | Safe | Idempotent | Typical body |
|---|---|---|---|---|
| GET | Retrieve a representation | Yes | Yes | No |
| HEAD | Like GET without body | Yes | Yes | No |
| OPTIONS | Capabilities, CORS preflight | Yes | Yes | Rare |
| POST | Create, or process (non-idempotent by default) | No | No | Yes |
| PUT | Replace the resource at a known URI, or create it there | No | Yes | Yes (full representation) |
| PATCH | Partial update | No | Not guaranteed | Yes (a patch document) |
| DELETE | Remove | No | Yes | Usually no |

Details worth remembering:

- **PUT vs POST for creation.** `PUT /orders/42` means "make the resource at this URI look like this body". The client picks the identifier. `POST /orders` lets the server assign the identifier. Repeating the PUT yields the same state, so it is idempotent. Repeating the POST creates another order.
- **PATCH** is idempotent only if the patch is. `{"status":"CANCELLED"}` (JSON Merge Patch, RFC 7396) applied twice gives the same result. A JSON Patch (RFC 6902) operation such as "add an item to an array" or an increment operation is not idempotent.
- **GET must not change state.** Prefetchers, crawlers and retries assume it is safe. A `GET /approve?id=5` link is a real vulnerability and bug.
- **DELETE** idempotency is about state: the resource is gone after the first call and stays gone.
- **Making POST idempotent** is done with an application-level `Idempotency-Key` (see [Idempotency](../07-distributed-systems/idempotency.md)). The key is a convention, standardised in a draft, not a core HTTP mechanism. At the time of writing the IETF `Idempotency-Key` header is an Internet-Draft, so describe it as a widely used convention (Stripe, others) and verify its status.

Why it matters operationally: HTTP clients, proxies and gateways **may automatically retry idempotent requests** after a connection failure. If you declare a method idempotent, it must really be. If it is not, a retry duplicates the effect.

## Status codes

Classes: 1xx informational, 2xx success, 3xx redirection, 4xx client error, 5xx server error.

### Success

| Code | Use |
|---|---|
| 200 OK | Success with a body |
| 201 Created | New resource created. Include `Location` header with its URI |
| 202 Accepted | Request accepted, processing not finished. Return a status resource or job id |
| 204 No Content | Success, no body (typical for DELETE and PUT) |
| 206 Partial Content | Range responses |

### Redirection and caching

| Code | Use |
|---|---|
| 301 / 308 | Permanent redirect (308 preserves the method) |
| 302 / 307 | Temporary redirect (307 preserves the method) |
| 304 Not Modified | Conditional request matched, use your cached copy |

### Client errors

| Code | Use | Notes |
|---|---|---|
| 400 Bad Request | Malformed syntax, invalid parameters | |
| 401 Unauthorized | **Not authenticated**: missing or invalid credentials | Despite the name. Include `WWW-Authenticate` |
| 403 Forbidden | Authenticated but **not permitted** | Re-authenticating will not help |
| 404 Not Found | No such resource (or deliberately hidden) | Returning 404 instead of 403 can avoid leaking the existence of a resource |
| 405 Method Not Allowed | Method not supported on this resource | Include `Allow` header |
| 406 / 415 | Cannot produce the requested type / unsupported request media type | |
| 408 | Request took too long to arrive | |
| 409 Conflict | Request conflicts with current state: duplicate key, version conflict, invalid state transition | |
| 410 Gone | Permanently removed | |
| 412 Precondition Failed | `If-Match` or similar failed (optimistic locking) | |
| 422 Unprocessable Content | Syntactically valid but semantically invalid (validation errors) | Many teams use 400 for this. Be consistent |
| 428 Precondition Required | Server requires a conditional request | |
| 429 Too Many Requests | Rate limited. Include `Retry-After` | RFC 6585 |

### Server errors

| Code | Use |
|---|---|
| 500 Internal Server Error | Unhandled server fault |
| 501 Not Implemented | Functionality not supported |
| 502 Bad Gateway | Proxy got an invalid response from the upstream |
| 503 Service Unavailable | Temporarily unable (overload, maintenance). `Retry-After` helps |
| 504 Gateway Timeout | Proxy did not get a timely response from the upstream |

### 401 vs 403, 400 vs 422, 404 vs 409

- **401** means "I don't know who you are". **403** means "I know who you are, and you may not do this".
- **400** versus **422**: both are acceptable for validation failures. 400 for requests the server cannot parse, 422 for well-formed requests that fail business validation. Pick one convention and document it.
- **409** for state conflicts (creating a duplicate, updating a stale version), **404** when the identified resource does not exist.

### Errors: use a standard format

RFC 9457 "Problem Details for HTTP APIs" (which replaced RFC 7807) defines `application/problem+json` with `type`, `title`, `status`, `detail`, `instance` and extension members. Spring Framework 6 supports it natively with `ProblemDetail` (see [Exception Handling and Validation](../03-spring-boot/exceptions-validation.md)).

```json
{
  "type": "https://api.example.com/problems/insufficient-funds",
  "title": "Insufficient funds",
  "status": 422,
  "detail": "Account balance 450 is below the required 1999.",
  "instance": "/v1/payments/pay_789"
}
```

Never leak stack traces, SQL, internal hostnames or class names in error bodies.

## Conditional requests, ETags and caching

- **ETag** is an opaque version identifier of a representation.
- **GET with `If-None-Match: "v7"`:** if unchanged, the server answers `304 Not Modified` with no body. Saves bandwidth, still costs a round trip.
- **PUT with `If-Match: "v7"`:** if the current version differs, the server answers `412 Precondition Failed`. This is **optimistic concurrency control over HTTP**. It stops two clients from silently overwriting each other (the lost update problem). Compare with JPA's `@Version` (see [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)).
- **Cache-Control:** `max-age`, `no-store` (never store, appropriate for sensitive data such as balances), `no-cache` (store, but revalidate before reuse), `private` vs `public`, `immutable`.
- A common misreading: `no-cache` does not mean "do not cache".

## Real-world backend example: payments API

| Operation | Request | Response |
|---|---|---|
| Create payment | `POST /v1/payments` with `Idempotency-Key` | `201` with `Location`, or `202` if the processor is asynchronous |
| Fetch payment | `GET /v1/payments/{id}` | `200` with status |
| Capture authorised payment | `POST /v1/payments/{id}/capture` | `200`, or `409` if not in a capturable state |
| Refund | `POST /v1/payments/{id}/refunds` | `201` |
| Cancel | `POST /v1/payments/{id}/cancel` | `200`. Actions that are not simple CRUD are often modelled as sub-resources or verbs |
| List | `GET /v1/payments?customerId=...&limit=50&cursor=...` | `200` (see [API Design](api-design.md)) |

Not everything maps cleanly to CRUD. "Capture" and "cancel" are state transitions. Modelling them as `POST` on a sub-resource or action endpoint is common and pragmatic. Avoid forcing them into a `PATCH` of a status field if business rules (and audit) differ per transition.

## Spring implementation

```java
@RestController
@RequestMapping("/v1/payments")
class PaymentController {

    private final PaymentService service;

    PaymentController(PaymentService service) { this.service = service; }

    @PostMapping
    ResponseEntity<PaymentResponse> create(
            @RequestHeader("Idempotency-Key") String key,
            @Valid @RequestBody CreatePaymentRequest request) {
        PaymentResponse created = service.create(key, request);
        URI location = URI.create("/v1/payments/" + created.id());
        return ResponseEntity.created(location).body(created);   // 201 + Location
    }

    @GetMapping("/{id}")
    ResponseEntity<PaymentResponse> get(@PathVariable String id) {
        PaymentResponse p = service.get(id);                      // throws NotFound -> 404
        return ResponseEntity.ok()
                .eTag("\"" + p.version() + "\"")
                .body(p);
    }

    @PutMapping("/{id}")
    ResponseEntity<PaymentResponse> update(
            @PathVariable String id,
            @RequestHeader("If-Match") String ifMatch,
            @Valid @RequestBody UpdatePaymentRequest request) {
        // service compares versions, throws PreconditionFailed -> 412
        return ResponseEntity.ok(service.update(id, ifMatch, request));
    }
}
```

## Failure scenarios and edge cases

| Scenario | Why | Mitigation |
|---|---|---|
| Duplicate resource after client retry on POST | Timeout was ambiguous | Idempotency keys, return stored result |
| Lost update on concurrent PUT | No version check | `ETag` / `If-Match` or a version field returning 409 or 412 |
| Intermediary retries a "safe" GET that mutates | GET not safe in implementation | Never mutate on GET |
| Sensitive data cached by a shared proxy | Missing `Cache-Control: no-store` or `private` | Set explicit cache headers on authenticated responses |
| 200 with an error body | Hides failure from clients, monitoring, retries | Use correct codes. Monitoring depends on them |
| Large unpaginated lists | Timeouts, memory pressure | Pagination limits (see [API Design](api-design.md)) |
| 5xx for client validation mistakes | Alerts fire, clients retry | Return 4xx for client faults |
| Retrying 4xx | Pointless, may amplify load | Retry only on transient errors (5xx, 429 with backoff, network failures) |

## Performance and scalability considerations

- Cacheable GETs and conditional requests reduce load dramatically. Immutable resources can use long `max-age`.
- Compress responses (`gzip`, `br`) for text payloads, with attention to CPU and to compression-related security issues (BREACH) when mixing secrets and attacker-controlled input in compressed responses over TLS.
- Chatty APIs (many sequential calls to render one screen) pay RTT multiples. Provide composite endpoints, field selection, or use a BFF (backend for frontend).
- Statelessness means authentication cost is paid on every request: use signed tokens verified locally rather than a database lookup each time, or cache session lookups.

## Trade-offs and alternatives

| Style | Strengths | Weaknesses | Use when |
|---|---|---|---|
| REST/JSON | Ubiquitous, cacheable, tooling | Over/under-fetching, weak contracts without OpenAPI | Public and partner APIs, CRUD-like domains |
| gRPC | Strong typing, streaming, efficient binary format, HTTP/2 | Poor browser support, less human-debuggable | Internal service-to-service |
| GraphQL | Client picks fields, one round trip for composites | Caching harder, query cost control, N+1 on the server | Varied clients with different data needs |
| Messaging / events | Decoupling, buffering | Eventual consistency | Asynchronous workflows. See [Sync vs Async](sync-vs-async.md) |

## Common mistakes and misconceptions

- **"REST means JSON over HTTP."** It is a set of constraints.
- **"PUT and PATCH are the same."** PUT replaces the whole representation. PATCH sends changes.
- **"Idempotent means same response."** It means same server-state effect.
- **"POST is always unsafe to retry."** Not with an idempotency key.
- **"401 is for authorisation failures."** That is 403.
- **"Return 200 with `success: false`."** It breaks generic clients, caches, monitoring and retries.
- **"`no-cache` disables caching."** It forces revalidation. `no-store` disables storage.
- **Verbs in URLs for CRUD (`/getUser`).** Use nouns and let methods carry meaning. Action sub-resources for real state transitions are acceptable.
- **Putting secrets or PII in query strings.** URLs are logged by proxies and stored in history.

## Interview questions

<details>
<summary>1. What makes an API RESTful? Is a JSON HTTP API automatically REST?</summary>

REST is defined by constraints: client-server, stateless, cacheable, uniform interface, layered system. A JSON-over-HTTP API that uses resource URIs, standard methods and status codes, and is stateless gets you most of the way (Richardson level 2). Strictly, the uniform interface includes hypermedia (HATEOAS), which most real APIs omit. In practice teams aim for consistent, predictable resource-oriented design.
</details>

<details>
<summary>2. Which HTTP methods are idempotent, and why does it matter?</summary>

GET, HEAD, OPTIONS, PUT and DELETE are idempotent. POST and PATCH are not guaranteed to be. It matters because clients, proxies and libraries retry idempotent requests automatically after network failures. If a non-idempotent operation is exposed as PUT or a retried POST runs twice, you duplicate effects such as charges. When POST must be retried, use idempotency keys.
</details>

<details>
<summary>3. Difference between PUT and PATCH? Is PATCH idempotent?</summary>

PUT replaces the resource with the supplied representation, so repeats yield the same state. PATCH applies a partial change. Whether it is idempotent depends on the patch semantics: setting fields to values (Merge Patch) is idempotent, whereas append or increment operations are not.
</details>

<details>
<summary>4. 401 vs 403?</summary>

401: the request lacks valid authentication credentials, so the client should authenticate (and the response should carry `WWW-Authenticate`). 403: the client is authenticated but lacks permission, and retrying with the same identity will not help. Some systems return 404 instead of 403 to avoid revealing that a resource exists.
</details>

<details>
<summary>5. 400 vs 422 vs 409 for a failed request?</summary>

400 for malformed or unparseable requests. 422 for well-formed requests that fail semantic validation (field rules). 409 when the request is valid but conflicts with current state (duplicate, stale version, illegal state transition, such as capturing a payment that is already refunded). Many APIs collapse 400 and 422 into one. Consistency and documentation matter more than which one you choose.
</details>

<details>
<summary>6. How do you prevent lost updates over a REST API?</summary>

Use optimistic concurrency: return an `ETag` or version with the resource, require `If-Match` on updates, and respond `412` (or `409` with a version field) when the version has changed. On the server, back it with a version column (`@Version` in JPA) so the check is atomic at the database. Pessimistic locking over HTTP is rarely appropriate because clients can disappear while holding locks.
</details>

<details>
<summary>7. How do you design an endpoint for a long-running operation?</summary>

Return `202 Accepted` with a `Location` header (or body) pointing to a status resource, such as `/v1/payouts/po_1/status`. The client polls it, or receives a webhook or event when done. The status resource returns `200` with states like `PENDING`, `SUCCEEDED`, `FAILED`, and on completion may redirect (`303`) to the final resource. Combine with idempotency so repeated submissions return the same job.
</details>

<details>
<summary>8. What does Cache-Control: no-cache mean?</summary>

A cache may store the response but must revalidate it with the origin (typically via `ETag`) before reuse. `no-store` instructs caches not to store the response at all. For sensitive, user-specific data use `no-store` (and `private`).
</details>

<details>
<summary>9. How would you evolve an API without breaking clients?</summary>

Make only backward-compatible changes within a version: add optional fields and new endpoints, never remove or repurpose fields, and require clients to ignore unknown fields. For breaking changes, introduce a new version and run both with a deprecation policy (`Sunset` header, communication, usage telemetry). See [API Design](api-design.md).
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Your mobile client sometimes shows "payment failed" but the customer's card was charged. Which API contract fixes address this?</summary>

The failure was a client-visible timeout or a 5xx on a request that actually succeeded. Fix: mandatory `Idempotency-Key` on `POST /payments` with server-side dedupe returning the original result, `GET /payments/{id}` (and lookup by idempotency key or order id) so the client can reconcile before showing failure, `202` plus polling or webhook for slow processors, and clear 5xx vs 4xx semantics so the client knows whether to retry. Timeouts must be coordinated (see [Request Path](request-path.md)).
</details>

<details>
<summary>Scenario B: Two support agents edit the same customer profile at the same time and one overwrites the other. Fix at the API level.</summary>

Add an `ETag` (derived from a version column) to `GET` responses and require `If-Match` on `PUT`/`PATCH`. When the stored version differs, return `412 Precondition Failed` and have the client reload and merge. In Spring, back it with `@Version` so concurrent commits are rejected by the database. Return `428` if the header is missing and you want to enforce it.
</details>

<details>
<summary>Scenario C: A monitoring dashboard shows a 99.9% success rate, but customers report failures. What API design flaw might hide errors?</summary>

Returning `200 OK` with error details in the body (or catching all exceptions and returning 200). Success rate derived from status codes is then meaningless. Use accurate status codes with problem-details bodies, and also measure business-level outcomes (payments authorised vs declined) separately from HTTP success.
</details>

## What an SDE-2 should know

- REST constraints, Richardson levels, and an honest view of HATEOAS in practice.
- Safe vs idempotent vs cacheable per method, and the retry implications.
- The common status codes and the 401/403, 400/422/409 distinctions.
- Conditional requests for caching and optimistic concurrency.
- Problem Details error format, `202` for async, `Location` for creation.
- How to make a payment POST safe to retry.

## Quick revision summary

- REST = constraints, not just JSON over HTTP. Most APIs are Richardson level 2.
- Idempotent means same *effect*, not same response. PUT and DELETE are idempotent, POST is not, PATCH depends.
- 401 not authenticated, 403 not allowed, 409 conflict, 422 semantic validation, 429 rate limited.
- ETag with If-Match gives optimistic concurrency (412 on mismatch). If-None-Match gives 304.
- `no-cache` revalidates, `no-store` never stores.
- Use RFC 9457 problem details. Never return 200 for errors.
- Retry only idempotent requests, or POST with an idempotency key.

## Sources

- RFC 9110, HTTP Semantics (methods, status codes, conditional requests): https://www.rfc-editor.org/rfc/rfc9110
- RFC 9111, HTTP Caching: https://www.rfc-editor.org/rfc/rfc9111
- RFC 9457, Problem Details for HTTP APIs: https://www.rfc-editor.org/rfc/rfc9457
- RFC 6585, Additional HTTP Status Codes (429, 428): https://www.rfc-editor.org/rfc/rfc6585
- RFC 7396, JSON Merge Patch: https://www.rfc-editor.org/rfc/rfc7396
- RFC 6902, JSON Patch: https://www.rfc-editor.org/rfc/rfc6902
- Fielding, "Architectural Styles and the Design of Network-based Software Architectures", chapter 5 (REST): https://ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm
- Martin Fowler, Richardson Maturity Model: https://martinfowler.com/articles/richardsonMaturityModel.html
- IETF draft, The Idempotency-Key HTTP Header Field: https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
- Stripe API, idempotent requests: https://docs.stripe.com/api/idempotent_requests
- Spring Framework, REST exception handling (`ProblemDetail`): https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-ann-rest-exceptions.html
