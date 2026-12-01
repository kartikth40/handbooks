# Rate Limiting Algorithms

**Priority: Must know.** Rate limiter design is both a standalone question ("design a rate limiter") and a building block of every public API. You should be able to compare the algorithms, show the atomicity problem in a distributed implementation, and say what happens when the limiter itself fails.

## What it is and why it exists

**Rate limiting** caps how many requests a caller may make in a time window. Related terms:

| Term | Meaning |
|---|---|
| Rate limiting | Reject (or delay) requests beyond an allowed rate per key |
| Throttling | Slow down or queue requests instead of rejecting. Often used loosely as a synonym |
| Quota | A larger budget, such as 1M calls per month per plan |
| Load shedding | The server drops work to protect itself, regardless of who sent it |
| Backpressure | Signalling upstream to slow down (bounded queues, reactive streams, TCP windows) |

Why you need it:

- **Protect capacity:** one noisy client must not starve others (fairness, multi-tenancy).
- **Contain abuse:** credential stuffing, scraping, enumeration, denial of service. This is item API4 (unrestricted resource consumption) in the [OWASP API Top 10](../08-api-security/owasp-api-top10.md).
- **Control cost:** downstream calls (card network, SMS) are metered.
- **Enforce commercial plans.**
- **Stability:** limits prevent overload from turning into a cascading failure.

## Design questions to answer first

1. **Who is limited?** API key, user, tenant, IP, or a combination. IP limits are weak behind NAT and trivially bypassed by botnets.
2. **What is limited?** Requests, bytes, cost units (expensive endpoints count more), concurrent requests.
3. **Where is it enforced?** CDN or edge, API gateway, per service, per endpoint.
4. **Hard or soft?** Reject immediately, or allow bursts.
5. **What happens when the limiter is down?** Fail open or fail closed.
6. **What do clients see?** `429` plus guidance.

## Algorithms

### Fixed window counter

Count requests in discrete windows (for example per minute). Reset at the boundary.

- State per key: one counter and a window id.
- **Flaw:** a client can send the full limit at the end of one window and the full limit at the start of the next, so up to **2x the limit** passes in a short span around the boundary.
- Pros: simple, cheap, easy in Redis (`INCR` plus `EXPIRE`).

### Sliding window log

Store the timestamp of every request in the window. On a request, drop timestamps older than the window, then count.

- Exact. No boundary burst.
- State: O(limit) per key. Expensive for high limits.

### Sliding window counter

Approximate the sliding window using two fixed-window counters: current and previous, weighted by how far into the current window you are.

```
estimated = current + previous * (1 - elapsedFractionOfCurrentWindow)
```

- Small state (two numbers), smooths the boundary problem.
- Approximation assumes requests in the previous window were evenly distributed.

### Token bucket

A bucket holds up to `capacity` tokens. Tokens are added at a steady `refillRate`. Each request consumes a token. No tokens means rejection.

```mermaid
flowchart LR
    R[Refill: r tokens/sec] --> B((Bucket<br/>capacity C))
    Q[Request] --> B
    B -->|token available| A[Allow, consume 1]
    B -->|empty| D[Reject 429]
```

- **Allows bursts** up to `capacity` while enforcing an average rate of `refillRate`.
- State: two numbers per key (tokens, last refill timestamp). Refill is computed lazily on each request: `tokens = min(C, tokens + (now - last) * rate)`.
- The standard choice for public APIs (used in many cloud and payment platforms) because bursts are natural.

### Leaky bucket

Requests enter a queue (the bucket) that drains at a constant rate. If the queue is full, new requests are dropped.

- Output is **smooth** at a constant rate, which is good for protecting a downstream system with strict throughput limits.
- Adds queueing latency. Implemented as a queue (shaping) or as a "meter" equivalent to a token bucket without the burst allowance.

### Concurrency limiter

Limits the number of **in-flight** requests per key or service (a semaphore), regardless of rate. Better than a rate limit for protecting resources where work duration varies, such as expensive queries. Resilience4j's Bulkhead is this idea.

### Comparison

| Algorithm | Burst handling | Accuracy | Memory per key | Typical use |
|---|---|---|---|---|
| Fixed window | Allows 2x at boundaries | Low | Tiny | Simple quotas, coarse limits |
| Sliding log | Exact | Exact | High | Low limits requiring precision |
| Sliding counter | Smoothed | Approximate | Tiny | Good general default |
| Token bucket | Controlled burst | Exact average rate | Tiny | Public API gateways |
| Leaky bucket | Smoothed output | Exact | Queue | Shaping traffic to a fragile downstream |
| Concurrency limit | By in-flight count | Exact | Counter | Protecting expensive resources |

## Distributed rate limiting

