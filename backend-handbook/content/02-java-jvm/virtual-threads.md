# Virtual Threads (Java 21)

**Priority: Should know.** Virtual threads became final in Java 21 (JEP 444), and Spring Boot 3.2+ can switch Tomcat and task execution onto them with one property. Interviewers ask how they work, when they help, and where they bite: pinning, unbounded concurrency against limited resources, and ThreadLocal memory.

## What they are

A **virtual thread** is a `java.lang.Thread` implemented by the JVM rather than mapped one-to-one onto an OS thread. Many virtual threads are multiplexed onto a small pool of OS threads called **carrier threads**.

| | Platform thread | Virtual thread |
|---|---|---|
| Backing | One OS thread | Mounted on a carrier only while running |
| Creation cost | Microseconds, kernel involvement | Comparable to allocating a small object |
| Stack | Fixed reservation (about 1 MB default) | Stored on the heap as stack chunks, grows and shrinks |
| How many | Thousands | Millions |
| Scheduling | OS | JVM's scheduler (a `ForkJoinPool` of carriers) |
| Should you pool it? | Yes | **No.** Create one per task |

## Why they exist

The **thread-per-request** model is simple: write blocking code, read it top to bottom, get readable stack traces. But a platform thread spends most of a typical request blocked on I/O, and platform threads are expensive, so a server tops out at a few hundred or thousand concurrent requests. Teams escaped this with asynchronous or reactive code (callbacks, `CompletableFuture`, Reactor), which scales but is harder to write, debug and profile.

Virtual threads make blocking **cheap**: when a virtual thread blocks on I/O, it **unmounts** from its carrier, which is immediately free to run another virtual thread. You keep the simple blocking style and get the concurrency of asynchronous code.

They improve **throughput for I/O-bound concurrency** (many simultaneous waiting requests). They do **not** make any single request faster, and they do not help CPU-bound work.

## How they work internally

```mermaid
sequenceDiagram
    participant VT as Virtual thread
    participant C as Carrier thread (ForkJoinPool)
    participant OS as OS / NIO poller
    VT->>C: mounted, runs Java code
    VT->>OS: socket read would block
    Note over VT,C: Continuation yields:<br/>stack frames copied to heap,<br/>VT unmounted
    C->>C: runs other virtual threads
    OS-->>VT: data ready
    VT->>C: re-mounted (maybe a different carrier),<br/>stack restored, continues
```

1. A virtual thread's code runs inside a **continuation**, a JVM construct that can suspend and resume a stack.
2. When it calls a blocking operation that the JDK has adapted (socket I/O, `Thread.sleep`, `BlockingQueue.take`, `ReentrantLock`, `LockSupport.park`), the JDK registers interest with a poller and **yields**. Stack frames move to the heap and the carrier is released.
3. When the operation can proceed, the virtual thread is rescheduled onto any carrier.
4. The default scheduler is a work-stealing `ForkJoinPool` whose parallelism defaults to the number of available processors (tunable with `jdk.virtualThreadScheduler.parallelism`).

### Pinning

A virtual thread is **pinned** when it cannot unmount while blocked, so it holds its carrier and behaves like a platform thread for that duration. In JDK 21:

- Blocking while inside a **`synchronized`** block or method pins.
- Blocking inside a **native method or foreign function** pins.

Pinning is not a correctness issue, but if many virtual threads pin at the same time, all carriers are occupied and throughput collapses, which can look like a deadlock. Typical culprits are older JDBC drivers, connection pools and libraries that hold a monitor while doing I/O.

**JDK 24 (JEP 491) removed pinning for `synchronized`.** Virtual threads can now unmount while blocking inside monitors. Native-frame pinning remains. If you run JDK 21 or 23, prefer `ReentrantLock` over `synchronized` around blocking calls in hot paths, use library versions updated for virtual threads, and detect pinning with JFR's `jdk.VirtualThreadPinned` event (or `-Djdk.tracePinnedThreads=full` on JDK 21–23).

Some operations, such as file I/O on many platforms, cannot be made fully non-blocking. The JDK compensates by temporarily adding a carrier thread to the scheduler. Treat this as an implementation detail.

## Using them

```java
// Plain API
Thread vt = Thread.ofVirtual().name("payment-", 0).start(() -> process(payment));

// The idiomatic way: one virtual thread per task, no pooling
try (ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor()) {
    List<Future<Quote>> quotes = providers.stream()
            .map(p -> executor.submit(() -> p.quote(req)))
            .toList();
    // ... collect results
}   // close() waits for all tasks (ExecutorService is AutoCloseable since Java 19)
```

### Spring Boot

```yaml
spring:
  threads:
    virtual:
      enabled: true    # Boot 3.2+, requires Java 21
```

With this property, Spring Boot runs Tomcat (and Jetty) request handling on virtual threads, uses a virtual-thread-based `SimpleAsyncTaskExecutor` for `@Async` and the application task executor, and configures scheduling and some messaging listener containers accordingly. **Verify** the exact list of affected components in the reference for your Boot version.

