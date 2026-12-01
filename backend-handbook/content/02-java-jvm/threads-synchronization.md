# Threads, Synchronization, Locks and Atomics

**Priority: Must know.** This chapter covers the tools for coordinating threads: thread lifecycle, `synchronized`, `wait`/`notify`, explicit locks, atomics and CAS, synchronizers, deadlocks and interruption. The visibility and ordering rules behind them are in [Java Memory Model](java-memory-model.md). Pools are in [Executors and Thread Pools](executors-thread-pools.md).

## Threads

### Platform threads

A `java.lang.Thread` created the classic way is a **platform thread**: a thin wrapper around an OS thread, scheduled by the OS. Each has its own stack (commonly 1 MB reserved by default), and creation and context switching cost microseconds and kernel work. That cost is why servers use pools, and why Java 21 added [virtual threads](virtual-threads.md).

### Thread states (`Thread.State`)

```mermaid
stateDiagram-v2
    [*] --> NEW
    NEW --> RUNNABLE: start()
    RUNNABLE --> BLOCKED: waiting to enter synchronized
    BLOCKED --> RUNNABLE: monitor acquired
    RUNNABLE --> WAITING: wait(), join(), LockSupport.park()
    WAITING --> RUNNABLE: notify(), unpark(), joined thread ends
    RUNNABLE --> TIMED_WAITING: sleep(t), wait(t), join(t), parkNanos()
    TIMED_WAITING --> RUNNABLE: timeout or signal
    RUNNABLE --> TERMINATED: run() returns or throws
    TERMINATED --> [*]
```

Key points for reading thread dumps:

- **RUNNABLE** includes threads executing *and* threads blocked in native I/O (socket reads show as RUNNABLE in `java.net.SocketInputStream.socketRead0` or NIO equivalents). RUNNABLE does not mean "using CPU".
- **BLOCKED** means waiting for a **monitor** (`synchronized`). Many BLOCKED threads on the same lock means contention.
- Threads waiting on a `ReentrantLock` show as **WAITING (parking)** in `LockSupport.park`, not BLOCKED.
- Calling `start()` twice throws `IllegalThreadStateException`. Calling `run()` directly runs the code in the current thread.

### Daemon threads

The JVM exits when only daemon threads remain. Daemon threads are abandoned at exit without running `finally` blocks, so never use them for work that must complete (flushing a file, committing offsets).

## synchronized

```java
public synchronized void debit(long amount) { ... }          // locks `this`
public static synchronized void reset() { ... }               // locks the Class object

public void credit(long amount) {
    synchronized (lock) { ... }                                // locks a private object
}
```

What it gives you:

1. **Mutual exclusion:** at most one thread holds an object's monitor at a time.
2. **Visibility and ordering:** unlock happens-before the next lock of the same monitor.
3. **Reentrancy:** a thread that holds a monitor can acquire it again (count incremented), so a synchronized method can call another synchronized method on the same object.
4. **Automatic release** on normal exit or exception.

What it does not give you: timeouts, interruptible waiting, fairness, or trying without blocking.

### How monitors work in HotSpot

Every object can act as a monitor. HotSpot keeps lock state in the object header's mark word:

| State | When | Cost |
|---|---|---|
| Unlocked | | |
| Lightweight (thin) lock | Uncontended, acquired with a CAS | Very cheap |
| Inflated (heavyweight) monitor | Contention, or `wait()` called | OS-level parking. Threads spin briefly first (adaptive spinning) |

**Biased locking**, which made repeated locking by the same thread even cheaper, was disabled by default in JDK 15 and later removed (JEP 374), because modern code rarely benefits and it complicated the JVM. Do not cite it as a current optimisation. HotSpot has also been reworking lightweight locking implementation details in recent releases. Treat lock-state internals as implementation details.

### Best practices

- Lock on a **private final** object, not `this` or a public object that outside code can also lock.
- Never lock on `String` literals, boxed integers (`Integer` cache), or `Class` objects of shared libraries: they are shared instances.
- Keep critical sections short. Never do I/O or remote calls while holding a lock.

## wait, notify and condition queues

`wait()`, `notify()` and `notifyAll()` must be called while holding the object's monitor (otherwise `IllegalMonitorStateException`). `wait()` releases the monitor and suspends. After being notified, the thread must reacquire the monitor before returning.

