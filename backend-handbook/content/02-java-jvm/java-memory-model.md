# Java Memory Model

**Priority: Must know.** Almost every concurrency question reduces to visibility, ordering or atomicity. The Java Memory Model (JMM) defines which of these you get and when. Without it, `volatile`, double-checked locking and "why did my flag never stop the thread" cannot be explained properly.

## What it is

The JMM (Java Language Specification, chapter 17.4) defines **which values a read of a shared variable is allowed to return** in a multithreaded program. It is a contract between programmers, compilers (javac and JIT) and hardware: as long as your program has no **data races**, it behaves as if all actions happened in a single global order (**sequential consistency for data-race-free programs**). If it has data races, many surprising outcomes are legal.

It is *not* about heap layout. "Memory model" here means the semantics of concurrent memory access. Heap structure is in [JVM Architecture](jvm-architecture.md).

## Why it exists

Performance comes from reordering and caching:

- **Compilers** reorder instructions, keep values in registers, hoist reads out of loops, and eliminate "redundant" loads.
- **CPUs** execute out of order, buffer stores (store buffers), and keep per-core caches. Different architectures allow different reorderings (x86 is relatively strong, ARM is weaker).

All of this is invisible in a single thread: the result is as if code ran in program order (**as-if-serial** semantics). Across threads it becomes visible. The JMM tells you exactly what synchronization you need for another thread to observe your writes, in the order you made them.

## The three problems

| Problem | Meaning | Example |
|---|---|---|
| **Visibility** | A write by one thread may never be seen by another | A `running = false` flag that a worker loop never observes |
| **Ordering** | Writes may appear to another thread in a different order | Another thread sees `initialized = true` before the fields it guards |
| **Atomicity** | A compound operation may interleave with others | `count++` is read, add, write. Two threads lose updates |

### Visibility failure

```java
class Worker {
    private boolean running = true;          // not volatile: a data race

    void stop() { running = false; }

    void loop() {
        while (running) {                    // JIT may hoist the read: while (true)
            doWork();
        }
    }
}
```

The JIT is allowed to read `running` once and turn the loop into an infinite loop, because nothing in this thread changes it and there is no synchronization. Declaring it `volatile` fixes it.

### Ordering failure

```java
class Config {
    int timeoutMs;
    boolean ready;                         // not volatile

    void init() {                          // thread A
        timeoutMs = 3000;
        ready = true;                      // may become visible before timeoutMs
    }
    int read() {                           // thread B
        return ready ? timeoutMs : -1;     // may return 0
    }
}
```

## Happens-before

The JMM's central concept. If action A **happens-before** action B, then A's effects are visible to B and A is ordered before B. Without a happens-before relation between a write and a read of the same variable (with at least one being a write and no synchronization), you have a **data race**.

Rules you should be able to list:

| Rule | Statement |
|---|---|
| Program order | Each action in a thread happens-before every later action in that same thread |
| Monitor lock | An **unlock** of a monitor happens-before every subsequent **lock** of that same monitor |
| Volatile | A **write** to a volatile field happens-before every subsequent **read** of that same field |
| Thread start | `Thread.start()` happens-before any action in the started thread |
| Thread termination | All actions in a thread happen-before another thread returns from `join()` on it (or sees `isAlive()` false) |
| Interruption | A call to `interrupt()` happens-before the interrupted thread detects the interrupt |
| Finalizer | End of constructor happens-before the start of the finalizer |
| Transitivity | If A hb B and B hb C, then A hb C |

`java.util.concurrent` adds more through its documented memory consistency effects: putting into a `ConcurrentHashMap` or `BlockingQueue` happens-before the retrieval; actions before submitting a task to an `Executor` happen-before the task runs; actions in a task happen-before `Future.get()` returns; `CountDownLatch.countDown()` happens-before a successful `await()` return.

### Piggybacking through transitivity

```mermaid
sequenceDiagram
    participant A as Thread A
    participant V as volatile ready
    participant B as Thread B
    A->>A: timeoutMs = 3000 (plain write)
    A->>V: ready = true (volatile write)
    V->>B: B reads ready == true (volatile read)
    B->>B: reads timeoutMs, sees 3000
    Note over A,B: plain write hb volatile write (program order),<br/>volatile write hb volatile read,<br/>volatile read hb plain read (program order)
```

Making only `ready` volatile fixes the ordering example above. Everything A wrote before the volatile write is visible to B after it reads the volatile and sees `true`. This is how safe publication works.

## volatile

A `volatile` field guarantees:

1. **Visibility:** every read sees the most recent write in the synchronization order.
2. **Ordering:** writes before a volatile write cannot be moved after it. Reads after a volatile read cannot be moved before it. (Acquire/release semantics, plus a total order over all volatile accesses.)
3. **Atomic reads and writes of `long` and `double`.** (Non-volatile 64-bit writes may be split in two per JLS 17.7, although modern 64-bit JVMs do not tear them in practice.)