When enabled, the JVM may exit if only virtual threads remain (they are daemon threads). Spring Boot provides `spring.main.keep-alive` for applications that need a non-daemon thread to stay up, such as a scheduler-only service.

## Limiting concurrency without pools

With platform threads, the pool size limited concurrency, which accidentally protected downstream systems. With virtual threads, nothing does. Ten thousand concurrent requests become ten thousand concurrent calls to the database or a partner API. Protect scarce resources explicitly:

```java
private final Semaphore partnerPermits = new Semaphore(50);

Quote callPartner(Request r) throws InterruptedException {
    partnerPermits.acquire();                  // cheap to block on a virtual thread
    try {
        return partnerClient.quote(r);
    } finally {
        partnerPermits.release();
    }
}
```

- The **database connection pool** becomes the effective limit for DB-bound requests. Threads wait for connections instead of for worker threads, so watch `connection-timeout` in HikariCP and pool wait metrics.
- Rate limiters and bulkheads (Resilience4j) are the right tools at service boundaries.
- Do not create a fixed pool of virtual threads to limit concurrency. Use a semaphore.

## ThreadLocals and virtual threads

ThreadLocals work, but every virtual thread has its own copies. With a million virtual threads, a ThreadLocal caching a large object (such as a buffer or formatter) means a million copies. Avoid caching expensive objects in ThreadLocals. **Scoped values** (`ScopedValue`, in preview across recent JDKs) are designed for sharing immutable context down a call tree cheaply. **Verify** their status in your JDK version.

## When virtual threads help, and when they don't

| Workload | Benefit? |
|---|---|
| Request handling dominated by DB, HTTP, Kafka, or cache calls | **Yes**: much higher concurrency per instance |
| Fan-out to several services per request | Yes, with simple blocking code |
| CPU-bound computation (encryption, image processing, JSON on huge payloads) | No. Carriers equal cores, same as a fixed pool |
| Low concurrency service (tens of requests in flight) | Little to gain |
| Code holding monitors around I/O on JDK 21–23 | Risk of pinning |
| Already-reactive WebFlux services | Little reason to switch for performance alone |

## Real-world backend examples

- **Payment aggregator** calling three PSPs in parallel per request: with virtual threads the code is plain blocking calls inside a virtual-thread-per-task executor. A semaphore per PSP enforces partner concurrency limits.
- **Webhook dispatcher** delivering to thousands of slow merchant endpoints: one virtual thread per delivery, with timeouts and a semaphore per merchant.
- **Batch importer** reading files and calling an enrichment API for each record: concurrency is now bounded by the enrichment API's rate limit, not thread count.

## Failure scenarios and edge cases

| Scenario | Cause | Fix |
|---|---|---|
| Throughput collapses, carriers all busy, threads not progressing | Pinning in `synchronized` around I/O (JDK 21–23) or native calls | JFR pinning events, `ReentrantLock`, updated libraries, JDK 24+ |
| Database overwhelmed or HikariCP timeouts after enabling virtual threads | Unbounded concurrency hits the connection pool | Accept as the limit, tune pool, add semaphores or rate limits upstream |
| Partner returns 429 errors | Concurrency no longer capped by pool size | Semaphore or rate limiter per partner |
| Memory grows with request count | ThreadLocal caches per virtual thread | Remove caches, use shared thread-safe objects |
| CPU-bound endpoint no faster | Virtual threads don't add CPU | Optimise code, scale out |
| JVM exits unexpectedly in a scheduler-only app | All threads daemon | `spring.main.keep-alive=true` |

## Trade-offs and alternatives

| Approach | Strengths | Weaknesses |
|---|---|---|
| Platform thread pools | Mature, predictable, natural limit on concurrency | Limited concurrency, expensive threads |
| Virtual threads | Simple blocking code, massive concurrency, normal stack traces and debugging | Pinning (pre-JDK 24), need explicit limits, ThreadLocal cost |
| Reactive (WebFlux, Reactor) | Backpressure built in, efficient, streaming | Complex programming model, harder debugging |
| `CompletableFuture` | Composition in the JDK | Callback-style complexity, executor management |

## Common mistakes and misconceptions

- **"Virtual threads make code faster."** They raise throughput for I/O-bound concurrency. Latency per request is unchanged.
- **"Pool virtual threads."** Create one per task.
- **"No need for limits anymore."** Limits move to semaphores, connection pools and rate limiters.
- **"`synchronized` is forbidden with virtual threads."** Only blocking inside it pinned in JDK 21–23, and JDK 24 fixed that.
- **"Virtual threads replace reactive programming entirely."** They remove the main reason many teams adopted reactive (thread efficiency), but reactive streams still offer backpressure and streaming composition.
- **Assuming `parallelStream` uses virtual threads.** It uses the common `ForkJoinPool` of platform threads.

## Interview questions

<details>
<summary>1. What is a virtual thread and how is it different from a platform thread?</summary>