**Always wait in a loop** that re-checks the condition, because of **spurious wakeups** and because another thread may have consumed the condition first:

```java
class BoundedBuffer<T> {
    private final Object lock = new Object();
    private final Deque<T> items = new ArrayDeque<>();
    private final int capacity;

    BoundedBuffer(int capacity) { this.capacity = capacity; }

    void put(T item) throws InterruptedException {
        synchronized (lock) {
            while (items.size() == capacity) lock.wait();   // loop, not if
            items.addLast(item);
            lock.notifyAll();                               // wake consumers
        }
    }

    T take() throws InterruptedException {
        synchronized (lock) {
            while (items.isEmpty()) lock.wait();
            T item = items.removeFirst();
            lock.notifyAll();                               // wake producers
            return item;
        }
    }
}
```

`notify()` wakes one arbitrary waiter, `notifyAll()` wakes all. With different kinds of waiters on the same monitor (producers and consumers), `notify()` can wake the wrong kind and cause a stall. Prefer `notifyAll()`, or use `Condition`s, or better, a `BlockingQueue`. In real code you rarely write this yourself, but interviewers like to see it.

## Explicit locks (`java.util.concurrent.locks`)

### ReentrantLock

```java
private final ReentrantLock lock = new ReentrantLock();

boolean tryReserve(String seatId) throws InterruptedException {
    if (!lock.tryLock(200, TimeUnit.MILLISECONDS)) {
        return false;                      // could not get the lock: back off
    }
    try {
        return doReserve(seatId);
    } finally {
        lock.unlock();                     // always in finally
    }
}
```

| Capability | `synchronized` | `ReentrantLock` |
|---|---|---|
| Reentrant | Yes | Yes |
| Release | Automatic | Manual, in `finally` |
| Try without blocking | No | `tryLock()` |
| Timeout | No | `tryLock(timeout)` |
| Interruptible wait for the lock | No | `lockInterruptibly()` |
| Fairness option | No | `new ReentrantLock(true)` |
| Multiple condition queues | One per monitor | `newCondition()` as many as needed |
| Lock across methods (acquire in one, release in another) | No (block scoped) | Possible (but risky) |
| Diagnostics | Thread dumps | `isLocked`, `getQueueLength`, thread dumps |

Internally, `ReentrantLock` is built on **`AbstractQueuedSynchronizer` (AQS)**: a volatile `int state` updated with CAS, plus a FIFO queue of waiting threads that park with `LockSupport.park`. `Semaphore`, `CountDownLatch` and `ReentrantReadWriteLock` are built on AQS too.

**Fairness:** a fair lock grants access in arrival order, which avoids starvation but cuts throughput because it prevents "barging" by a thread that is already running. The default (non-fair) is right for most cases.

Use `synchronized` by default for simple critical sections. Use `ReentrantLock` when you need timeouts, interruptibility, multiple conditions or fairness.

### ReadWriteLock

`ReentrantReadWriteLock` allows many concurrent readers or one writer. It helps only when reads dominate, read sections are long enough to matter, and contention is real. Otherwise its bookkeeping costs more than a simple lock. Writers can starve under constant reads in non-fair mode. A lock can be **downgraded** (acquire write, acquire read, release write) but not upgraded (read to write deadlocks if two readers try).

### StampedLock (Java 8)

Provides **optimistic reads**: read without locking, then validate the stamp. If a write happened meanwhile, retry with a real read lock.

```java
private final StampedLock sl = new StampedLock();
private double x, y;

double distanceFromOrigin() {
    long stamp = sl.tryOptimisticRead();
    double cx = x, cy = y;                     // read into locals
    if (!sl.validate(stamp)) {                 // a write happened, fall back
        stamp = sl.readLock();
        try { cx = x; cy = y; } finally { sl.unlockRead(stamp); }
    }
    return Math.hypot(cx, cy);
}
```

Caveats: **not reentrant**, no `Condition` support, and optimistic sections may observe inconsistent values, so they must only read into locals and validate before using them.

## Atomics and CAS

### Compare-and-swap

A CAS instruction atomically sets a memory location to a new value **only if** it still holds an expected value, and reports whether it succeeded. Atomic classes loop on CAS:

