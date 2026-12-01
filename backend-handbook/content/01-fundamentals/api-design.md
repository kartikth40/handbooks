# API Design: Versioning, Pagination, Filtering

**Priority: Must know.** Pagination, versioning and error design are the practical heart of API design interviews. Security aspects are in [Module 08](../08-api-security/authn-authz.md). This chapter covers the contract itself.

## What good API design is

An API is a long-lived contract with clients you do not control. Good design makes the common case easy, makes misuse hard, and lets you change the implementation (and sometimes the contract) without breaking anyone. Most design decisions are about **compatibility**, **predictability** and **failure behaviour**.

## Resource modelling and naming

- Use **nouns, plural, lowercase, hyphenated** for collections: `/v1/payments`, `/v1/payment-methods`.
- Nest only to express real ownership, and limit depth: `/v1/customers/{id}/payments` is fine. `/v1/a/{id}/b/{id}/c/{id}/d` is not. Offer a top-level resource with filters instead.
- Use opaque **identifiers** (UUIDs, prefixed ids like `pay_8f3k`) and never expose auto-increment keys. Sequential ids leak volume and invite enumeration.
- Model state transitions as sub-resources or actions when they carry business rules: `POST /payments/{id}/capture`.
- Use consistent field naming (`camelCase` or `snake_case`, not both), ISO 8601 UTC timestamps (`2025-03-01T10:15:30Z`), ISO 4217 currency codes.
- **Money**: never use floating point. Use integer minor units (`amount: 1999, currency: "INR"` meaning 19.99) or a decimal string, and document which. In Java use `long` or `BigDecimal`.
- Keep request and response **DTOs separate from entities**. Exposing JPA entities couples the API to the schema and leaks fields.

## Backward compatibility rules

| Change | Compatible? |
|---|---|
| Add a new optional request field | Yes |
| Add a field to a response | Yes, if clients ignore unknown fields |
| Add a new endpoint or enum value in a response | Usually yes. Adding enum values can break strict clients |
| Remove or rename a field | No |
| Change a field's type or meaning | No |
| Make an optional field required | No |
| Tighten validation | No (technically) |
| Change default behaviour | No |

Postel-style robustness: servers should ignore unknown request fields only if you accept the risk of silent typos. Clients should always ignore unknown response fields. In Jackson, `FAIL_ON_UNKNOWN_PROPERTIES` is disabled by default in Spring Boot's configured `ObjectMapper`.

## Versioning

| Strategy | Example | Pros | Cons |
|---|---|---|---|
| URI path | `/v1/payments` | Visible, cache- and router-friendly, easy to document | "Not pure REST", version spreads into every URL |
| Header | `X-API-Version: 2` or `Accept-Version` | Clean URLs | Hidden, harder to test in a browser, caches need `Vary` |
| Media type | `Accept: application/vnd.example.v2+json` | Aligned with content negotiation, per-representation versioning | Complex for clients |
| Query parameter | `?version=2` | Easy | Pollutes URLs, caching problems |
| Date-based | Stripe style: pin account to a version date | Fine-grained, gradual migration | Needs infrastructure to maintain transformations |

Practical advice: URI path versioning is the most common and perfectly acceptable. **Version rarely.** Prefer evolving additively. When you deprecate:

1. Announce with a timeline, and track usage per client.
2. Return `Deprecation`/`Sunset` information (the `Sunset` header is RFC 8594) and log which clients still call the old version.
3. Remove only after usage reaches zero or the deadline passes.

Spring Framework 7 / Boot 4 add first-class API versioning support in Spring MVC. In Boot 3.x you implement it with request mapping conditions or path prefixes. **Verify** against your Spring version.

## Pagination

Never return an unbounded collection. A list endpoint must enforce a **maximum page size** (for example 100) and a default.

### Offset pagination

`GET /payments?page=3&size=20` becomes SQL:

