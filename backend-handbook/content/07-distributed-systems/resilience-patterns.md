# Retries, Timeouts, Circuit Breakers and Bulkheads

**Priority: Must know.** These patterns decide whether a slow dependency causes a small blip or a full outage. You should explain each pattern's mechanism, how they combine (and in which order), the dangers (retry storms, timeouts that don't nest), and how to configure them with Resilience4j in Spring Boot. Kafka-specific retries are in [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md), and broader strategy in [Fault Tolerance and Graceful Degradation](fault-tolerance.md).

## Why these patterns exist: cascading failure

```mermaid
flowchart LR
    U[Users] --> A[Checkout API<br/>200 threads]
    A --> F[Fraud service<br/>slow: 30 s]
    A --> P[PSP]
    A --> DB[(DB)]
    Note[Every checkout thread waits 30 s on fraud.<br/>Threads, connections and memory run out.<br/>Checkout fails for everyone, even for steps not using fraud.<br/>Upstream callers of checkout then fail too.]
```

A slow dependency is worse than a dead one: requests don't fail fast, they **hold resources**. Without protection, the failure spreads upstream. Each pattern below limits the damage in a different way:

| Pattern | Protects against | Mechanism |
|---|---|---|
| **Timeout** | Waiting forever | Give up after a bounded time |
| **Retry** | Transient failures | Try again, with backoff |
| **Circuit breaker** | Hammering a failing dependency | Stop calling it for a while, fail fast |
| **Bulkhead** | One dependency exhausting shared resources | Cap concurrent calls per dependency |
| **Rate limiter** | Exceeding a dependency's or your own capacity | Cap calls per time unit |
| **Fallback** | User-visible failure | Return a degraded alternative |
| **Load shedding** | Your own overload | Reject excess work early |

## Timeouts

Every remote call needs a **connect timeout** and a **read (response) timeout**. Many clients default to infinite or very long values.

```java
@Bean
RestClient fraudClient(RestClient.Builder b) {
    var rf = new SimpleClientHttpRequestFactory();
    rf.setConnectTimeout(Duration.ofMillis(300));
    rf.setReadTimeout(Duration.ofMillis(800));
    return b.baseUrl("https://fraud.internal").requestFactory(rf).build();
}
```

Setting timeouts:

- Base them on the dependency's **latency distribution**: slightly above its p99 (or p99.9) under normal load, not on gut feel.
- **Nest them:** an outer layer must allow for inner timeouts and retries. If the gateway times out at 2 s but the service waits 3 s on a dependency, work continues after the client has given up (see [Request Path](../01-fundamentals/request-path.md)).
- **Deadline propagation:** pass the remaining time budget downstream (gRPC deadlines, a custom header) so deeper services don't keep working on requests that are already lost.
- Distinguish **connect** (should be short: tens to hundreds of ms within a region) from **read** timeouts.
- Database: `statement_timeout`, `@Transactional(timeout)`, and HikariCP `connectionTimeout` (see [Connection Pooling](../04-databases/connection-pooling.md)).
- **A timeout means "unknown outcome"**, not "failed". For non-idempotent operations, follow up with idempotent retries or status queries (see [Idempotency](idempotency.md)).

## Retries

### When to retry

| Retry | Don't retry |
|---|---|
| Connection refused or reset, timeouts **if the operation is idempotent** | 4xx client errors (400, 401, 403, 404, 409, 422) |
| 502, 503, 504 | Non-idempotent operations without an idempotency key |
| 429 **after** the `Retry-After` delay | Business failures (card declined) |
| Deadlocks, serialization failures (retry the whole transaction) | Errors that will recur (validation, bugs) |

### Backoff with jitter

Retrying immediately piles more load on a struggling dependency. Retrying in lockstep (all clients at 1 s, 2 s, 4 s) creates synchronised waves. Use **exponential backoff with jitter**:

```
full jitter:  sleep = random(0, min(cap, base × 2^attempt))
```

The AWS Architecture Blog analysis ("Exponential Backoff and Jitter", 2015) showed full jitter significantly reduces total work and completion time compared with plain exponential backoff under contention.

### Retry amplification

Retries multiply across layers. If each of 3 layers retries 3 times (4 attempts total), one user request can produce up to 4 × 4 × 4 = **64** attempts at the bottom, exactly when the bottom layer is overloaded.

Mitigations:

- **Retry at one layer**, usually the one closest to the failure or the edge, not at every hop.
- **Limit attempts** (2–3) and total time.
- **Retry budgets:** allow retries only up to a percentage of normal traffic (for example 10%) per client. gRPC and Envoy support this. Beyond the budget, fail fast.
- **Circuit breakers** stop retries when failure is systemic.

## Circuit breaker