It does **not** make compound actions atomic. `volatileCounter++` still loses updates. Use `AtomicLong`, `LongAdder` or a lock.

**When volatile is enough:** a single writer and many readers, status flags, publishing an immutable object reference, and the double-checked locking idiom.

Implementation note: on x86, a volatile write is compiled with a store-load barrier (often a locked instruction), and volatile reads are nearly free. On ARM both need barriers. This is an implementation detail, but it explains why volatile writes are not free.

## synchronized and the JMM

A `synchronized` block gives **mutual exclusion** and **visibility**: when a thread exits a monitor (unlock), all its writes become visible to the next thread that enters the *same* monitor (lock). Two threads synchronizing on *different* objects get no guarantees relative to each other.

`java.util.concurrent.locks.Lock` implementations provide the same memory semantics as monitors (their documentation says so explicitly).

## Safe publication

Making an object visible to other threads is **publication**. An object is **safely published** if both the reference and the object's state become visible together. Safe ways:

- Initialise it in a static initializer (`static final Foo FOO = new Foo()`).
- Store the reference in a `volatile` field or an `AtomicReference`.
- Store it in a `final` field of a properly constructed object.
- Store it in a field guarded by a lock.
- Put it in a thread-safe collection (`ConcurrentHashMap`, `BlockingQueue`).

**Unsafe publication** example: assigning to a plain field that another thread reads. The other thread can see the reference but default values (`0`, `null`) in the object's fields.

**Do not let `this` escape during construction** (registering a listener, starting a thread in the constructor). Other threads could see a partially constructed object.

## final fields

The JMM gives `final` fields special treatment (JLS 17.5): if an object is **properly constructed** (the `this` reference does not escape during construction), any thread that obtains a reference to the object sees the correctly initialised values of its `final` fields, and of objects reachable through them as of the end of construction, even if the reference was published through a data race.

That is why **immutable objects** (all fields `final`, no mutation after construction, no `this` escape) are thread-safe without any synchronization. Java `record`s have final fields, so they get this property for their own fields (but not for mutable objects they reference, such as a `List` that is changed later).

## Double-checked locking

```java
class RatesCache {
    private static volatile RatesCache instance;   // volatile is required

    static RatesCache get() {
        RatesCache local = instance;               // one volatile read on the fast path
        if (local == null) {
            synchronized (RatesCache.class) {
                local = instance;
                if (local == null) {
                    instance = local = new RatesCache();
                }
            }
        }
        return local;
    }
}
```

Without `volatile`, the write of the reference can be reordered with the writes inside the constructor. Another thread on the fast path could see a non-null reference to an object whose fields are still default. This was broken before Java 5's revised memory model (JSR-133) and remains broken without `volatile`. The holder-class idiom (see [JVM Architecture](jvm-architecture.md)) or an `enum` singleton is simpler.

## Atomicity and word tearing

- Reads and writes of references and of primitives except `long`/`double` are atomic.
- Non-volatile `long`/`double` may be non-atomic per the spec.
- Compound operations (check-then-act, read-modify-write) are never atomic without synchronization or CAS. Examples: `if (!map.containsKey(k)) map.put(k, v)`, `count++`, lazy initialisation.

Use `putIfAbsent`/`computeIfAbsent` on `ConcurrentHashMap`, atomics for counters, or locks.

## VarHandles and memory ordering modes (advanced)

Java 9 introduced `VarHandle` with explicit access modes, which `java.util.concurrent` uses internally:

| Mode | Guarantee |
|---|---|
| Plain | Like a normal field access |
| Opaque | Coherent per variable, no ordering with other variables |
| Release / Acquire | Release on write, acquire on read (one-directional ordering) |
| Volatile | Full volatile semantics |

`AtomicInteger.lazySet` (equivalent to `setRelease`) is the classic example: a cheaper write when you only need ordering of earlier writes, not immediate visibility. Application code rarely needs these.

## False sharing

Separate variables on the same CPU **cache line** (commonly 64 bytes) written by different threads cause the line to bounce between cores, degrading throughput even though there is no logical sharing. JDK internals use padding (`@jdk.internal.vm.annotation.Contended`, available to applications only with `-XX:-RestrictContended`). `LongAdder` avoids contention partly by spreading counts across padded cells. This is a performance issue, not a correctness one.

## Real-world backend examples

- **Feature flag or config refresh:** a background thread reloads configuration and publishes an immutable `Config` snapshot through a `volatile` field (or `AtomicReference`). Request threads read the reference once per request. No locks, consistent snapshot.
- **Graceful shutdown:** a Kafka consumer loop checks a `volatile boolean running` or uses `consumer.wakeup()`.
- **Metrics counters** in a hot path: `LongAdder` rather than a synchronized counter.
- **Lazy initialization of an expensive client:** holder idiom, or let Spring manage it as a singleton bean, initialised once during context startup before any request threads use it.
- **Spring singletons are shared across request threads.** Mutable fields in a `@Service` are data races unless guarded. Prefer stateless beans.