```java
// What AtomicLong.incrementAndGet effectively does (simplified)
long prev, next;
do {
    prev = value;            // volatile read
    next = prev + 1;
} while (!compareAndSet(prev, next));
return next;
```

On modern hardware `getAndAdd` compiles to a single atomic instruction (for example `lock xadd` on x86), but the retry pattern is how `updateAndGet`/`accumulateAndGet` work.

| Class | Use |
|---|---|
| `AtomicInteger`, `AtomicLong`, `AtomicBoolean` | Counters, flags, sequence numbers |
| `AtomicReference<V>` | Atomically swap an immutable object (state machine, config snapshot) |
| `AtomicStampedReference` / `AtomicMarkableReference` | Avoid the ABA problem |
| `LongAdder` / `LongAccumulator` | High-contention counters where you read rarely |
| `AtomicIntegerArray`, field updaters, `VarHandle` | Advanced, memory-efficient variants |

### Lock-free does not mean wait-free

Under heavy contention CAS loops retry repeatedly, burning CPU. `LongAdder` avoids this by spreading updates across cells and summing on read. Rule of thumb: `AtomicLong` when you need the exact current value frequently (sequence generation), `LongAdder` for statistics and metrics.

### The ABA problem

A thread reads value A, gets delayed, another thread changes it to B and back to A, and the first thread's CAS succeeds even though the state changed in between. It matters mostly for lock-free data structures that reuse nodes. `AtomicStampedReference` pairs the reference with a version stamp. In business code, the same idea is **optimistic locking with a version column** (see [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md)).

### Atomic state transitions

```java
enum State { PENDING, PROCESSING, DONE }
private final AtomicReference<State> state = new AtomicReference<>(State.PENDING);

boolean startProcessing() {
    return state.compareAndSet(State.PENDING, State.PROCESSING);   // exactly one winner
}
```

## Synchronizers

| Synchronizer | Purpose | Reusable? | Example |
|---|---|---|---|
| `CountDownLatch` | Wait until N events have happened | No | Wait for N downstream warm-up calls before marking ready |
| `CyclicBarrier` | N threads wait for each other, then proceed together | Yes | Phased parallel computation |
| `Semaphore` | Limit concurrent access to N permits | Yes | Cap concurrent calls to a rate-limited partner API |
| `Phaser` | Flexible, dynamic barrier with phases | Yes | Advanced |
| `Exchanger` | Two threads swap objects | Yes | Rare |

```java
private final Semaphore pspPermits = new Semaphore(20);      // at most 20 in flight

PaymentResult callPsp(PaymentRequest req) throws InterruptedException {
    if (!pspPermits.tryAcquire(100, TimeUnit.MILLISECONDS)) {
        throw new BulkheadFullException("PSP concurrency limit reached");
    }
    try {
        return pspClient.authorize(req);
    } finally {
        pspPermits.release();
    }
}
```

This is the core of a **bulkhead** (see [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)), and the recommended way to limit concurrency with virtual threads.

## ThreadLocal

A `ThreadLocal<T>` gives each thread its own value. Common uses: per-thread `SimpleDateFormat` (better: use the thread-safe `DateTimeFormatter`), transaction and security context in Spring (`TransactionSynchronizationManager`, `SecurityContextHolder`), logging MDC.

Risks:

- **Leaks in thread pools.** Pool threads live forever, so a value you never `remove()` stays reachable, carrying data into the next request (wrong user context!) and retaining memory. Always clear in `finally`.
- **Lost context across threads.** Work handed to another thread (`@Async`, `CompletableFuture`, reactive pipelines) does not carry ThreadLocals unless explicitly propagated (`TaskDecorator`, Micrometer context propagation).
- **With virtual threads**, millions of threads each with their own ThreadLocal copies can use a lot of memory. Scoped values (preview in recent JDKs) are the intended replacement for many uses.

## Deadlock, livelock and starvation

### Deadlock

Four conditions (Coffman) must all hold:

1. **Mutual exclusion:** resources held exclusively.
2. **Hold and wait:** a thread holds one resource while waiting for another.
3. **No preemption:** resources cannot be forcibly taken.
4. **Circular wait:** a cycle of threads each waiting for the next.

```java
// Thread 1: transfer(a, b)   Thread 2: transfer(b, a)
void transfer(Account from, Account to, long amount) {
    synchronized (from) {
        synchronized (to) {        // T1 holds a waits b, T2 holds b waits a: deadlock
            from.debit(amount);
            to.credit(amount);
        }
    }
}
```