A circuit breaker monitors calls to a dependency and **stops calling it when it's failing**, giving it time to recover and letting callers fail fast instead of waiting.

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: failure rate or slow-call rate ≥ threshold<br/>(after minimum number of calls)
    OPEN --> HALF_OPEN: wait duration elapsed
    HALF_OPEN --> CLOSED: trial calls succeed
    HALF_OPEN --> OPEN: trial calls fail
    note right of OPEN
      Calls rejected immediately
      (CallNotPermittedException)
      → fallback or fast error
    end note
```

- **Closed:** calls pass through. Outcomes are recorded in a **sliding window** (count-based: last N calls, or time-based: last N seconds).
- **Open:** once the failure rate (or the rate of slow calls) exceeds the threshold, calls are rejected immediately for a wait duration.
- **Half-open:** a limited number of trial calls are permitted. If they succeed, the breaker closes. Otherwise it opens again.

### Resilience4j defaults (verify for your version)

| Property | Default |
|---|---|
| `failureRateThreshold` | 50% |
| `slowCallRateThreshold` | 100% |
| `slowCallDurationThreshold` | 60 s |
| `slidingWindowType` / `slidingWindowSize` | COUNT_BASED / 100 |
| `minimumNumberOfCalls` | 100 |
| `waitDurationInOpenState` | 60 s |
| `permittedNumberOfCallsInHalfOpenState` | 10 |

These defaults are conservative for low-traffic services (100 calls before the breaker can open). Tune per dependency: lower `minimumNumberOfCalls` and `slidingWindowSize` for low-volume calls, and set `slowCallDurationThreshold` near your timeout so a slow dependency trips the breaker before it exhausts threads.

Configure **which exceptions count as failures**: business errors (card declined, 404) should not open the circuit, otherwise normal business outcomes cut off a healthy dependency.

## Bulkhead

Named after ship compartments: isolate resources so one failing part can't sink everything.

| Type | Mechanism | Notes |
|---|---|---|
| **Semaphore bulkhead** | Limit concurrent calls (permits). Excess calls wait briefly or are rejected | Lightweight. Calls run on the caller's thread. Good with virtual threads |
| **Thread-pool bulkhead** | Run calls on a dedicated bounded pool and queue | Isolates threads completely. Caller is freed. Adds hand-off cost |
| Separate connection pools | Per-dependency HTTP connection pools, separate DB pools for critical vs reporting work | Common in practice |
| Infrastructure | Separate deployments, cells or clusters for different tenants or features | Largest blast-radius reduction |

Example: the fraud service is allowed at most 40 concurrent calls from checkout. When it slows, at most 40 checkout threads wait on it. The rest keep serving and can use the fallback.

## Rate limiter (client-side)

Caps your outgoing call rate to respect a partner's limit (for example a PSP allowing 100 TPS). See [Rate Limiting](../01-fundamentals/rate-limiting.md) for algorithms.

## Fallbacks

What to return when the call fails or the circuit is open:

| Dependency | Possible fallback |
|---|---|
| Recommendations, personalisation | Generic or cached results |
| FX rates | Last known rate if younger than a maximum age, otherwise fail the quote |
| Fraud scoring | Rule-based score, or route to manual review, or (risk-based) decline high amounts |
| Loyalty points | Skip and award later via a queued event |
| PSP authorisation | **No fake success.** Fail clearly, or try a secondary PSP |

**Never fall back to an unsafe default for money:** a fallback that "approves" payments when fraud is down, or assumes success, turns an outage into financial loss. Fallbacks must be decided with the business.

## Load shedding and backpressure

- **Load shedding:** when your service is over capacity, reject some requests early (503 with `Retry-After`) to keep latency acceptable for the rest. Prioritise: shed analytics and low-priority traffic before payments.
- **Backpressure:** signal upstream to slow down (bounded queues, reactive streams, Kafka consumer pause). Unbounded queues hide overload until memory runs out.
- **Adaptive concurrency limits** (Netflix's concurrency-limits library, Envoy's adaptive concurrency) adjust the allowed in-flight count from observed latency.

## Combining patterns: order matters

Resilience4j's Spring Boot annotations apply in this default order (outermost first):

```
Retry ( CircuitBreaker ( RateLimiter ( TimeLimiter ( Bulkhead ( call ) ) ) ) )
```

- **Retry is outermost:** each attempt passes through the circuit breaker, so an open circuit stops retries immediately (`CallNotPermittedException` should not be retried, or only after a delay).
- The circuit breaker records each attempt's outcome, including timeouts.
- The bulkhead is innermost, limiting actual concurrent calls.

The order is configurable (`resilience4j.*.circuitBreakerAspectOrder` and similar). **Verify** in the Resilience4j documentation for your version.

```yaml
resilience4j:
  circuitbreaker:
    instances:
      fraud:
        sliding-window-type: TIME_BASED
        sliding-window-size: 30            # seconds
        minimum-number-of-calls: 20
        failure-rate-threshold: 50
        slow-call-duration-threshold: 700ms
        slow-call-rate-threshold: 50
        wait-duration-in-open-state: 15s
        permitted-number-of-calls-in-half-open-state: 5
        ignore-exceptions:
          - com.acme.fraud.FraudRejectedException        # business outcome, not a failure
  retry:
    instances:
      fraud:
        max-attempts: 2                                  # 1 retry
        wait-duration: 100ms
        enable-exponential-backoff: true
        exponential-backoff-multiplier: 2
        enable-randomized-wait: true                     # jitter
        retry-exceptions:
          - java.net.SocketTimeoutException
          - org.springframework.web.client.ResourceAccessException
        ignore-exceptions:
          - io.github.resilience4j.circuitbreaker.CallNotPermittedException
  bulkhead:
    instances:
      fraud:
        max-concurrent-calls: 40
        max-wait-duration: 10ms