```sql
SELECT * FROM payments ORDER BY created_at DESC LIMIT 20 OFFSET 40;
```

Strengths: simple, supports "jump to page N" and total counts. Weaknesses:

1. **Cost grows with offset.** The database must produce and discard the first `OFFSET` rows. `OFFSET 1000000` reads a million rows (an index can make the walk cheaper but not free).
2. **Unstable under writes.** If a row is inserted or deleted while the client pages, rows shift: items appear twice or are skipped.
3. A total count (`SELECT COUNT(*)`) is a separate query and can itself be expensive on large tables (PostgreSQL has to visit rows because of MVCC).

### Keyset (seek, cursor) pagination

Instead of "skip N rows", say "give me the rows after the last one I saw":

```sql
-- First page
SELECT id, created_at, amount FROM payments
ORDER BY created_at DESC, id DESC
LIMIT 20;

-- Next page: the client sends the last (created_at, id) it saw
SELECT id, created_at, amount FROM payments
WHERE (created_at, id) < (:lastCreatedAt, :lastId)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

With an index on `(created_at DESC, id DESC)` the database seeks directly to the position and reads 20 entries: **cost is independent of how deep you are**. Results are stable under inserts.

Requirements and caveats:

- The sort key must be **unique and deterministic**. Add a tie-breaker (`id`), otherwise rows with equal `created_at` can be skipped or duplicated.
- No random access to "page 57". Only next (and previous with reversed ordering).
- Sorting by multiple user-selectable columns needs an index per sort order.
- The row-value comparison `(a, b) < (x, y)` is standard SQL. PostgreSQL optimises it with a matching index. In MySQL, verify with `EXPLAIN` that the index is used, otherwise expand the condition into `a < x OR (a = x AND b < y)`.
- Cursors should be **opaque** to clients (base64 of the keys, optionally signed) so you can change internals. Do not let clients tamper with arbitrary SQL fragments.

Response shape:

```json
{
  "data": [ { "id": "pay_1", "amount": 1999 } ],
  "nextCursor": "eyJjIjoiMjAyNS0wMy0wMVQxMDoxNTozMFoiLCJpIjoicGF5XzEifQ",
  "hasMore": true
}
```

Alternatively use `Link` headers (RFC 8288) with `rel="next"`.

### Comparison

| | Offset | Keyset (cursor) |
|---|---|---|
| Deep pages | Slow, degrades linearly | Constant time with the right index |
| Consistency under writes | Duplicates and gaps | Stable |
| Jump to arbitrary page | Yes | No |
| Total count | Possible, can be expensive | Usually omitted or approximate |
| Implementation | Trivial | Needs a unique ordered key and an index |
| Best for | Admin UIs, small datasets | Feeds, large tables, exports, APIs for machines |

A hybrid is common: cursor for machine clients, offset for admin screens with bounded depth.

### Spring Data support

```java
// Offset: Page runs an extra COUNT query. Slice only fetches size+1 to know if there's a next page.
Page<Payment>  findByCustomerId(String customerId, Pageable pageable);
Slice<Payment> findByStatus(Status status, Pageable pageable);

// Keyset scrolling (Spring Data 3.1+): Window<T> with a ScrollPosition
Window<Payment> findFirst20ByCustomerIdOrderByCreatedAtDescIdDesc(
        String customerId, ScrollPosition position);