It is a `Thread` scheduled by the JVM rather than bound to an OS thread. Virtual threads are mounted onto a small pool of carrier OS threads only while running, and unmount when they block on supported operations, with their stacks stored on the heap. They are cheap to create (millions are feasible) and should not be pooled. Platform threads are one-to-one with OS threads, expensive, and limited to thousands.
</details>

<details>
<summary>2. How does a virtual thread avoid blocking its carrier during I/O?</summary>

The JDK's blocking APIs detect that they're running on a virtual thread. Instead of blocking the OS thread, they register the operation with an I/O poller and yield the continuation, which saves the stack frames to the heap and unmounts the virtual thread. When the I/O is ready, the virtual thread is scheduled again on any carrier and resumes where it left off.
</details>

<details>
<summary>3. What is pinning and how do you deal with it?</summary>

A virtual thread is pinned when it cannot unmount while blocked, so it occupies its carrier. In JDK 21 that happens when blocking inside `synchronized` code or native frames. Widespread pinning exhausts carriers and kills throughput. Detect it with JFR `jdk.VirtualThreadPinned` events, replace `synchronized` with `ReentrantLock` around blocking calls, upgrade libraries, or move to JDK 24+, where JEP 491 removed pinning for monitors.
</details>

<details>
<summary>4. When would you not use virtual threads?</summary>

For CPU-bound work, where the number of cores is the limit anyway. For low-concurrency services where there's nothing to gain. When critical dependencies pin heavily on JDK 21–23. And when you rely on thread pool size to protect downstream systems without adding explicit limits.
</details>

<details>
<summary>5. How do you limit concurrency to a downstream system with virtual threads?</summary>

Use a `Semaphore` (or a bulkhead or rate limiter) around the call, or rely on a bounded resource pool such as the DB connection pool. Do not use a fixed-size pool of virtual threads: the semaphore expresses the limit directly and blocking on it is cheap.
</details>

<details>
<summary>6. How do you enable virtual threads in Spring Boot, and what changes?</summary>

On Java 21+ with Spring Boot 3.2+, set `spring.threads.virtual.enabled=true`. Servlet container request handling, the application task executor used by `@Async`, scheduling, and several messaging listener containers switch to virtual threads. You then need explicit concurrency limits for downstream resources, and should check pinning in drivers and libraries.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After enabling virtual threads, throughput improved, but under peak load HikariCP throws "Connection is not available, request timed out after 30000ms".</summary>

Previously the 200 Tomcat threads capped concurrent DB usage. Now thousands of requests compete for perhaps 20 connections. The pool is the bottleneck. Options: shorten queries and transactions, increase the pool modestly if the DB can take it, reduce `connection-timeout` so requests fail fast with 503, add a semaphore or rate limit in front of DB-heavy endpoints, and cache hot reads. More connections are not automatically better (see [Connection Pooling](../04-databases/connection-pooling.md)).
</details>

<details>
<summary>Scenario B: On JDK 21 with virtual threads enabled, a service occasionally stops processing requests for seconds at a time.</summary>

Suspect pinning: many virtual threads blocking inside `synchronized` sections (often in an older driver, an HTTP client, or your own synchronized cache doing I/O), occupying all carriers. Record JFR and look for `jdk.VirtualThreadPinned` events with stack traces. Replace those monitors with `ReentrantLock`, upgrade the library, or move to JDK 24+.
</details>

## What an SDE-2 should know

- Mounting, unmounting, carriers and continuations at a conceptual level.
- That they improve I/O-bound throughput, not single-request latency or CPU-bound work.
- Pinning causes, detection, and the JDK 24 change.
- Explicit concurrency limits with semaphores and pools.
- ThreadLocal considerations and the Spring Boot property.

## Quick revision summary

- Virtual thread = JVM-scheduled thread on a few carrier OS threads. Cheap, don't pool.
- Blocking I/O unmounts it, so the carrier serves others. Simple blocking code scales.
- Pinning: `synchronized` (fixed in JDK 24) and native frames. Detect with JFR.
- Limits move to semaphores, connection pools and rate limiters.
- Spring Boot 3.2+: `spring.threads.virtual.enabled=true`.
- No gain for CPU-bound work.

## Sources

- JEP 444, Virtual Threads: https://openjdk.org/jeps/444
- JEP 491, Synchronize Virtual Threads without Pinning: https://openjdk.org/jeps/491
- Oracle Java 21 core libraries guide, Virtual Threads: https://docs.oracle.com/en/java/javase/21/core/virtual-threads.html
- `Thread` API (`ofVirtual`, builders): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Thread.html
- `Executors.newVirtualThreadPerTaskExecutor`: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/Executors.html#newVirtualThreadPerTaskExecutor()
- Spring Boot reference, virtual threads: https://docs.spring.io/spring-boot/reference/features/spring-application.html#features.spring-application.virtual-threads
- JEP 446, Scoped Values (Preview): https://openjdk.org/jeps/446
