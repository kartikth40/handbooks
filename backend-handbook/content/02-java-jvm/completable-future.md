# CompletableFuture

**Priority: Must know.** `CompletableFuture` is how most Java backends fan out to several services in parallel and compose the results. Interviewers check whether you know which thread runs each stage, how exceptions travel, how to add timeouts, and the classic mistakes: the common pool, `allOf` returning `Void`, and cancellation that doesn't stop anything.

## What it is and why it exists

`Future` (Java 5) represents a result available later, but you can only block on `get()`. You cannot chain work, combine futures, or react to completion without blocking a thread.

`CompletableFuture<T>` (Java 8) implements both `Future<T>` and `CompletionStage<T>`:

- **Composable:** chain transformations and dependent async calls.
- **Combinable:** wait for two, all, or any of several futures.
- **Explicit completion:** any code can `complete(value)` or `completeExceptionally(ex)`, which is useful for bridging callback APIs.
- **Exception pipelines:** recover from or translate failures as part of the chain.

It is an *in-process* asynchronous programming tool. It does not make remote communication asynchronous (see [Sync vs Async Communication](../01-fundamentals/sync-vs-async.md)).

## Creating futures

```java
ExecutorService io = ...;   // dedicated, bounded pool for blocking I/O

CompletableFuture<RiskScore> risk =
    CompletableFuture.supplyAsync(() -> riskClient.score(req), io);   // returns a value

CompletableFuture<Void> audit =
    CompletableFuture.runAsync(() -> auditLog.write(req), io);        // no value

CompletableFuture<Account> cached = CompletableFuture.completedFuture(account);
CompletableFuture<Account> failed = CompletableFuture.failedFuture(new NotFoundException()); // Java 9
```