// usage
Window<Payment> first = repo.findFirst20By...("c1", ScrollPosition.keyset());
Window<Payment> next  = repo.findFirst20By...("c1", first.positionAt(first.size() - 1));
```

Notes: `Page` is convenient but its count query can be costly. Prefer `Slice` when you do not need the total. `Window` and `ScrollPosition` exist for keyset scrolling in modules that support it (JPA and MongoDB at the time of writing). **Verify** support and exact method signatures in the Spring Data reference for your version.

MongoDB equivalent: use `skip`/`limit` for small offsets, and range queries on an indexed field (usually `_id` or a compound key) for keyset pagination. `skip` has the same linear cost problem.

## Filtering, sorting, field selection

- **Filtering:** `GET /payments?status=CAPTURED&createdFrom=2025-01-01&createdTo=2025-01-31`. Keep a whitelist of filterable fields, all backed by indexes you have thought about.
- **Sorting:** `?sort=-createdAt` or `?sort=createdAt:desc`. Whitelist sortable fields. Arbitrary sorts on unindexed columns are a denial-of-service vector.
- **Field selection:** `?fields=id,status,amount` reduces payload size.
- **Search:** full-text search belongs in a dedicated engine (Elasticsearch/OpenSearch) or database FTS, not `LIKE '%term%'` on a large table.
- Beware **unbounded date ranges** and **expensive filter combinations**. Enforce limits and timeouts.
- Never build SQL by concatenating filter strings. Use parameterised queries or the Criteria API / Specifications.

## Bulk and partial operations

- Bulk create/update: `POST /payments/batch` with per-item results. Use `207 Multi-Status`-style bodies or a custom envelope, and define atomic vs best-effort semantics explicitly. Limit batch size.
- Partial update: `PATCH` with JSON Merge Patch for simple cases.
- Prefer **idempotent** designs for anything retried: `PUT` with client-chosen ids, or POST with an idempotency key.

## Errors, validation and observability contracts

- Use RFC 9457 problem details (see [REST, HTTP Methods and Status Codes](rest-http.md)). Include a stable machine-readable `type` or `code`. Clients should branch on codes, not on message text.
- Validation errors list each field and reason.
- Return and log a **correlation or request id** (`X-Request-Id`, or the trace id). Support teams rely on it.
- Rate-limit headers and `Retry-After` (see [Rate Limiting](rate-limiting.md)).
- Document with **OpenAPI**. It gives contract tests, client generation and a review artefact. See [Contract Testing](../09-testing-performance/contract-testing.md).

## Long-running and asynchronous operations

Pattern: `POST /exports` returns `202 Accepted` with `Location: /exports/exp_1`. The client polls `GET /exports/exp_1` for state, or you call a webhook. Offer both polling and webhooks. Webhooks need signing, retries, and idempotent handling on the receiver. See [Secure Payment API Design](../08-api-security/secure-payment-api.md).

## Real-world example: order and payment APIs

```mermaid
flowchart LR
    Client -->|POST /v1/orders<br/>Idempotency-Key| Orders
    Orders -->|201 Location /v1/orders/o_1| Client
    Client -->|POST /v1/orders/o_1/payments| Payments
    Payments -->|202 + payment status URL| Client
    Payments -.->|webhook payment.succeeded| Client
    Client -->|GET /v1/orders?status=PAID&cursor=...| Orders
