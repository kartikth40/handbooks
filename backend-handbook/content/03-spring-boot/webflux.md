# WebFlux and Reactive Programming

**Priority: Awareness.** You should know what Spring WebFlux is, how its execution model differs from Spring MVC, when it's worth the complexity, and why virtual threads changed that calculation. Deep Reactor operator knowledge is rarely expected unless the team uses it.

## What it is

**Spring WebFlux** is Spring's non-blocking web stack, built on **Project Reactor** and the **Reactive Streams** specification. It runs on Netty by default (or Servlet 3.1+ containers in non-blocking mode).

| | Spring MVC | Spring WebFlux |
|---|---|---|
| Model | Thread per request, blocking I/O | Event loop, non-blocking I/O |
| Threads | Hundreds (Tomcat pool) or virtual threads | A few event loop threads (≈ CPU cores) |
| Return types | Objects, `ResponseEntity` | `Mono<T>` (0..1), `Flux<T>` (0..N) |
| Data access | JDBC, JPA (blocking) | R2DBC, reactive MongoDB, reactive Redis, `WebClient` |
| Context | ThreadLocal (security, transactions, MDC) | Reactor `Context` (propagated through the pipeline) |
| Debugging | Normal stack traces | Fragmented stack traces across operators |

## Why it exists

With blocking I/O, each concurrent request ties up a thread while waiting. Reactive, non-blocking I/O lets a few threads multiplex many connections: when a request waits on I/O, its thread processes other work. It also provides **backpressure** (subscribers signal how many items they can handle), which is useful for streaming.

## How it works

```mermaid
flowchart LR
    C[Many client connections] --> EL[Netty event loop threads<br/>~1 per core]
    EL -->|non-blocking| WC[WebClient call]
    EL -->|non-blocking| R2[R2DBC query]
    WC -. completion signal .-> EL
    R2 -. completion signal .-> EL
```

```java
@RestController
class QuoteController {
    private final WebClient fx;
    private final WebClient fees;

    @GetMapping("/v1/quotes/{merchantId}")
    Mono<Quote> quote(@PathVariable String merchantId, @RequestParam BigDecimal amount) {
        Mono<FxRate> rate = fx.get().uri("/rates/INR-USD").retrieve().bodyToMono(FxRate.class)
                              .timeout(Duration.ofMillis(500));
        Mono<FeeSchedule> fee = fees.get().uri("/fees/{m}", merchantId).retrieve().bodyToMono(FeeSchedule.class)
                                    .timeout(Duration.ofMillis(500));
        return Mono.zip(rate, fee).map(t -> Quote.of(amount, t.getT1(), t.getT2()));  // both calls in parallel
    }
}
```

Nothing happens until something **subscribes**. The framework subscribes to the returned `Mono` and writes the response when it emits.

## The golden rule: never block the event loop

Calling a blocking API (JDBC, a blocking HTTP client, `Thread.sleep`, `.block()`) on an event loop thread stalls every request served by that thread. Use non-blocking drivers end to end. If you must call blocking code, offload it with `subscribeOn(Schedulers.boundedElastic())`. **BlockHound** detects blocking calls in tests.

## When to use which

| Use WebFlux when | Prefer MVC (possibly with virtual threads) when |
|---|---|
| Very high concurrency of long-lived connections (streaming, SSE, WebSockets, API gateways) | Typical CRUD and business services |
| End-to-end non-blocking stack available (R2DBC, reactive Mongo, WebClient) | You depend on JPA/JDBC or blocking libraries |
| Backpressure and stream processing are core requirements | The team is not experienced with reactive programming |
| Building gateways or proxies (Spring Cloud Gateway is reactive) | Debuggability and simplicity matter most |

**Virtual threads** (Java 21, see [Virtual Threads](../02-java-jvm/virtual-threads.md)) give MVC services cheap blocking with high concurrency, which removes the main reason many teams adopted WebFlux. WebFlux remains strong for streaming and backpressure-heavy workloads.

`WebClient` can be used from Spring MVC applications too, but for blocking code the newer `RestClient` (Spring 6.1) is simpler.

## Error handling and context

- Errors are **signals** in the pipeline, not thrown exceptions. Handle them with `onErrorResume` (fallback), `onErrorMap` (translate) and `retryWhen(Retry.backoff(3, Duration.ofMillis(100)))`. `@ControllerAdvice` still works for errors that reach the framework.
- **Timeouts** belong on every remote call (`.timeout(...)`), as in MVC.
- **Context**: security (`ReactiveSecurityContextHolder`), transactions (`TransactionalOperator` or `@Transactional` with a reactive transaction manager) and tracing use Reactor `Context`. For MDC and Micrometer tracing, enable `Hooks.enableAutomaticContextPropagation()` (Reactor 3.5.3+ with the context-propagation library). See [Logging, Metrics and Tracing](../11-observability-cicd/three-pillars.md).