With many gateway or service instances, per-instance counters do not enforce a global limit (limit 100/min with 10 instances effectively allows up to 1000/min). Options:

| Approach | How | Trade-off |
|---|---|---|
| Central store (Redis) | All instances check and update a shared counter or bucket | Accurate, adds a network hop and a dependency |
| Local limit = global / N | Each instance enforces its share | No dependency, inaccurate with uneven traffic or scaling |
| Hybrid | Local token reservations replenished from a central store in batches | Fewer round trips, slightly looser accuracy |
| Sticky routing | Route a key to one instance (consistent hashing) | Accurate and local, but couples to routing and failover |

### The atomicity problem

A naive implementation does `GET` then `SET`, so two concurrent requests both read "9 of 10 used" and both proceed. Another flawed pattern is `INCR` followed by a separate `EXPIRE`: if the process crashes between them, the key never expires and the client is blocked forever. Solutions: use atomic commands, or run the whole check as a **Lua script** (Redis executes a script atomically, with no other command interleaving).

Token bucket in Redis with Lua:

```lua
-- KEYS[1] = bucket key
-- ARGV[1] = capacity, ARGV[2] = refill tokens per second, ARGV[3] = now (ms), ARGV[4] = cost
local capacity = tonumber(ARGV[1])
local rate     = tonumber(ARGV[2])
local now      = tonumber(ARGV[3])
local cost     = tonumber(ARGV[4])

local data   = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts     = tonumber(data[2])
if tokens == nil then tokens = capacity; ts = now end

local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + (elapsed / 1000.0) * rate)

local allowed = 0
if tokens >= cost then tokens = tokens - cost; allowed = 1 end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
-- expire idle buckets once they would be full again
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / rate * 1000) * 2)
return { allowed, math.floor(tokens) }
```

Calling it from Spring:

```java
@Component
class RedisTokenBucket {
    private final StringRedisTemplate redis;
    private final RedisScript<List> script =
        RedisScript.of(new ClassPathResource("token-bucket.lua"), List.class);

    RedisTokenBucket(StringRedisTemplate redis) { this.redis = redis; }

    boolean tryAcquire(String key, int capacity, double refillPerSec) {
        List<?> r = redis.execute(script, List.of("rl:" + key),
            String.valueOf(capacity), String.valueOf(refillPerSec),
            String.valueOf(System.currentTimeMillis()), "1");
        return r != null && ((Long) r.get(0)) == 1L;
    }
}
```

Notes on this design:

- The caller's clock supplies `now`, so clock skew between application servers shifts refill timing slightly. Reading the time in Redis (`redis.call('TIME')`) removes that, and is permitted in scripts on modern Redis versions (effects-based replication). **Verify** against the Redis documentation for your version.
- In **Redis Cluster**, all keys of a script must hash to the same slot. Single-key buckets satisfy this naturally.
- Atomicity holds on a single Redis node. Failover to a replica can lose the latest counter updates (asynchronous replication), so counts can be slightly forgiving after failover. For rate limiting this is normally acceptable.
- Libraries exist: **Bucket4j** (token bucket with Redis and other backends), **Resilience4j RateLimiter** (an in-process limiter for protecting *outbound* calls and local resources), and gateway features such as Spring Cloud Gateway's Redis rate limiter filter, Envoy's rate limit service, and NGINX `limit_req`.

## What clients should see

On rejection return **`429 Too Many Requests`** (RFC 6585) with:

- `Retry-After`: seconds to wait or an HTTP date.
- Optionally limit metadata headers. Common conventions are `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`. An IETF draft standardises `RateLimit-*` headers. **Verify** its status before citing it as a standard.
- A problem-details body with a stable error code.

Clients should respond with **exponential backoff and jitter** and honour `Retry-After`. Otherwise synchronized retries create "thundering herd" spikes. See [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).

Use **503 with `Retry-After`** when the *server* is overloaded (load shedding), and **429** when *this client* exceeded its allowance.

## Placement

```mermaid
flowchart LR
    C[Clients] --> E[CDN / WAF<br/>coarse IP limits, bot filtering]
    E --> G[API gateway<br/>per API key and plan]
    G --> S[Service<br/>per endpoint and cost limits]
    S --> D[(Downstream with own limits<br/>client-side limiter / bulkhead)]
```

Layered limits: cheap coarse protection at the edge, identity-aware plan limits at the gateway, fine-grained business limits in the service (for example "5 failed payment attempts per card per hour"), and client-side limiters for third-party APIs you call.

## Real-world examples