## Failure scenarios and edge cases

| Symptom | Underlying cause | Fix |
|---|---|---|
| Thread never stops after flag set | Non-volatile flag, read hoisted | `volatile`, or interrupt |
| Intermittent `NullPointerException` on a field that is "always set" | Unsafe publication, partially constructed object | Safe publication, final fields |
| Lost counter updates | `count++` on shared field (even volatile) | `AtomicLong`, `LongAdder`, lock |
| Works on x86, fails on ARM (Graviton, Apple Silicon) | Relied on stronger hardware ordering | Correct synchronization per JMM |
| Test passes, production fails under load | Races are timing-dependent | Use tools: jcstress, thread sanitizers, code review |
| Stale value read from a `HashMap` shared between threads | No happens-before between put and get | `ConcurrentHashMap`, or immutable map published safely |

## Performance considerations

- Uncontended `synchronized` is cheap on modern JVMs. Contention (and the resulting parking of threads) is what costs.
- Volatile reads are cheap. Volatile writes cost a barrier.
- Immutable snapshots plus a volatile reference scale well for read-mostly data.
- Excessive sharing of mutable state limits scalability more than any specific primitive. Design for confinement (thread-local work, message passing, per-request objects).

## Trade-offs

| Tool | Gives | Does not give | Use for |
|---|---|---|---|
| `volatile` | Visibility, ordering | Atomic compound actions | Flags, publishing immutable snapshots |
| `synchronized` / `Lock` | Mutual exclusion, visibility, ordering | Non-blocking progress | Invariants across several fields |
| Atomics (CAS) | Atomic single-variable updates, visibility | Multi-variable invariants | Counters, sequence numbers, state flags |
| Immutability + safe publication | Thread safety without locks | Mutation | Configuration, value objects, DTOs |
| Confinement | No sharing at all | Sharing | Per-request state, actor-like designs |

## Common mistakes and misconceptions

- **"volatile makes `++` atomic."** It does not.
- **"synchronized is only about mutual exclusion."** It is also about visibility, and only between threads using the same lock.
- **"Each thread has its own copy of variables in a cache that eventually syncs."** A useful intuition, but the JMM is defined by happens-before, not by caches. Caches are coherent in hardware. Reordering and compiler optimisation are the bigger factor.
- **"It works on my machine, so it's correct."** Data races may only show under specific hardware or JIT decisions.
- **"Records are deeply immutable."** Only the references are final. Contained mutable collections are not protected.
- **"Reading without a lock is fine if writes are locked."** The reader also needs a happens-before edge: lock on read too, or make the field volatile.
- **Synchronizing on a non-final field** or on boxed values/string literals, which may be shared or change identity.

## Interview questions

<details>
<summary>1. What is the Java Memory Model and why do we need it?</summary>

It is the part of the language specification that defines which writes a read may observe in concurrent programs. Compilers and CPUs reorder and cache memory operations for performance. That is invisible in one thread but can make other threads see stale values or writes in a different order. The JMM defines happens-before relations created by synchronization (locks, volatile, thread start/join, concurrent utilities). If every conflicting access pair is ordered by happens-before, the program is data-race-free and behaves sequentially consistently.
</details>

<details>
<summary>2. What does volatile guarantee, and what doesn't it?</summary>

Visibility of the latest write to all threads, ordering (writes before a volatile write are visible to a thread that reads that volatile and sees the value, and accesses are not reordered across it in the relevant directions), and atomic reads/writes of `long` and `double`. It does not make compound actions such as increment or check-then-act atomic, and it does not provide mutual exclusion.
</details>

<details>
<summary>3. Explain happens-before with an example.</summary>

If thread A writes `config = newConfig` to a volatile field and thread B later reads `config` and sees `newConfig`, then everything A did before that write, including all fields set inside `newConfig`'s construction, is visible to B after the read. Program order gives A's construction hb the volatile write, the volatile rule gives write hb read, and transitivity connects them. Without volatile, B could see the reference but stale field values.
</details>

<details>
<summary>4. Why is double-checked locking broken without volatile?</summary>

The assignment of the new object's reference to the shared field can be reordered with the stores that initialise its fields, and the unsynchronized fast-path read has no happens-before relation with the writing thread. Another thread can see a non-null reference to a partially constructed object. Declaring the field volatile establishes the needed ordering and visibility.
</details>

<details>
<summary>5. How do final fields help thread safety?</summary>