```

```java
@Service
class FraudCheck {
    private final FraudClient client;
    FraudCheck(FraudClient client) { this.client = client; }

    @Retry(name = "fraud")
    @CircuitBreaker(name = "fraud", fallbackMethod = "fallback")
    @Bulkhead(name = "fraud")
    public FraudDecision score(PaymentRequest req) {
        return client.score(req);                     // client has connect/read timeouts configured
    }

    private FraudDecision fallback(PaymentRequest req, Throwable t) {
        return req.amountMinor() > 50_000 ? FraudDecision.manualReview() : FraudDecision.rulesOnly(req);
    }
}
```

These annotations are **proxy-based**: self-invocation bypasses them (see [AOP and Proxies](../03-spring-boot/aop-proxies.md)). `@TimeLimiter` applies only to asynchronous return types (`CompletableFuture`). For synchronous calls, rely on the HTTP client's own timeouts.

## Service mesh vs library

| | Library (Resilience4j) | Service mesh (Envoy/Istio) |
|---|---|---|
| Granularity | Per method, with business-aware fallbacks and exception classification | Per route, protocol-level (HTTP status, connection errors) |
| Language | JVM only | Any language |
| Fallbacks | Yes | No (can return an error, not business logic) |
| Visibility | Application metrics | Mesh metrics |
| Risk | Inconsistent configuration per service | Retry amplification if both mesh and app retry |

If you use both, **decide who retries**: typically the mesh handles connection-level retries with budgets, and the application handles business-aware fallbacks without duplicate retries.

## Observability

Export breaker states, failure and slow-call rates, retry counts, bulkhead saturation and fallback invocations (Resilience4j has Micrometer integration). Alert on breakers opening, retry rates rising and bulkheads saturating: they're early warnings of a dependency problem.

## Real-world backend examples

- **Checkout:** PSP call with a 3 s read timeout, no automatic retry of the charge itself (handled by idempotent status query), circuit breaker per PSP with failover to a secondary PSP, bulkhead of 100 concurrent calls.
- **Fraud scoring:** 800 ms timeout, one jittered retry, breaker with slow-call threshold, rule-based fallback for small amounts, manual review for large ones.
- **Notification provider:** asynchronous via Kafka, so breaker opening pauses the consumer rather than failing user requests.
- **Internal API gateway:** retry budget of 10%, no retries on POST without `Idempotency-Key`.

## Failure scenarios and edge cases

| Scenario | Effect | Fix |
|---|---|---|
| No timeouts | Thread and connection exhaustion, cascading outage | Timeouts everywhere |
| Retries at every layer | Retry storm, multiplied load | Retry at one layer, budgets |
| Retry without jitter | Synchronised waves | Full jitter |
| Retrying non-idempotent calls | Duplicate side effects | Idempotency keys or no retry |
| Breaker counts business errors | Healthy dependency cut off | Ignore business exceptions |
| Breaker thresholds too high for low traffic | Never opens | Lower minimum calls, time-based windows |
| Fallback approves payments | Financial loss | Safe fallbacks agreed with the business |
| Timeout shorter at the outer layer | Orphaned work, duplicate effects on retry | Nested timeouts, deadline propagation |

## Common mistakes and misconceptions

- **"Retries improve reliability."** Only for transient failures, with backoff and limits. Otherwise they amplify outages.
- **"A timeout means the operation failed."** It means unknown.
- **"Circuit breakers fix slow dependencies."** They protect *you*. The dependency still needs fixing.
- **Same timeout for every dependency.**
- **Annotations on private methods or self-invocations.**
- **Retrying on `CallNotPermittedException`.**

## Interview questions

<details>
<summary>1. How does a circuit breaker work?</summary>

It wraps calls to a dependency and records outcomes in a sliding window. While closed, calls pass. When the failure rate or slow-call rate exceeds a threshold (after a minimum number of calls), it opens and rejects calls immediately for a wait duration, so callers fail fast and the dependency gets breathing room. Then it moves to half-open and allows a few trial calls. Success closes it, failure reopens it. Combined with fallbacks it keeps the caller responsive.
</details>

<details>
<summary>2. How do you design retries safely?</summary>

Retry only transient failures, and only idempotent operations (or those protected by idempotency keys). Use exponential backoff with full jitter, cap attempts and total time, respect `Retry-After`, retry at a single layer rather than at every hop, use retry budgets, and don't retry when a circuit breaker is open. Monitor retry rates.
</details>

<details>
<summary>3. What is a bulkhead and why use it?</summary>

It caps the resources (concurrent calls, threads, connections) a single dependency can consume, so a slow or failing dependency can only tie up its own share, leaving the rest of the service functional. Implementations include semaphores, dedicated thread pools, separate connection pools, or separate deployments.
</details>

<details>
<summary>4. How should timeouts be chosen?</summary>

From the dependency's latency distribution (slightly above normal p99), with short connect timeouts and appropriate read timeouts, nested so outer layers wait longer than inner layers plus retries, and with deadlines propagated downstream. Treat a timeout as an unknown outcome and reconcile non-idempotent operations.
</details>

<details>
<summary>5. In which order should retry, circuit breaker and bulkhead be applied?</summary>

Typically retry outermost, then circuit breaker, then rate limiter and time limiter, then bulkhead innermost (Resilience4j's default aspect order). The breaker sees every attempt, an open breaker immediately stops further retries, and the bulkhead bounds real concurrency.
</details>

<details>
<summary>6. What is retry amplification?</summary>

When several layers each retry failed calls, the number of attempts multiplies (3 layers × 3 retries can produce dozens of attempts per user request), so an overloaded dependency gets even more load exactly when it's struggling. Mitigate by retrying at one layer, limiting attempts, using budgets and circuit breakers.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A recommendations service slows to 10 s responses and the entire product page API goes down.</summary>

The page API has no (or long) timeouts and shares its thread pool with all calls, so threads pile up waiting on recommendations. Add an aggressive timeout (for example 200 ms), a circuit breaker with a slow-call threshold, a bulkhead limiting concurrent recommendation calls, and a fallback of cached or empty recommendations, since the page is useful without them.
</details>

<details>
<summary>Scenario B: After a PSP incident, the PSP reports your traffic spiked 8x during their outage.</summary>

Retry amplification: clients, gateway and service all retried, without jitter or budgets. Consolidate retries to one layer, add jittered backoff and a retry budget, put a circuit breaker per PSP so the outage results in fast failures (or failover to a backup PSP), and make charge retries idempotent with PSP idempotency keys or status queries.
</details>

## What an SDE-2 should know

- Cascading failure mechanics and what each pattern contributes.
- Timeouts: connect vs read, nesting, deadline propagation, unknown outcomes.
- Retries: what to retry, backoff with jitter, amplification, budgets.
- Circuit breaker states and tuning, exception classification.
- Bulkheads, rate limiters, fallbacks (and unsafe fallbacks for money), load shedding.
- Resilience4j configuration and decorator order. Library vs mesh.

## Quick revision summary

- Slow dependencies hold resources → cascading failure.
- Timeouts everywhere, nested, propagated. Timeout = unknown outcome.
- Retry transient + idempotent only. Exponential backoff + full jitter. One layer. Budgets.
- Circuit breaker: closed → open (threshold) → half-open (trials). Ignore business exceptions.
- Bulkhead caps concurrency per dependency. Fallbacks must be safe for money.
- Resilience4j order: Retry(CircuitBreaker(RateLimiter(TimeLimiter(Bulkhead(call))))).

## Sources

- Resilience4j documentation, CircuitBreaker (states, defaults): https://resilience4j.readme.io/docs/circuitbreaker
- Resilience4j documentation, Retry: https://resilience4j.readme.io/docs/retry
- Resilience4j documentation, Bulkhead: https://resilience4j.readme.io/docs/bulkhead
- Resilience4j documentation, Getting started with Spring Boot 3 (aspect order): https://resilience4j.readme.io/docs/getting-started-3
- AWS Architecture Blog, "Exponential Backoff And Jitter": https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
- AWS Builders' Library, "Timeouts, retries and backoff with jitter": https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/
- Google SRE Book, "Handling Overload" and "Addressing Cascading Failures": https://sre.google/sre-book/handling-overload/
- Martin Fowler, CircuitBreaker: https://martinfowler.com/bliki/CircuitBreaker.html
- Michael Nygard, *Release It!*, 2nd edition, stability patterns (book).
- Envoy documentation, Retry budgets and circuit breaking: https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking
