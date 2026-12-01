# Executors and Thread Pools

**Priority: Must know.** Thread pools sit behind Tomcat, `@Async`, Kafka listeners, `CompletableFuture` and most outbound clients. Interviewers ask how `ThreadPoolExecutor` decides between queueing and creating threads, why `Executors.newFixedThreadPool` can cause an OOM, how to size a pool, and what happens to exceptions. Those answers explain a large share of real production incidents.

## What it is and why it exists

An **executor** decouples *task submission* from *how tasks run*. A **thread pool** reuses a set of worker threads to execute submitted tasks.

Why pools exist:

- Creating a platform thread per task is expensive (OS thread, stack, scheduling).
- **Unbounded threads destroy a server:** memory for stacks, scheduler thrashing, `OutOfMemoryError: unable to create native thread`.
- A pool provides **bounded concurrency, queueing, and lifecycle control** (graceful shutdown, metrics).

Virtual threads change the economics for I/O-bound work (see [Virtual Threads](virtual-threads.md)), but pools remain essential for CPU-bound work and for limiting concurrency against scarce resources.

## The Executor hierarchy

| Type | Role |
|---|---|
| `Executor` | `execute(Runnable)` |
| `ExecutorService` | Adds `submit` (returns `Future`), `invokeAll`, `invokeAny`, lifecycle (`shutdown`, `shutdownNow`, `awaitTermination`). `AutoCloseable` since Java 19, so usable in try-with-resources |
| `ScheduledExecutorService` | Delayed and periodic tasks |
| `ThreadPoolExecutor` | The configurable general pool |
| `ScheduledThreadPoolExecutor` | Pool for scheduled tasks |
| `ForkJoinPool` | Work-stealing pool for divide-and-conquer and the default for parallel streams and `CompletableFuture` |

## ThreadPoolExecutor internals

```java
new ThreadPoolExecutor(
    int corePoolSize,
    int maximumPoolSize,
    long keepAliveTime, TimeUnit unit,
    BlockingQueue<Runnable> workQueue,
    ThreadFactory threadFactory,
    RejectedExecutionHandler handler);
```

### The decision algorithm on `execute(task)`

```mermaid
flowchart TD
    A[execute task] --> B{running threads < corePoolSize?}
    B -- yes --> C[Create new worker with this task]
    B -- no --> D{workQueue.offer succeeds?}
    D -- yes --> E[Task waits in queue]
    D -- no --> F{running threads < maximumPoolSize?}
    F -- yes --> G[Create non-core worker with this task]
    F -- no --> H[Reject: RejectedExecutionHandler]
```

This ordering surprises many engineers: **the pool grows beyond `corePoolSize` only when the queue is full.** Consequences:

- With an **unbounded queue** (`LinkedBlockingQueue` without capacity), the queue never fills, so `maximumPoolSize` is **ignored**. The pool stays at core size and the queue grows without limit.
- With a `SynchronousQueue` (zero capacity), every task beyond the idle workers forces a new thread, up to `maximumPoolSize`.
- With a **bounded queue**, the pool queues first, then grows to max, then rejects.

Other mechanics:

- Workers above core size exit after `keepAliveTime` idle. `allowCoreThreadTimeOut(true)` lets core threads time out too.
- Threads are created lazily as tasks arrive. `prestartAllCoreThreads()` creates them eagerly.
- Internally, a single `AtomicInteger ctl` packs the run state (RUNNING, SHUTDOWN, STOP, TIDYING, TERMINATED) and the worker count.

### Rejection policies

| Policy | Behaviour | When |
|---|---|---|
| `AbortPolicy` (default) | Throws `RejectedExecutionException` | Fail fast. Caller handles overload explicitly |
| `CallerRunsPolicy` | Runs the task in the submitting thread | Natural backpressure: the producer slows down. Dangerous if the caller is a request thread or event loop with latency SLOs |
| `DiscardPolicy` | Silently drops the task | Almost never acceptable |
| `DiscardOldestPolicy` | Drops the oldest queued task and retries | Rarely. Only when newest data supersedes old (sensor readings) |
| Custom | Record a metric, return 503, persist for later | Most production services |