For a properly constructed object (no `this` escape during construction), the JMM guarantees that any thread seeing a reference to the object sees the values its constructor assigned to final fields, and the state of objects reachable through them as of construction. That makes immutable objects safe to share even without synchronization of the reference itself.
</details>

<details>
<summary>6. What is a data race and is it always a bug?</summary>

Two accesses to the same variable from different threads, at least one a write, not ordered by happens-before. In application code it is almost always a bug, because it permits stale and reordered reads. A few JDK classes contain carefully reasoned benign races (`String.hashCode` caching is the classic example: racing threads compute the same value), but you should not write them.
</details>

<details>
<summary>7. How would you share a configuration object that is reloaded every minute with request threads?</summary>

Build a new immutable configuration object on reload and publish it by assigning it to a `volatile` field (or `AtomicReference`). Request threads read the reference once at the start of processing and use that snapshot. No locks are needed on the read path, and each request sees a consistent configuration.
</details>

<details>
<summary>8. What is false sharing?</summary>

Independent variables written by different threads that happen to sit on the same cache line. Each write invalidates the line in the other core's cache, so throughput collapses. It is fixed by padding or by structuring data per thread. `LongAdder` and `@Contended` in the JDK address it.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A Spring @Service caches exchange rates in a HashMap field, refreshed by a @Scheduled method. Occasionally requests see missing currencies or an infinite loop is suspected. What is wrong?</summary>

A plain `HashMap` mutated by the scheduler thread while request threads read it is a data race. Readers may see partially updated or inconsistent internal state, and concurrent structural modification can corrupt the map. Fix: build a new map on each refresh, wrap it with `Map.copyOf` (immutable), and publish it through a `volatile` field. Readers grab the reference once. Alternatively use `ConcurrentHashMap` if incremental updates are needed, accepting that readers may see a mix of old and new entries.
</details>

<details>
<summary>Scenario B: A shutdown flag works in tests but in production the consumer thread never exits after shutdown is requested.</summary>

The flag is not volatile, so after JIT compilation the loop no longer re-reads it. In tests the code ran interpreted or for too short a time. Make the flag volatile, or use interruption: call `interrupt()` and check `Thread.currentThread().isInterrupted()`, which also unblocks blocking calls. For a Kafka consumer, call `consumer.wakeup()` from the other thread.
</details>

<details>
<summary>Scenario C: An AtomicInteger-based state field is updated with get() then set() and occasionally two threads both transition PENDING to PROCESSING.</summary>

`get()` followed by `set()` is a check-then-act sequence that is not atomic, even with atomics. Use `compareAndSet(PENDING, PROCESSING)` and act only if it returns true. For persisted state the same principle applies in the database: a conditional update (`UPDATE ... SET status='PROCESSING' WHERE id=? AND status='PENDING'`) and check affected rows.
</details>

## What an SDE-2 should know

- The visibility, ordering and atomicity trio, with an example of each.
- Happens-before rules and how volatile piggybacking publishes other writes.
- When volatile is sufficient and when you need locks or atomics.
- Safe publication, final field semantics, immutable objects, and double-checked locking.
- How these problems appear in Spring singletons and background refresh jobs.

## Quick revision summary

- The JMM defines what reads can see. Data-race-free programs behave sequentially consistently.
- Happens-before: program order, unlock→lock (same monitor), volatile write→read (same field), start, join, transitivity.
- `volatile`: visibility and ordering, not atomic `++`.
- `synchronized`: exclusion plus visibility, only for threads using the same lock.
- Immutable objects with final fields are thread-safe. Publish via volatile, final, locks or concurrent collections.
- DCL needs `volatile`. Prefer the holder idiom or enum.

## Sources

- Java Language Specification, chapter 17.4 Memory Model: https://docs.oracle.com/javase/specs/jls/se21/html/jls-17.html#jls-17.4
- JLS 17.5, final Field Semantics: https://docs.oracle.com/javase/specs/jls/se21/html/jls-17.html#jls-17.5
- JLS 17.7, Non-Atomic Treatment of double and long: https://docs.oracle.com/javase/specs/jls/se21/html/jls-17.html#jls-17.7
- `java.util.concurrent` package summary, Memory Consistency Properties: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/package-summary.html
- JSR-133 (Java Memory Model) FAQ, Jeremy Manson and Brian Goetz: https://www.cs.umd.edu/~pugh/java/memoryModel/jsr-133-faq.html
- "The 'Double-Checked Locking is Broken' Declaration": https://www.cs.umd.edu/~pugh/java/memoryModel/DoubleCheckedLocking.html
- Doug Lea, "Using JDK 9 Memory Order Modes": https://gee.cs.oswego.edu/dl/html/j9mm.html
- OpenJDK jcstress (concurrency stress tests): https://github.com/openjdk/jcstress
- Brian Goetz et al., *Java Concurrency in Practice*, chapters 3 and 16 (book).