- **Payments API:** per-merchant token bucket (burst for flash sales, sustained average), stricter limits on `POST /payments` than on `GET`, and per-card velocity limits as a fraud control.
- **Login endpoint:** limit by account and by IP to slow credential stuffing, with progressive delays or lockouts.
- **Calling a card network that allows 50 TPS:** a client-side limiter or queue (leaky bucket behaviour) so you never exceed their cap.
- **SMS/OTP sending:** strict per-user and per-number limits to prevent toll fraud and abuse.

## Failure scenarios and edge cases

| Scenario | Impact | Mitigation |
|---|---|---|
| Redis unavailable | Limiter cannot decide | Choose fail-open (availability) for general APIs, fail-closed for abuse-sensitive endpoints such as OTP. Add a local fallback limiter and circuit breaker |
| Hot key (one huge tenant) | Single Redis shard bottleneck | Local batching of tokens, key sharding, per-tenant instances |
| Clock skew | Incorrect refill or windows | Use Redis `TIME`, or windows that tolerate skew |
| Race on read-modify-write | Over-admission | Atomic Lua or `INCR` semantics |
| `INCR` without `EXPIRE` | Permanent block | Set TTL atomically (Lua, or `SET key 1 EX 60 NX` first then `INCR`) |
| Limit by IP behind a proxy | Everyone shares one IP, or the attacker spoofs `X-Forwarded-For` | Trust the header only from known proxies, rate limit on authenticated identity |
| Retry storm after 429 | Larger synchronized waves | `Retry-After`, jittered backoff, retry budgets |
| Autoscaling changes instance count | Local per-instance limits drift | Central limits or recompute shares |
| Limiter adds latency | Every request pays a Redis round trip | Pipeline, co-locate Redis, local token caching |

## Performance and scalability considerations

- One Redis round trip per request is typically sub-millisecond within a region, but it adds up under heavy load and is a dependency. Local caching of "blocked until" decisions saves lookups for already-blocked keys.
- Memory scales with active keys, so expire idle keys.
- Batch token acquisition (take 10 tokens at a time) to cut calls for very high throughput clients.
- Run rate limiting **before** expensive work such as authentication lookups or body parsing when possible. Cheap rejection is the goal.

## Trade-offs

| Decision | Choice A | Choice B |
|---|---|---|
| Accuracy vs cost | Exact (log, central store) | Approximate (sliding counter, local shares) |
| Failure mode | Fail-open: availability | Fail-closed: protection |
| Burst policy | Token bucket: tolerate bursts | Leaky bucket: smooth output |
| Placement | Gateway: central and consistent | In-service: aware of business cost |

## Common mistakes and misconceptions

- "Rate limiting equals security." It reduces abuse but does not replace authentication or validation.
- Implementing `GET` then `SET` and assuming it is safe.
- Limiting only by IP.
- No limit on expensive endpoints (exports, search) because "request count is low".
- Returning 500 or 403 for rate-limited requests, which confuses clients and monitoring.
- Forgetting that retries from clients count against the limit.
- Treating fixed window as accurate.
- Setting limits without measuring real traffic first.

## Interview questions

<details>
<summary>1. Explain token bucket and how it differs from leaky bucket.</summary>

A token bucket accumulates tokens at a constant rate up to a capacity. Each request spends tokens, so bursts up to capacity are allowed while the long-term average is capped at the refill rate. A leaky bucket pushes requests through a queue that drains at a fixed rate, so output is smooth and bursts are absorbed as delay (or dropped when the queue is full). Token bucket protects *you* while tolerating bursts, leaky bucket protects a downstream that needs a constant rate.
</details>

<details>
<summary>2. What is wrong with fixed window counters?</summary>

At a window boundary a client can use the full allowance at the end of the old window and again at the start of the new one, giving up to twice the limit within a short period. Sliding window counters or token buckets smooth this.
</details>

<details>
<summary>3. How do you implement a distributed rate limiter?</summary>

Keep state in Redis keyed by client identity. Make check-and-update atomic with a Lua script (or atomic commands) so concurrent instances cannot over-admit. Use token bucket or sliding window counter. Return 429 with `Retry-After`. Decide fail-open vs fail-closed for Redis outages, protect against hot keys by batching tokens locally, set TTLs on keys, and monitor limiter latency and rejection rates.
</details>

<details>
<summary>4. Why does INCR followed by EXPIRE have a bug?</summary>

They are two commands. A crash or network failure after `INCR` but before `EXPIRE` leaves a counter without TTL, so the client is blocked permanently. Fix by making them atomic: a Lua script, a transaction, or `SET key 0 EX 60 NX` first, then `INCR`.
</details>

<details>
<summary>5. Fail-open or fail-closed when the limiter store is down?</summary>