## Failure scenarios

| Failure | Symptom | Cause and fix |
|---|---|---|
| Throughput collapses under moderate load, CPU low | Event loop threads blocked (thread dump shows `reactor-http-nio-*` in JDBC or socket reads) | Blocking call on the event loop. Use a reactive driver or `boundedElastic`; add BlockHound to tests |
| Request does nothing, no error | The `Mono` was created but never subscribed (for example a fire-and-forget call whose result was ignored) | Return or compose the publisher; avoid `subscribe()` inside handlers |
| Memory grows with a slow client on a streaming endpoint | Unbounded buffering (`onBackpressureBuffer()` without limits) | Bounded buffers, `limitRate`, or drop/latest strategies |
| Logs and traces lose the trace ID | ThreadLocal MDC not propagated across operators | Automatic context propagation |

## Trade-offs

| | WebFlux | MVC with virtual threads |
|---|---|---|
| Concurrency per resource | Very high | High |
| Code style | Functional pipelines, harder to read and debug | Imperative, normal stack traces |
| Ecosystem | Needs reactive drivers end to end | Works with JDBC, JPA and most libraries |
| Backpressure and streaming | First-class | Manual |
| Hiring and onboarding | Fewer engineers fluent in Reactor | Familiar to most Java engineers |

## Common mistakes and misconceptions

- **"Reactive is faster."** It improves resource efficiency under high concurrency. Per-request latency isn't lower, and CPU-bound work gains nothing.
- **Blocking inside reactive pipelines.**
- **Mixing JPA with WebFlux** and calling it reactive.
- **Forgetting that ThreadLocal-based context** (MDC, `SecurityContextHolder`) doesn't work the same way. Reactor `Context` and context propagation are needed.
- **Calling `.block()` in production code paths.**

## Interview questions

<details>
<summary>1. How does WebFlux differ from Spring MVC?</summary>

MVC uses a thread per request with blocking I/O. WebFlux uses a small number of event loop threads with non-blocking I/O and Reactor types (`Mono`, `Flux`), so a thread is never held while waiting for I/O. WebFlux needs non-blocking drivers throughout, propagates context through Reactor's `Context` instead of ThreadLocals, and supports backpressure. MVC is simpler to write and debug.
</details>

<details>
<summary>2. What happens if you call a blocking JDBC method inside a WebFlux handler?</summary>

The event loop thread blocks for the duration of the call, so all other requests assigned to that thread wait. With only a few event loop threads, throughput collapses under load. Either use a reactive driver (R2DBC) or offload the blocking call to `Schedulers.boundedElastic()`.
</details>

<details>
<summary>3. Do virtual threads make WebFlux obsolete?</summary>

Not entirely. Virtual threads give blocking-style code high concurrency, which covers the most common reason for choosing WebFlux in request/response services. WebFlux still offers backpressure, streaming composition and a mature non-blocking stack for gateways, SSE and streaming. For typical business services, MVC with virtual threads is usually the simpler choice.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A WebFlux quote service handles 2,000 RPS in tests but stalls at 300 RPS in production, with low CPU.</summary>

Production has a code path that blocks the event loop, for example a legacy JDBC lookup, a blocking SDK for a partner API, or a `.block()` call added for convenience. Take thread dumps: event loop threads stuck in blocking frames confirm it. Move the call to a reactive client or wrap it with `Mono.fromCallable(...).subscribeOn(Schedulers.boundedElastic())`, and run BlockHound in integration tests so it doesn't return. If most dependencies are blocking, consider moving the service to MVC with virtual threads.
</details>

## What an SDE-2 should know

- Event loop vs thread-per-request, `Mono`/`Flux`, lazy subscription.
- The no-blocking rule and how to offload unavoidable blocking.
- When WebFlux is worth it, and how virtual threads change the decision.

## Quick revision summary

- WebFlux: Reactor, Netty event loops, non-blocking end to end, backpressure.
- `Mono` = 0..1, `Flux` = 0..N. Nothing runs until subscribed.
- Never block the event loop. `boundedElastic` for unavoidable blocking. BlockHound in tests.
- Use for streaming, gateways, massive concurrency. MVC + virtual threads for typical services.

## Sources

- Spring Framework reference, Web on Reactive Stack: https://docs.spring.io/spring-framework/reference/web/webflux.html
- Spring Framework reference, WebFlux overview (concurrency model): https://docs.spring.io/spring-framework/reference/web/webflux/new-framework.html
- Project Reactor reference: https://projectreactor.io/docs/core/release/reference/
- Reactive Streams specification: https://www.reactive-streams.org/
- BlockHound: https://github.com/reactor/BlockHound
- Spring Framework reference, REST clients (`RestClient`, `WebClient`): https://docs.spring.io/spring-framework/reference/integration/rest-clients.html