Fix by breaking circular wait with a **global lock order**:

```java
void transfer(Account from, Account to, long amount) {
    Account first  = from.id().compareTo(to.id()) < 0 ? from : to;
    Account second = first == from ? to : from;
    synchronized (first) {
        synchronized (second) {
            from.debit(amount);
            to.credit(amount);
        }
    }
}
```

Other strategies: `tryLock` with timeout and back-off (breaks hold-and-wait), coarser single lock, or avoiding shared locks entirely. The same reasoning applies to **database row locks**: update accounts in a consistent order (for example by id) to avoid DB deadlocks. See [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md).

Detection: `jstack <pid>` or `jcmd <pid> Thread.print` reports "Found one Java-level deadlock" for monitor and `ReentrantLock` cycles. `ThreadMXBean.findDeadlockedThreads()` does it programmatically.

### Livelock and starvation

- **Livelock:** threads keep responding to each other and retrying without progress (two `tryLock` loops backing off in lockstep). Add randomized back-off.
- **Starvation:** a thread never gets the resource (unfair locks, writers starved by readers, low-priority threads). Fair locks or redesign.

## Interruption

Java has no safe way to forcibly stop a thread (`Thread.stop` is deprecated and removed in recent JDKs). **Interruption is a cooperative cancellation request**:

- `thread.interrupt()` sets the interrupt flag. Blocking methods such as `sleep`, `wait`, `join`, `BlockingQueue.take` and `lockInterruptibly` throw `InterruptedException` and **clear the flag**.
- Code that is not blocked should check `Thread.currentThread().isInterrupted()` periodically.
- Plain socket I/O (`java.io`) is **not** interruptible. Use timeouts, or close the socket. NIO interruptible channels are closed on interrupt.

Handling `InterruptedException` correctly:

```java
try {
    queue.take();
} catch (InterruptedException e) {
    Thread.currentThread().interrupt();   // restore the flag so callers know
    return;                               // or throw a domain exception
}
```

**Never swallow it silently.** That breaks executor shutdown (`shutdownNow` relies on interruption) and graceful termination.

## Real-world backend examples

- **Concurrent balance updates** in a wallet service are protected in the **database** (row lock or optimistic version), not by `synchronized`, because multiple instances run. JVM locks only coordinate threads in one process.
- **Limiting concurrent calls** to a card network with a `Semaphore`.
- **Startup coordination:** `CountDownLatch` waits until Kafka listeners are assigned partitions before an integration test proceeds.
- **Shared mutable state in a Spring singleton** (a `SimpleDateFormat` field, a counter `int`) is a data race. Make beans stateless.
- **Graceful shutdown** of worker threads through interruption and `ExecutorService.shutdown()`.

## Failure scenarios and edge cases

| Symptom in production | Likely cause | Diagnosis | Fix |
|---|---|---|---|
| Requests hang, CPU idle | Deadlock | `jstack` shows "Found one Java-level deadlock" | Lock ordering, `tryLock` with timeout |
| Throughput collapses under load, many BLOCKED threads | Lock contention on a hot monitor | Thread dumps show many threads waiting on the same lock address | Shrink critical sections, finer locks, lock-free structures |
| CPU high, no progress | Livelock or CAS spin under contention | Profiler shows retry loops | Back-off, `LongAdder`, redesign |
| Wrong user data in a response | ThreadLocal not cleared in a pooled thread | Code review, reproduce with pool size 1 | `try/finally` `remove()` |
| Executor never shuts down | Tasks swallow interrupts or block on non-interruptible I/O | Thread dump at shutdown | Restore interrupts, timeouts on I/O |
| Lost updates on counters | Unsynchronized `++` | Code review, jcstress | Atomics |
| `IllegalMonitorStateException` | `wait`/`notify` without holding the monitor, or `unlock` by a non-owner | Stack trace | Correct locking |

## Performance considerations

- **Contention**, not locking itself, is what hurts. Uncontended locks cost tens of nanoseconds.
- Reduce the time locks are held, and reduce the number of threads competing (fewer, well-sized pools).
- Prefer **immutability and confinement** over sharing.
- **Amdahl's law:** the serial fraction of work caps speed-up. A lock held for 10% of each request limits scaling to at most 10x regardless of cores.
- Context switching costs microseconds. Thousands of runnable platform threads thrash the scheduler.