**Without an executor argument, `*Async` methods use `ForkJoinPool.commonPool()`** (or, if the common pool's parallelism is below 2, a new thread per task). The common pool is small (`cores - 1`) and shared JVM-wide, so blocking calls on it starve everything else. **Always pass an executor for I/O.** See [Executors and Thread Pools](executors-thread-pools.md).

## Which thread runs a stage?

This is the subtle part interviewers like.

| Method form | Runs on |
|---|---|
| `thenApply(fn)` (non-async) | If the future is **already complete** when you attach the stage: the **calling thread**, immediately. Otherwise: the thread that **completes** the previous stage |
| `thenApplyAsync(fn)` | The default async executor (common pool) |
| `thenApplyAsync(fn, executor)` | The given executor |

Consequences:

- A cheap transformation (`thenApply(this::toDto)`) should be non-async: it avoids a thread hop.
- An expensive or blocking continuation attached non-async may run on a thread you do not expect, such as an HTTP client's I/O thread or a Netty event loop, and block it. Use the `Async` variant with an executor for anything heavy.

## Core composition methods

| Method | Input → output | Use |
|---|---|---|
| `thenApply(T → U)` | Transform the value | Map a response to a DTO |
| `thenAccept(T → void)` | Consume the value | Side effect at the end |
| `thenRun(() → void)` | Run after completion, ignoring value | |
| `thenCompose(T → CompletionStage<U>)` | **Flat-map**: the next step is itself async | Call service B with A's result |
| `thenCombine(other, (T, U) → V)` | Combine two independent futures | Merge risk and limit results |
| `allOf(cf...)` | `CompletableFuture<Void>` completing when all complete | Fan-out, fan-in |
| `anyOf(cf...)` | `CompletableFuture<Object>` completing when any completes | Hedged requests, first responder |
| `applyToEither`, `acceptEither` | First of two | |

### thenApply vs thenCompose

```java
// thenApply with an async function gives a nested future: CompletableFuture<CompletableFuture<Limits>>
CompletableFuture<CompletableFuture<Limits>> nested =
    customerF.thenApply(c -> limitsClient.fetchAsync(c.id()));

// thenCompose flattens it: CompletableFuture<Limits>
CompletableFuture<Limits> limits =
    customerF.thenCompose(c -> limitsClient.fetchAsync(c.id()));
```

Same relationship as `map` vs `flatMap` on `Optional` or `Stream`.

### Fan-out and fan-in

```java
List<CompletableFuture<Quote>> quotes = providers.stream()
        .map(p -> CompletableFuture.supplyAsync(() -> p.quote(req), io))
        .toList();

CompletableFuture<List<Quote>> all = CompletableFuture
        .allOf(quotes.toArray(CompletableFuture[]::new))      // CompletableFuture<Void>
        .thenApply(v -> quotes.stream()
                .map(CompletableFuture::join)                  // safe: all are complete
                .toList());
```

`allOf` returns `Void`, so you collect results from the original futures afterwards. If any input fails, the `allOf` future completes exceptionally with a `CompletionException` wrapping one of the failures, but the other futures keep running. `allOf` does not cancel them.

## Exception handling

When a stage throws, all dependent stages are skipped until a handling stage. The exception is wrapped in a **`CompletionException`** for downstream stages (with the original as the cause).

| Method | Called on | Can change the result? | Typical use |
|---|---|---|---|
| `exceptionally(ex → T)` | Failure only | Yes: recover with a value | Fallback value |
| `exceptionallyCompose(ex → stage)` (Java 12) | Failure only | Yes, asynchronously | Fallback call to another service |
| `handle((value, ex) → U)` | Success and failure | Yes | Map both outcomes into a result type |
| `whenComplete((value, ex) → void)` | Success and failure | **No** (passes the outcome through; if the action throws and the stage succeeded, that exception propagates) | Logging, metrics, cleanup |

```java
CompletableFuture<FraudDecision> decision = CompletableFuture
        .supplyAsync(() -> fraudClient.check(req), io)
        .orTimeout(800, TimeUnit.MILLISECONDS)                 // Java 9
        .exceptionally(ex -> {
            Throwable cause = ex instanceof CompletionException ? ex.getCause() : ex;
            log.warn("Fraud check failed: {}", cause.toString());
            return FraudDecision.manualReview();               // degrade deliberately
        });
```

Always unwrap `CompletionException` before inspecting the cause type.

### get vs join

| | `get()` | `join()` |
|---|---|---|
| Checked exceptions | `InterruptedException`, `ExecutionException` | None |
| Failure wrapper | `ExecutionException` | `CompletionException` (unchecked) |
| Timeout overload | `get(timeout, unit)` throws `TimeoutException` | No |
| Interruptible | Yes | No |

`join` reads better inside lambdas. At the boundary where you block a request thread, prefer `get(timeout)` or `orTimeout` so a stuck dependency cannot hold the thread indefinitely. Java 19 added `resultNow()`, `exceptionNow()` and `state()` on `Future` for already-completed futures.

## Timeouts

- **`orTimeout(t, unit)`** (Java 9): completes exceptionally with `TimeoutException` if not done in time.
- **`completeOnTimeout(value, t, unit)`** (Java 9): completes with a default value instead.

**Important:** a timeout completes the *future*. It does **not** stop the underlying work. The HTTP call keeps running and holds its thread and connection until its own timeout fires. Always set client-level timeouts too (connect and read), and treat `orTimeout` as the caller's deadline, not as a cancellation mechanism.

## Cancellation

`cancel(true)` on a `CompletableFuture` completes it exceptionally with `CancellationException`, and dependent stages see it. Unlike `FutureTask`, **the `mayInterruptIfRunning` flag has no effect**: the running task is not interrupted. Cancellation in `CompletableFuture` is a state change, not a stop signal. If you need real cancellation, pass a cancellation token to the task, use the client's own cancellation API, or use structured concurrency.

## Patterns for backend services

### Parallel calls with a deadline and partial results

```java
public CheckoutContext buildContext(Order order) {
    var customerF = CompletableFuture.supplyAsync(() -> customers.get(order.customerId()), io);
    var limitsF   = CompletableFuture.supplyAsync(() -> limits.get(order.customerId()), io)
                                     .completeOnTimeout(Limits.defaults(), 300, TimeUnit.MILLISECONDS);
    var promosF   = CompletableFuture.supplyAsync(() -> promos.forOrder(order), io)
                                     .exceptionally(ex -> List.of());          // optional data

    return customerF
            .thenCombine(limitsF, CheckoutContext::new)
            .thenCombine(promosF, CheckoutContext::withPromotions)
            .orTimeout(1, TimeUnit.SECONDS)
            .join();
}
```

Classify each dependency: **required** (fail the request), **defaultable** (use a safe default), **optional** (omit). This is graceful degradation at code level. See [Fault Tolerance and Graceful Degradation](../07-distributed-systems/fault-tolerance.md).

### Bridging callbacks

```java
CompletableFuture<SendResult<String, String>> f = kafkaTemplate.send("payments", key, value);
// Spring Kafka 3.x returns CompletableFuture; 2.x returned ListenableFuture.
f.whenComplete((result, ex) -> {
    if (ex != null) metrics.publishFailed();
});
```

### Hedged requests (advanced)

Send a second request to another replica if the first has not responded within the p95 latency, then take whichever finishes first (`anyOf` or `applyToEither`). This cuts tail latency at the cost of extra load. Only use it for idempotent reads.

## Context propagation

`CompletableFuture` stages run on other threads, so ThreadLocal-based context (MDC trace ids, Spring `SecurityContextHolder`, transaction context) does **not** follow automatically:

- **Transactions do not span threads.** A `@Transactional` method that hands work to `supplyAsync` runs that work outside the transaction. See [Transactions](../03-spring-boot/transactions.md).
- Wrap executors with context-propagating decorators (`DelegatingSecurityContextExecutorService`, Micrometer `ContextExecutorService`, a `TaskDecorator`).

## Structured concurrency (preview)

`StructuredTaskScope` (JEP 453 preview in Java 21, still in preview in later releases with API changes) treats a group of concurrent subtasks as one unit: if one fails, the others are cancelled (by interruption), and the scope cannot outlive its parent. It addresses `CompletableFuture`'s weaknesses (leaked work, no real cancellation, scattered error handling) and fits [virtual threads](virtual-threads.md). It is preview-only, so it requires `--enable-preview` and should not be relied on for production code without a deliberate decision. **Verify** the status in your JDK version.

## Failure scenarios and edge cases

| Scenario | Cause | Fix |
|---|---|---|
| JVM-wide slowness when traffic increases | Blocking calls on the common pool | Dedicated executor |
| Exceptions never logged | Future created and never joined or handled | Terminal `whenComplete`/`exceptionally` with logging |
| `ClassCastException` on `allOf` result | Treating `CompletableFuture<Void>` as holding values | Collect from the original futures |
| Request finishes but work continues and holds resources | `orTimeout` doesn't cancel work | Client timeouts, cancellation tokens |
| Cancelled future but task still runs | `cancel(true)` doesn't interrupt | Cooperative cancellation |
| `instanceof TimeoutException` check fails | Exception wrapped in `CompletionException` | Unwrap the cause |
| Missing trace ids, security context null | ThreadLocal context not propagated | Context-propagating executors |
| Data written outside transaction | Async work escapes `@Transactional` | Keep transactional work on the calling thread, publish events after commit |
| Deadlock | Stage blocks on another future that needs the same saturated pool | Compose instead of `join` inside stages, separate pools |

## Performance considerations

- Each `Async` hop costs a task submission and possibly a context switch. Use non-async variants for cheap transformations.
- Fan-out multiplies downstream load per request. Bound it with bulkheads.
- The total latency of a fan-out is the **maximum** of the parallel calls, so the slowest dependency dominates. Per-call timeouts cap it.
- A pool of platform threads that blocks in every task gains little over sequential code once the pool saturates. Size it for concurrency (Little's Law) or use virtual threads.

## Trade-offs and alternatives

| Approach | Strengths | Weaknesses |
|---|---|---|
| Sequential blocking code | Simplest | Latency = sum of calls |
| `CompletableFuture` | Parallelism, composition, part of the JDK | Manual executors, context propagation, weak cancellation, stack traces split across threads |
| Virtual threads + plain blocking code | Readable, cheap concurrency | Still need explicit parallel fan-out (executors or structured concurrency) |
| Structured concurrency (preview) | Clear lifetimes, real cancellation | Preview API |
| Reactive (Reactor / WebFlux) | Backpressure, very high concurrency on few threads | Steep learning curve, harder debugging. See [WebFlux](../03-spring-boot/webflux.md) |

## Common mistakes and misconceptions

- **Using `supplyAsync` without an executor for I/O.**
- **Calling `join()` immediately after each `supplyAsync`**, which serialises everything.
- **Expecting `cancel(true)` or `orTimeout` to stop the work.**
- **Using `thenApply` with a function that returns a future** instead of `thenCompose`.
- **Swallowing exceptions in `exceptionally` without logging.**
- **Assuming `whenComplete` can recover.** It cannot change the result.
- **Running transactional or security-sensitive code async** without considering context.

## Interview questions

<details>
<summary>1. What problems does CompletableFuture solve compared with Future?</summary>

`Future` only supports blocking retrieval and polling. `CompletableFuture` adds non-blocking composition (`thenApply`, `thenCompose`), combination (`thenCombine`, `allOf`, `anyOf`), explicit completion from any thread, timeouts, and exception-handling stages, so you can describe an asynchronous workflow declaratively without dedicating threads to waiting.
</details>

<details>
<summary>2. Which thread executes a thenApply stage?</summary>

If the source future is already complete when `thenApply` is called, the calling thread runs it immediately. Otherwise it runs on whichever thread completes the source future. `thenApplyAsync` submits it to the default executor (common pool) or the executor you pass. That's why heavy or blocking stages should use the Async form with a dedicated executor.
</details>

<details>
<summary>3. thenApply vs thenCompose vs thenCombine?</summary>

`thenApply` transforms the value synchronously (map). `thenCompose` chains a dependent asynchronous step whose function returns a `CompletionStage`, flattening the result (flatMap). `thenCombine` waits for two independent futures and merges their results with a `BiFunction`.
</details>

<details>
<summary>4. How do exceptions propagate, and how do exceptionally, handle and whenComplete differ?</summary>

A failure skips subsequent value stages and is delivered to the next handling stage wrapped in `CompletionException`. `exceptionally` runs only on failure and can supply a replacement value. `handle` runs on both outcomes and can return any new value. `whenComplete` runs on both outcomes for side effects and passes the original result or exception through unchanged.
</details>

<details>
<summary>5. Why is using the common pool for I/O dangerous?</summary>

It has about `cores - 1` threads and is shared by every parallel stream and default async stage in the JVM. Blocking I/O occupies those threads, starving unrelated work and creating latency spikes or apparent hangs. In small containers it may have a single thread. Pass a dedicated, bounded executor.
</details>

<details>
<summary>6. Does orTimeout cancel the underlying operation?</summary>

No. It completes the future exceptionally with `TimeoutException` so callers stop waiting, but the task keeps running and holding resources. You still need timeouts at the client level and, where possible, cooperative cancellation.
</details>

<details>
<summary>7. How do you wait for a list of futures and collect all results?</summary>

Call `CompletableFuture.allOf(array)`, which returns `CompletableFuture<Void>`. Then in `thenApply`, map each original future with `join()` (safe because all are complete) into a list. Decide how failures are handled: `allOf` fails if any input fails, so wrap individual futures with `exceptionally` or `handle` if partial results are acceptable.
</details>

<details>
<summary>8. get() vs join()?</summary>

Both block. `get` throws checked `InterruptedException` and `ExecutionException` (wrapping the cause) and offers a timeout overload. `join` throws unchecked `CompletionException` and is not interruptible, which makes it convenient inside lambdas but riskier at blocking boundaries without a timeout.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A product page aggregates five services with CompletableFuture and is slow whenever any one service is slow.</summary>

Overall latency equals the slowest call. Add per-call timeouts (`completeOnTimeout` with defaults for optional data, `orTimeout` for required data), classify dependencies as required, defaultable or optional, run calls on a dedicated bounded executor with client timeouts, add circuit breakers for chronically slow services, and consider caching slow-changing data. Track per-dependency latency metrics to identify the culprit.
</details>

<details>
<summary>Scenario B: After introducing CompletableFuture-based fan-out, logs lose trace ids and some security checks fail with "no authentication".</summary>

ThreadLocal-based context (MDC, `SecurityContextHolder`) is not propagated to executor threads. Wrap the executor with context propagation (Micrometer `ContextExecutorService`, Spring Security's `DelegatingSecurityContextExecutorService`, or a `TaskDecorator`), or pass needed values explicitly as parameters to the tasks.
</details>

<details>
<summary>Scenario C: Under load, the whole JVM appears to stall, including unrelated parallel streams. Thread dumps show ForkJoinPool.commonPool workers blocked in socket reads.</summary>

`supplyAsync` without an executor put blocking HTTP calls on the common pool, exhausting its few threads. Move these calls to a dedicated bounded executor (or virtual threads), and add read timeouts. Audit for other common-pool usage.
</details>

## What an SDE-2 should know

- Creation methods and the default-executor trap.
- Thread selection rules for async and non-async stages.
- `thenApply`/`thenCompose`/`thenCombine`/`allOf`/`anyOf` semantics.
- Exception wrapping and the four handling methods.
- Timeouts that don't cancel, cancellation that doesn't interrupt.
- Context propagation and transaction boundaries.

## Quick revision summary

- Always pass an executor for I/O. The default is the small shared common pool.
- Non-async stages run on the completing thread (or the caller if already complete).
- `thenApply` = map, `thenCompose` = flatMap, `thenCombine` = zip. `allOf` returns `Void`.
- Failures wrap in `CompletionException`. `exceptionally` recovers, `handle` maps both, `whenComplete` observes.
- `orTimeout`/`completeOnTimeout` don't stop work. `cancel(true)` doesn't interrupt.
- ThreadLocal context and transactions don't follow async stages.

## Sources

- `CompletableFuture` API (JDK 21): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/CompletableFuture.html
- `CompletionStage` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/CompletionStage.html
- `Future` API (`resultNow`, `state`, Java 19+): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/Future.html
- JEP 453, Structured Concurrency (Preview): https://openjdk.org/jeps/453
- `ForkJoinPool` common pool: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ForkJoinPool.html
- Spring Kafka reference, `KafkaTemplate` returning `CompletableFuture` (3.0+): https://docs.spring.io/spring-kafka/reference/kafka/sending-messages.html
- Micrometer context propagation: https://docs.micrometer.io/context-propagation/reference/