It depends on what the limit protects. For general API traffic, failing open preserves availability and the downstream usually survives for a short time. For abuse-sensitive operations (OTP, login, password reset, payment attempts per card) failing closed, or falling back to a stricter local limiter, is safer. State the choice explicitly and add alerts.
</details>

<details>
<summary>6. How would you rate limit per customer across 20 gateway instances without a central bottleneck?</summary>

Hybrid approach: each instance requests a batch of tokens from a central store and spends them locally, refilling when depleted. Or consistent-hash customers to instances so each customer's counter is local. Both trade some precision for fewer round trips. Pure local `limit / 20` shares work only when traffic is evenly balanced.
</details>

<details>
<summary>7. 429 vs 503?</summary>

429: this client exceeded its allowance, so it should slow down. 503: the service is temporarily unable to handle requests, typically due to overload or maintenance, regardless of the client. Both may carry `Retry-After`.
</details>

<details>
<summary>8. How do clients behave correctly when throttled?</summary>

Respect `Retry-After`, use exponential backoff with jitter, cap retries, and avoid retrying non-idempotent requests without an idempotency key. They should also spread scheduled jobs to avoid synchronized spikes.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Design rate limiting for a public payments API with 10,000 merchants, plans with different limits, and flash-sale bursts.</summary>

Identify callers by API key (merchant id). Use a token bucket per merchant per endpoint class: capacity sized for flash-sale bursts, refill equal to the plan's sustained rate. Store state in Redis with a Lua script, enforced at the gateway. Return 429 with `Retry-After` and limit headers. Apply cost weights (a refund or batch call spends more tokens). Add per-card and per-IP velocity limits as fraud controls at the service level. Fail open with a local fallback for read endpoints, and fail closed (or stricter) for abuse-sensitive endpoints. Monitor per-merchant rejection rates and allow temporary overrides for events.
</details>

<details>
<summary>Scenario B: After you add a limiter, a partner's retry logic makes traffic worse. Why, and what do you change?</summary>

The partner retries immediately and without backoff, so each 429 produces more requests, keeping the bucket empty and amplifying load. Return `Retry-After`, document backoff with jitter expectations, add a lenient burst allowance, and optionally penalise abusive retry behaviour with temporary blocks. For your own clients, implement retry budgets and circuit breakers.
</details>

<details>
<summary>Scenario C: Your service calls a card network limited to 100 requests per second per merchant. Bursts above it get rejected, causing failed payments.</summary>

Apply client-side rate limiting (token or leaky bucket) per merchant before calling out, queueing short bursts with a bounded wait rather than failing immediately. Use backpressure upstream: respond `202` and process asynchronously through a queue consumed at the allowed rate when immediacy is not required. Monitor queue depth and reject with `503`/`429` when the wait would exceed the user-facing timeout.
</details>

## What an SDE-2 should know

- Compare fixed window, sliding window, token bucket and leaky bucket, including the boundary-burst flaw.
- Implement a distributed limiter atomically (Redis + Lua) and reason about its failure modes.
- Choose identities and placement (edge, gateway, service, client-side).
- Return 429 with `Retry-After`, and know client backoff with jitter.
- Distinguish rate limiting, throttling, load shedding, and backpressure.

## Quick revision summary

- Fixed window: simple, 2x boundary burst. Sliding log: exact, heavy. Sliding counter: cheap approximation.
- Token bucket: bursts allowed, average capped. Leaky bucket: smooth output.
- Distributed: shared atomic store (Redis Lua), hybrid batching, or local shares.
- Never read-then-write. Never `INCR` and `EXPIRE` separately.
- 429 + `Retry-After` for clients over limit. 503 for server overload.
- Decide fail-open or fail-closed per endpoint. Limit by identity, not just IP.

## Sources

- RFC 6585, 429 Too Many Requests: https://www.rfc-editor.org/rfc/rfc6585
- RFC 9110, `Retry-After`: https://www.rfc-editor.org/rfc/rfc9110
- IETF draft, RateLimit header fields for HTTP: https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/
- Stripe engineering, "Scaling your API with rate limiters": https://stripe.com/blog/rate-limiters
- Redis documentation, Lua scripting and EVAL: https://redis.io/docs/latest/develop/interact/programmability/eval-intro/
- Redis documentation, rate limiting pattern (INCR): https://redis.io/docs/latest/commands/incr/
- Bucket4j: https://bucket4j.com/
- Resilience4j RateLimiter: https://resilience4j.readme.io/docs/ratelimiter
- Spring Cloud Gateway, RequestRateLimiter filter: https://docs.spring.io/spring-cloud-gateway/reference/spring-cloud-gateway-server-webflux/gatewayfilter-factories/requestratelimiter-factory.html
- AWS Builders' Library, "Timeouts, retries and backoff with jitter": https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/