```

Design decisions visible here: idempotency keys on creation, `202` plus webhook for asynchronous processing, cursor pagination for listing, resource-oriented URLs with versioning.

## Failure scenarios and edge cases

| Scenario | Impact | Mitigation |
|---|---|---|
| Client sends `size=100000` | Memory blow-up, slow query | Enforce a server-side max |
| Deep offset on a large table | Slow queries, DB load | Keyset pagination, cap offset |
| Same timestamp for many rows | Skipped or duplicate rows in keyset paging | Add a unique tie-breaker to sort and cursor |
| Rows inserted while paging | Offset pages shift | Keyset, or snapshot ids |
| Cursor tampering | Unexpected queries or data exposure | Opaque, signed cursors, re-authorise on each call |
| Breaking field change deployed | Client crashes | Contract tests, additive changes, versioning |
| Enum value added | Strict clients fail to deserialize | Document that clients must handle unknown values |
| Sorting on non-indexed column | Full scans | Whitelist sort fields |

## Performance and scalability considerations

- Index every filter and sort combination you expose, in the order used. See [Indexes and B+Trees](../04-databases/indexes-btree.md).
- Avoid `COUNT(*)` on every list call. Return `hasMore`, an approximate count, or compute counts asynchronously.
- Use projection DTOs to avoid loading entire entities. Avoid N+1 queries in list endpoints (see [JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)).
- Cache stable GET responses and use ETags.
- Compress large responses and consider streaming for exports.

## Trade-offs

| Decision | Option | Trade-off |
|---|---|---|
| Versioning | URI vs header | Discoverability vs URL cleanliness |
| Pagination | Offset vs cursor | Flexibility vs scalability and stability |
| Response size | Sparse vs verbose | Client convenience vs payload and coupling |
| Strict vs lenient validation | Reject unknown fields | Early error detection vs forward-compatibility |
| Granularity | Fine-grained endpoints vs composite | Chattiness vs coupling to UI needs |

## Common mistakes and misconceptions

- Exposing database entities and auto-increment ids directly.
- Using offset pagination on large tables and calling it "fine in testing".
- Sorting by a non-unique column in a cursor scheme.
- Changing a response field's meaning without a version.
- Floating point for money.
- Returning arrays at the top level of a JSON response, which prevents adding fields (metadata, cursors) later. Wrap in an object.
- Treating PATCH as free-form and unvalidated.
- Using verbs for CRUD and nouns for actions inconsistently.
- Believing versioning replaces careful additive evolution. Versions multiply maintenance cost.

## Interview questions

<details>
<summary>1. Offset vs cursor pagination: compare and recommend.</summary>

Offset (`LIMIT n OFFSET m`) is simple and allows jumping to a page and showing totals, but cost grows with the offset because the database walks and discards rows, and results shift when data changes between requests (duplicates or gaps). Cursor/keyset pagination filters by the last seen key (`WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT n`), uses an index to seek, has constant cost per page and stable results, but only supports next/previous and needs a unique sort key. For feeds, exports and large tables I choose keyset, and offset only for bounded admin UIs.
</details>

<details>
<summary>2. Why must the keyset sort include a unique tie-breaker?</summary>

If many rows share the same sort value (for example the same `created_at` second), the condition `created_at < last` skips all rows with that value that were not on the previous page, and `<=` duplicates them. Adding `id` makes the ordering total, so "after (created_at, id)" is unambiguous.
</details>

<details>
<summary>3. How do you version an API, and when should you create a new version?</summary>

Pick one visible mechanism (usually the URI path) and treat versions as a last resort. Make additive, backwards-compatible changes inside a version. Create a new version only for breaking changes, run versions in parallel, track which clients use the old one, announce deprecation with a date and headers, and retire after the window. Keep implementation shared behind adapters so versions do not fork the whole codebase.
</details>

<details>
<summary>4. Which API changes are breaking?</summary>

Removing or renaming fields or endpoints, changing types or semantics, making optional input required, tightening validation, changing error codes clients rely on, and changing defaults. Adding optional request fields and new response fields is non-breaking if clients tolerate unknown fields.
</details>

<details>
<summary>5. Why not expose JPA entities directly from controllers?</summary>

It couples the public contract to your schema, so internal refactors become breaking changes. It can leak sensitive fields, trigger lazy-loading problems during serialization (`LazyInitializationException`, N+1 queries), and makes mass-assignment attacks possible when binding requests onto entities. Use DTOs, and map explicitly.
</details>

<details>
<summary>6. How should money be represented in an API?</summary>

As an integer in the smallest currency unit with an ISO 4217 currency code, or as a decimal string with explicit scale. Never as a binary floating-point number, which cannot represent most decimal fractions exactly. Note currencies with different minor-unit exponents (JPY has 0, KWD has 3).
</details>

<details>
<summary>7. How do you protect list endpoints from abuse?</summary>

Default and maximum page size, whitelist of filter and sort fields backed by indexes, query timeouts, rate limiting per client, limits on date ranges, authorization filters applied in the query (not after fetching), and monitoring of slow endpoints. See [Rate Limiting](rate-limiting.md) and [OWASP API Top 10](../08-api-security/owasp-api-top10.md) (unrestricted resource consumption).
</details>

<details>
<summary>8. Page vs Slice in Spring Data. When do you use which?</summary>

`Page` includes the total count and so triggers an extra `COUNT` query, useful when the UI needs total pages. `Slice` fetches one extra row to tell whether another page exists and skips the count. On large tables prefer `Slice` or keyset scrolling.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: An "orders list" endpoint with offset pagination takes 6 seconds for page 5000. How do you fix it without breaking existing clients?</summary>

Confirm with `EXPLAIN` that the DB reads and discards millions of rows. Add keyset pagination as a new mode (`cursor` parameter), backed by a composite index on the sort key plus id. Keep offset for backwards compatibility but cap the maximum offset or page, return a deprecation notice, and migrate clients over time. Avoid `COUNT(*)` on every request.
</details>

<details>
<summary>Scenario B: A partner integrates with your payments API and their parser breaks when you add a new status `PARTIALLY_REFUNDED`. What went wrong, and how do you prevent it?</summary>

A new enum value is additive, but the partner used a strict enum without an "unknown" fallback. Prevention: document that enum sets are open and clients must handle unknown values, publish changes in a changelog ahead of time, use contract tests with partners where feasible, and gate new states behind a version or an opt-in flag when the client base is not under your control.
</details>

<details>
<summary>Scenario C: Design the list endpoint for transactions of an account with millions of rows, filterable by date range and type, sortable by time.</summary>

`GET /v1/accounts/{id}/transactions?from=&to=&type=&limit=50&cursor=`. Sort by `(booked_at DESC, id DESC)`, index `(account_id, booked_at DESC, id DESC)` (plus `type` if selective), keyset query with the cursor, max limit 200, authorisation by `account_id` in the predicate, rate limit and query timeout, opaque signed cursor, response with `nextCursor` and `hasMore`, no total count (provide approximate count separately if needed).
</details>

## What an SDE-2 should know

- Resource naming, DTOs vs entities, ids, money and time representation.
- What is breaking vs non-breaking, and how to version and deprecate.
- Offset vs keyset pagination internals and the tie-breaker requirement.
- Filtering and sorting safely and efficiently, with index awareness.
- Standard error format, correlation ids, async operations with `202`.

## Quick revision summary

- Additive changes are free. Breaking changes require a version and a deprecation process.
- Always paginate with a max size. Offset costs O(offset), keyset costs O(page).
- Keyset needs a unique total ordering and a matching index.
- Whitelist filters and sorts. Index them. Never concatenate SQL.
- Money: integer minor units or decimal strings. Time: ISO 8601 UTC. Ids: opaque.
- Wrap collections in an object. Use problem details for errors.

## Sources

- Use The Index, Luke, "Paging Through Results" (offset vs seek method): https://use-the-index-luke.com/sql/partial-results/fetch-next-page
- Spring Data Commons reference, repository query methods (paging, scrolling): https://docs.spring.io/spring-data/commons/reference/repositories/query-methods-details.html
- RFC 8288, Web Linking (`Link` header): https://www.rfc-editor.org/rfc/rfc8288
- RFC 8594, The Sunset HTTP Header Field: https://www.rfc-editor.org/rfc/rfc8594
- RFC 9457, Problem Details for HTTP APIs: https://www.rfc-editor.org/rfc/rfc9457
- Stripe API reference, pagination and versioning: https://docs.stripe.com/api/pagination and https://docs.stripe.com/api/versioning
- Spring Framework reference, API versioning (Framework 7): https://docs.spring.io/spring-framework/reference/web/webmvc-versioning.html
- PostgreSQL documentation, row constructor comparison: https://www.postgresql.org/docs/current/functions-comparisons.html#ROW-WISE-COMPARISON