## Trade-offs

| Approach | Strengths | Weaknesses |
|---|---|---|
| `synchronized` | Simple, automatic release, JIT-optimised | No timeout or interruptibility |
| `ReentrantLock` | Timeouts, interruptible, conditions, fairness | Must unlock in `finally`, more verbose |
| `ReadWriteLock` / `StampedLock` | Read concurrency | Complexity. Only wins for read-heavy, long reads |
| Atomics / CAS | Lock-free, fast for single variables | Hard to compose, spin under contention |
| Concurrent collections / queues | Tested, scalable building blocks | Compound logic still needs care |
| Immutability / message passing | No locks at all | Copying cost, design discipline |

## Common mistakes and misconceptions

- **"`synchronized` on a method locks the class."** Instance methods lock `this`. Only static ones lock the class.
- **"RUNNABLE in a thread dump means burning CPU."** It includes native I/O waits.
- **Using `if` instead of `while` around `wait()`.**
- **Forgetting `unlock()` in `finally`.**
- **Swallowing `InterruptedException`.**
- **Using JVM locks to protect state shared across service instances.** Use the database or a distributed lock (see [Distributed Locks](../05-redis-caching/distributed-locks.md)).
- **Thinking `volatile` or atomics make multi-step invariants safe.**
- **Locking on interned strings or boxed values.**

## Interview questions

<details>
<summary>1. synchronized vs ReentrantLock?</summary>

Both are reentrant mutual-exclusion locks with the same memory semantics. `synchronized` is block-structured with automatic release and simpler syntax. `ReentrantLock` adds `tryLock` (optionally with timeout), interruptible acquisition, optional fairness, multiple `Condition` objects, and introspection, at the cost of manual `unlock` in `finally`. Default to `synchronized`, and use `ReentrantLock` when one of those features is needed.
</details>

<details>
<summary>2. Why must wait() be called in a loop?</summary>

Because a thread can wake without the condition being true: spurious wakeups are permitted, `notifyAll` wakes every waiter though only one may proceed, and another thread can change the state between the notification and reacquiring the monitor. Re-checking the condition in a `while` loop handles all three.
</details>

<details>
<summary>3. What is CAS and what is the ABA problem?</summary>

Compare-and-swap atomically replaces a value only if it equals an expected value, returning success or failure. Atomic classes retry it in a loop. ABA happens when a value changes from A to B and back to A between a thread's read and its CAS, so the CAS succeeds despite intervening changes. A version stamp (`AtomicStampedReference`, or a version column in a DB) detects it.
</details>

<details>
<summary>4. AtomicLong vs LongAdder?</summary>

`AtomicLong` keeps a single value and updates it with CAS, giving an exact value at all times, but under heavy contention threads retry repeatedly. `LongAdder` spreads increments across cells per contending thread and sums them on `sum()`, giving much better write throughput at the cost of more memory and a non-atomic snapshot read. Use `LongAdder` for metrics and counters read occasionally, `AtomicLong` for sequence numbers or values read often.
</details>

<details>
<summary>5. What are the conditions for deadlock and how do you prevent it?</summary>

Mutual exclusion, hold-and-wait, no preemption, and circular wait. Prevent by breaking one: impose a global ordering on lock acquisition (breaks circular wait), use `tryLock` with timeout and release-and-retry (breaks hold-and-wait), or use a single coarser lock. Detect with thread dumps or `ThreadMXBean.findDeadlockedThreads`. The same principles apply to database locks.
</details>

<details>
<summary>6. How does interruption work and how should InterruptedException be handled?</summary>

`interrupt()` sets a flag. Blocking calls that support interruption throw `InterruptedException` and clear the flag, while running code can poll `isInterrupted()`. It is cooperative cancellation. When you catch it and cannot propagate it, restore the flag with `Thread.currentThread().interrupt()` and exit promptly. Swallowing it breaks executor shutdown and cancellation.
</details>

<details>
<summary>7. What is AQS?</summary>