## The Executors factory methods and their traps

| Factory | Configuration | Trap |
|---|---|---|
| `newFixedThreadPool(n)` | core = max = n, **unbounded** `LinkedBlockingQueue` | Queue grows without bound under overload, causing memory growth, OOM and unbounded latency |
| `newSingleThreadExecutor()` | 1 thread, unbounded queue | Same, plus all work serialised |
| `newCachedThreadPool()` | core 0, max `Integer.MAX_VALUE`, `SynchronousQueue`, 60 s keep-alive | Creates a thread per concurrent task under load: thread explosion, `unable to create native thread` |
| `newScheduledThreadPool(n)` | Fixed core size, unbounded delay queue | Max size effectively irrelevant |
| `newWorkStealingPool()` | `ForkJoinPool` with parallelism = CPUs | Not for blocking I/O |
| `newVirtualThreadPerTaskExecutor()` (Java 21) | New virtual thread per task | No built-in concurrency limit. Bound with semaphores |

Many engineering style guides (for example Alibaba's Java guidelines) forbid the `Executors` factories for production code for exactly these reasons. Construct `ThreadPoolExecutor` explicitly with a bounded queue, named threads and a deliberate rejection policy:

```java
ThreadFactory tf = Thread.ofPlatform().name("psp-call-", 0).factory();   // Java 21 builder

ThreadPoolExecutor pspExecutor = new ThreadPoolExecutor(
        16, 32,
        30, TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(200),            // bounded: backpressure instead of OOM
        tf,
        (task, executor) -> {                      // custom rejection
            rejectedCounter.increment();
            throw new RejectedExecutionException("PSP executor saturated");
        });
```

## Sizing thread pools

### CPU-bound work

Threads beyond the number of cores just add context switching. A common starting point is **`N_cpu` or `N_cpu + 1`**.

### I/O-bound work

Threads spend most time waiting. Brian Goetz's formula (*Java Concurrency in Practice*):

```
threads = N_cpu × target_utilisation × (1 + wait_time / compute_time)
```

Example: 8 cores, target 80% utilisation, each request waits 90 ms on I/O and computes 10 ms: `8 × 0.8 × (1 + 9) = 64` threads.

### Little's Law (the better operational view)

```
concurrency (L) = arrival rate (λ) × time in system (W)
```

To sustain 500 requests per second, each taking 200 ms of wall time, you need about 500 × 0.2 = **100** concurrent workers. If latency doubles because a dependency slows to 400 ms, you need 200, or the queue grows. This is why **timeouts** are part of pool sizing: they bound `W`.

### The downstream constraint

A pool is useless if what it calls cannot keep up. 200 Tomcat threads calling a database through a pool of 10 connections means 190 threads waiting for a connection. Size thread pools and connection pools together (see [Connection Pooling](../04-databases/connection-pooling.md)), and treat the scarcest resource as the real limit.

Formulas give a starting point. Validate with a load test and watch utilisation, queue depth and latency percentiles (see [Latency, Throughput and Scalability](../09-testing-performance/latency-throughput.md)).

## Exceptions in pools

| Submission | Where the exception goes |
|---|---|
| `execute(Runnable)` | Propagates out of the worker, which dies (the pool replaces it). Goes to the thread's `UncaughtExceptionHandler`, which by default prints to stderr |
| `submit(...)` | **Captured in the `Future`.** Nothing is logged. You only see it if you call `get()` (wrapped in `ExecutionException`) |
| `ScheduledExecutorService.scheduleAtFixedRate` | An exception **suppresses all future executions** of that task, silently |

The `submit`-and-forget pattern and the silently dying scheduled task are classic production bugs:

```java
scheduler.scheduleAtFixedRate(() -> {
    try {
        reconcilePendingPayments();
    } catch (Exception e) {                     // must catch, or the schedule stops forever
        log.error("Reconciliation run failed", e);
    }
}, 0, 1, TimeUnit.MINUTES);
```

Override `ThreadPoolExecutor.afterExecute(Runnable, Throwable)` to log failures centrally, unwrapping `Future` exceptions when needed.

## Shutdown

```java
void shutdownGracefully(ExecutorService ex) {
    ex.shutdown();                                   // stop accepting, finish queued tasks
    try {
        if (!ex.awaitTermination(20, TimeUnit.SECONDS)) {
            List<Runnable> dropped = ex.shutdownNow();  // interrupt running tasks
            log.warn("Forced shutdown, {} tasks never ran", dropped.size());
            ex.awaitTermination(5, TimeUnit.SECONDS);
        }
    } catch (InterruptedException e) {
        ex.shutdownNow();
        Thread.currentThread().interrupt();
    }
}
```

- `shutdown()`: no new tasks, queued and running tasks complete.
- `shutdownNow()`: interrupts running tasks and returns tasks that never started. Tasks only stop if they honour interruption.
- In Kubernetes, the whole sequence must fit in `terminationGracePeriodSeconds` (default 30 s) after the `SIGTERM`. See [Kubernetes Scaling and Rollouts](../10-docker-kubernetes/k8s-scaling-rollouts.md).
- Spring-managed `ThreadPoolTaskExecutor` beans shut down with the context. Configure `setWaitForTasksToCompleteOnShutdown(true)` and `setAwaitTerminationSeconds`, or Boot's `spring.task.execution.shutdown.*` properties.

## ForkJoinPool

- Each worker has its own **deque**. Tasks forked by a worker go on its own deque (LIFO for locality). Idle workers **steal** from the tail of other workers' deques (FIFO), which balances load with little contention.
- Designed for **CPU-bound, divide-and-conquer** tasks (`RecursiveTask`), and for many small async tasks.
- **`ForkJoinPool.commonPool()`** is shared JVM-wide by parallel streams and by `CompletableFuture.*Async` methods without an executor. Its default parallelism is **`availableProcessors() - 1`**. In a 2-CPU container that is 1 thread.
- **Do not run blocking I/O on the common pool.** A few blocking calls starve every parallel stream and async stage in the JVM. `ManagedBlocker` exists for compensating, but the right fix is a dedicated executor.

## Spring and Spring Boot specifics

### @Async

- Enabled with `@EnableAsync`. Methods run through a proxy, so **self-invocation does not go async** (the same proxy pitfall as `@Transactional`, see [AOP and Proxies](../03-spring-boot/aop-proxies.md)).
- Spring Boot auto-configures an `applicationTaskExecutor` (`ThreadPoolTaskExecutor`). Its defaults have historically been **core size 8, unbounded max and unbounded queue capacity**, which has the same fixed-pool-unbounded-queue risk. Tune with `spring.task.execution.pool.*` (`core-size`, `max-size`, `queue-capacity`). With `spring.threads.virtual.enabled=true` (Boot 3.2+), Boot uses a virtual-thread-based `SimpleAsyncTaskExecutor` instead. **Verify** the defaults for your Boot version.
- Exceptions in `void` `@Async` methods go to an `AsyncUncaughtExceptionHandler`. Return `CompletableFuture` to propagate them.
- Context propagation (MDC, security context, tracing) requires a `TaskDecorator` or Micrometer context propagation.

```java
@Bean
ThreadPoolTaskExecutor notificationExecutor() {
    var ex = new ThreadPoolTaskExecutor();
    ex.setCorePoolSize(8);
    ex.setMaxPoolSize(16);
    ex.setQueueCapacity(500);
    ex.setThreadNamePrefix("notify-");
    ex.setRejectedExecutionHandler(new ThreadPoolExecutor.CallerRunsPolicy());
    ex.setTaskDecorator(task -> {                       // propagate MDC (trace id) to worker threads
        Map<String, String> mdc = MDC.getCopyOfContextMap();
        return () -> {
            if (mdc != null) MDC.setContextMap(mdc);
            try { task.run(); } finally { MDC.clear(); }
        };
    });
    ex.setWaitForTasksToCompleteOnShutdown(true);
    ex.setAwaitTerminationSeconds(20);
    ex.initialize();
    return ex;
}
```

### Tomcat's pool

Tomcat's executor behaves differently from a plain `ThreadPoolExecutor`: its task queue reports "full" while the pool is below max, so **Tomcat grows threads to `server.tomcat.threads.max` (200) before queueing**. That is why Tomcat scales up threads promptly under load. Then connections queue up to `max-connections` and the OS accept backlog (`accept-count`). See [Request Path](../01-fundamentals/request-path.md).

### Scheduling

`@Scheduled` tasks run on a scheduler that historically defaults to **a single thread** in Spring Boot (`spring.task.scheduling.pool.size=1`), so one slow job delays all others. Increase the pool size or use separate executors. Multiple instances of a service all run the schedule unless you add coordination (ShedLock, a DB lock, or a leader).

## Monitoring

Track for every important pool: active threads, pool size, queue size, queue remaining capacity, completed tasks, rejections, and task wait time vs execution time. Micrometer's `ExecutorServiceMetrics` binds these, and Spring Boot exposes executor metrics for its auto-configured executors. Alert on sustained queue growth and on any rejection.

## Real-world backend examples

- **Payment orchestrator fan-out:** fraud, risk and limit checks in parallel on a dedicated bounded I/O pool with per-call timeouts, never on the common pool.
- **Notification sending** on its own executor (bulkhead) so a slow email provider cannot starve payment processing.
- **Kafka consumer with an internal worker pool:** the polling thread hands records to workers. Offsets must be committed only after workers finish, and per-key ordering must be preserved (hash records to single-threaded lanes). See [Ordering Guarantees](../06-kafka/ordering.md).
- **Reconciliation job** on a scheduled executor with try/catch around each run and ShedLock to run on one instance.

## Failure scenarios and edge cases

| Symptom | Root cause | Fix |
|---|---|---|
| Heap grows, latency balloons during a downstream outage | Unbounded queue (`newFixedThreadPool`, Boot default `@Async`) | Bounded queue, rejection, timeouts |
| `OutOfMemoryError: unable to create native thread` | `newCachedThreadPool` under load, or thread leak | Bounded max, virtual threads with semaphores |
| Scheduled job silently stopped | Uncaught exception in `scheduleAtFixedRate` | Catch inside the task, monitor last-run time |
| Failures invisible | `submit` without `get`, no `afterExecute` logging | Log centrally, use `CompletableFuture` handlers |
| Parallel streams and async code stall globally | Blocking I/O in the common pool | Dedicated executor |
| Pool deadlock (all threads waiting) | Tasks submit subtasks to the same bounded pool and wait for them | Separate pools, or non-blocking composition |
| Lost trace ids in logs for async work | MDC not propagated | `TaskDecorator`, context propagation |
| Request threads block for long periods | `CallerRunsPolicy` on a request-serving thread | Fail fast with 503 instead |
| Pod killed during deploy, work lost | Shutdown not graceful or longer than the grace period | Graceful shutdown, idempotent re-processing |

## Trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| Bounded queue | Backpressure, bounded memory | Rejections must be handled |
| Unbounded queue | No rejections | Unbounded latency and memory |
| Many small dedicated pools (bulkheads) | Isolation between dependencies | More threads overall, more tuning |
| One shared pool | Simple | One slow dependency hurts everything |
| `CallerRunsPolicy` | Simple backpressure | Unpredictable latency for the caller |
| Platform thread pool | Mature, predictable | Threads are expensive, need sizing |
| Virtual threads | Cheap per task, simple blocking code | Need explicit concurrency limits for downstreams |

## Common mistakes and misconceptions

- **"`maximumPoolSize` is the max threads under load."** Not with an unbounded queue.
- **"`newFixedThreadPool` is safe because the thread count is fixed."** The queue is unbounded.
- **"More threads = more throughput."** Beyond the bottleneck, more threads add contention and latency.
- **Running blocking calls in `parallelStream()` or default `CompletableFuture.supplyAsync`.**
- **Ignoring futures from `submit`.**
- **Creating a new executor per request** and never shutting it down (thread leak).
- **Nested waiting in the same pool** (pool-induced deadlock).

## Interview questions

<details>
<summary>1. Explain how ThreadPoolExecutor handles a new task.</summary>

If fewer than `corePoolSize` threads are running, it starts a new thread for the task. Otherwise it tries to put the task in the work queue. If the queue rejects it (full), it starts a new thread as long as the count is below `maximumPoolSize`. If that is also reached, it invokes the rejection handler. So the pool grows beyond core only when the queue is full, and with an unbounded queue it never does.
</details>

<details>
<summary>2. Why can Executors.newFixedThreadPool cause an OutOfMemoryError?</summary>

It uses an unbounded `LinkedBlockingQueue`. If tasks arrive faster than the fixed number of threads can process them (for example a downstream becomes slow), the queue grows without bound, consuming heap until OOM, while latency for queued tasks grows unbounded too. A bounded queue with a rejection policy turns overload into explicit backpressure.
</details>

<details>
<summary>3. How do you size a thread pool?</summary>

For CPU-bound work, about the number of cores. For I/O-bound work, start from `cores × utilisation × (1 + wait/compute)`, or from Little's Law: required concurrency equals throughput times latency. Then constrain it by downstream capacity (DB connections, partner rate limits), set timeouts so latency is bounded, and validate under load by watching queue depth, utilisation and tail latency.
</details>

<details>
<summary>4. What happens to an exception thrown by a task?</summary>

With `execute`, it propagates out of the worker thread, which terminates and is replaced, and the uncaught exception handler logs it. With `submit`, it is stored in the returned `Future` and only surfaces on `get()`, so it is silently lost if nobody checks. For periodic scheduled tasks, an exception cancels all future runs. Catch inside tasks or hook `afterExecute`.
</details>

<details>
<summary>5. shutdown vs shutdownNow?</summary>

`shutdown` stops accepting new tasks and lets queued and running tasks finish. `shutdownNow` additionally interrupts running tasks and returns the queued tasks that never ran. Neither waits, so follow with `awaitTermination`. Tasks only stop early if they respect interruption.
</details>

<details>
<summary>6. What is work stealing and when is ForkJoinPool appropriate?</summary>

Each worker has its own deque. It pushes and pops its own tasks LIFO, and idle workers steal FIFO from the other end of other workers' deques, which balances load without a shared queue. It is best for CPU-bound recursive decomposition and many short non-blocking tasks. It is a poor fit for blocking I/O.
</details>

<details>
<summary>7. Why shouldn't you do blocking I/O on the common pool?</summary>

The common pool is shared across the JVM by parallel streams and async `CompletableFuture` stages, and has only `cores - 1` threads. Blocking calls tie up those few threads, starving unrelated work and causing JVM-wide latency spikes. Use a dedicated, sized executor for blocking tasks.
</details>

<details>
<summary>8. What is CallerRunsPolicy and when is it a bad idea?</summary>

When the pool is saturated, the submitting thread executes the task itself, slowing down submission and creating backpressure. It is a bad idea when the submitter is latency-sensitive (an HTTP request thread with an SLO, or an event loop), because one request suddenly does extra work, and when ordering or thread-confinement assumptions are broken by running on the caller's thread.
</details>

<details>
<summary>9. What is a thread-pool-induced deadlock?</summary>

A task in a bounded pool submits subtasks to the same pool and blocks waiting for their results. If all threads do this, no threads remain to run the subtasks, so everything waits forever. Avoid with separate pools for parent and child tasks, non-blocking composition (`thenCompose`), or ForkJoin's `join`, which helps execute other tasks.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: During a partner outage, a notification service's memory climbs to OOM and restarts repeatedly. It sends via @Async with Boot defaults.</summary>

The default async executor's queue is effectively unbounded. With the partner slow, tasks pile up. Configure `queue-capacity` and `max-size`, set connect and read timeouts on the partner client, add a circuit breaker so failures are fast, and on rejection persist the notification (outbox table or Kafka topic) for retry later rather than holding it in memory.
</details>

<details>
<summary>Scenario B: Size the thread pool for a service that must handle 300 RPS, where each request calls a fraud API (p99 400 ms) and the database (20 ms).</summary>

Little's Law at p99: 300 × 0.42 s ≈ 126 concurrent requests. Add headroom to about 150–180 threads (or use virtual threads). Constrain downstream: a DB pool of 20–30 connections is fine because DB time is short. A fraud API that allows only 100 concurrent calls needs a semaphore bulkhead of 100 and a timeout around 500 ms, with a fallback decision. Validate under load.
</details>

<details>
<summary>Scenario C: Trace ids disappear from logs for anything processed in async tasks.</summary>

MDC is ThreadLocal-based and does not cross thread boundaries. Use a `TaskDecorator` on the executor to copy and clear MDC, or Micrometer Tracing with context propagation (`ContextExecutorService`), so trace and span ids follow the task.
</details>

## What an SDE-2 should know

- `ThreadPoolExecutor` parameters and the core → queue → max → reject algorithm.
- Why the `Executors` factories are risky, and how to build a bounded pool.
- Pool sizing from formulas and Little's Law, constrained by downstream limits.
- Exception behaviour for `execute`, `submit` and scheduled tasks.
- Graceful shutdown within a deployment grace period.
- ForkJoinPool and the common pool, and Spring's `@Async`/`@Scheduled` defaults and pitfalls.

## Quick revision summary

- Core threads first, then queue, then grow to max, then reject. Unbounded queue makes max meaningless.
- Fixed/single pools: unbounded queue. Cached pool: unbounded threads. Build pools explicitly.
- Sizing: CPU ≈ cores. I/O ≈ cores × (1 + wait/compute). Little's Law L = λW. Respect downstream limits.
- `submit` hides exceptions in the Future. Periodic tasks die on exceptions.
- `shutdown` → `awaitTermination` → `shutdownNow`.
- No blocking on the common pool. Propagate MDC with `TaskDecorator`.

## Sources

- `ThreadPoolExecutor` API (queuing, rejection, hooks): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ThreadPoolExecutor.html
- `Executors` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/Executors.html
- `ExecutorService` API (shutdown example): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ExecutorService.html
- `ScheduledExecutorService.scheduleAtFixedRate`: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ScheduledExecutorService.html
- `ForkJoinPool` API (common pool parallelism): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ForkJoinPool.html
- Spring Boot reference, task execution and scheduling: https://docs.spring.io/spring-boot/reference/features/task-execution-and-scheduling.html
- Spring Framework reference, task execution (`@Async`, `TaskDecorator`): https://docs.spring.io/spring-framework/reference/integration/scheduling.html
- Apache Tomcat, Executor configuration: https://tomcat.apache.org/tomcat-10.1-doc/config/executor.html
- Micrometer, executor metrics: https://docs.micrometer.io/micrometer/reference/reference/jvm.html
- Brian Goetz et al., *Java Concurrency in Practice*, chapter 8 "Applying Thread Pools" (book).