`AbstractQueuedSynchronizer` is the framework behind most `java.util.concurrent` locks and synchronizers. It manages a volatile `int` state changed via CAS and a FIFO queue of waiting threads that park and unpark. Subclasses define what acquiring and releasing mean: exclusive ownership with reentrancy count for `ReentrantLock`, permits for `Semaphore`, a count for `CountDownLatch`.
</details>

<details>
<summary>8. When is ReadWriteLock worth using?</summary>

When reads greatly outnumber writes, read critical sections are long enough for parallelism to matter, and there is genuine contention. For short sections the extra bookkeeping usually makes it slower than a plain lock. For read-mostly data, an immutable snapshot published through a volatile reference is often simpler and faster.
</details>

<details>
<summary>9. Why are ThreadLocals dangerous in thread pools?</summary>

Pooled threads outlive requests, so values set and not removed persist into later tasks, leaking memory and, worse, leaking context such as user identity or tenant between requests. Always remove in `finally`, and propagate context explicitly when handing work to other threads.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Two concurrent transfers between the same two wallets hang forever in a single-instance service.</summary>

Classic lock-ordering deadlock: each transfer locks the source then the destination, in opposite orders. Confirm with `jstack`. Fix with a consistent order (lock the lower account id first), or `tryLock` with timeout. More importantly, in a real multi-instance wallet service, put the consistency in the database: update both rows in one transaction in id order, or use a ledger with append-only entries and constraints.
</details>

<details>
<summary>Scenario B: After a deploy, throughput dropped 5x. Thread dumps show 180 of 200 Tomcat threads BLOCKED on the same monitor in a logging or metrics class.</summary>

A synchronized hot path, perhaps a synchronous appender, a synchronized `SimpleDateFormat` wrapper, or a synchronized cache. Identify the lock owner from the dump, then remove the contention: use a thread-safe lock-free alternative (`DateTimeFormatter`, async appender, `ConcurrentHashMap`, `LongAdder`), shorten the critical section, or move I/O out of it.
</details>

<details>
<summary>Scenario C: A batch job's executor never terminates on shutdown, and the pod is killed after the grace period.</summary>

Worker tasks either swallow `InterruptedException` (so `shutdownNow` cannot stop them), loop without checking interruption, or block in non-interruptible socket reads without timeouts. Fix: restore and honour interrupts, add read timeouts, check `isInterrupted()` in loops, and implement graceful shutdown (`shutdown`, `awaitTermination`, then `shutdownNow`) within the termination grace period.
</details>

## What an SDE-2 should know

- Thread states and how to read them in a thread dump.
- `synchronized` semantics, monitors, `wait`/`notify` with loops.
- `ReentrantLock` features, AQS basics, read-write and stamped locks and when they pay off.
- CAS, atomics, `LongAdder`, ABA.
- Synchronizers, especially `Semaphore` and `CountDownLatch`.
- Deadlock conditions, prevention, detection. Interruption etiquette. ThreadLocal risks.
- That JVM locks do not coordinate across service instances.

## Quick revision summary

- Platform thread = OS thread. RUNNABLE includes native I/O waits. BLOCKED = waiting for a monitor.
- `synchronized`: exclusion, visibility, reentrant, auto-release. `wait` in a `while` loop.
- `ReentrantLock`: tryLock, timeout, interruptible, fairness, conditions. Unlock in `finally`.
- CAS underpins atomics. `LongAdder` for contended counters. ABA → version stamps.
- Deadlock = mutual exclusion + hold-and-wait + no preemption + circular wait. Order locks.
- Restore interrupts. Clear ThreadLocals. Never lock on shared literals.

## Sources

- JLS chapter 17, Threads and Locks: https://docs.oracle.com/javase/specs/jls/se21/html/jls-17.html
- `java.util.concurrent.locks` package: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/locks/package-summary.html
- `ReentrantLock` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/locks/ReentrantLock.html
- `StampedLock` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/locks/StampedLock.html
- `AbstractQueuedSynchronizer` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/locks/AbstractQueuedSynchronizer.html
- `LongAdder` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/atomic/LongAdder.html
- `Thread.State` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Thread.State.html
- `Object.wait` API (spurious wakeups): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Object.html#wait(long,int)
- JEP 374, Deprecate and Disable Biased Locking: https://openjdk.org/jeps/374
- Brian Goetz et al., *Java Concurrency in Practice*, chapters 2, 5, 10, 13–15 (book).
