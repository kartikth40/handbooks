# Garbage Collection and Tuning

**Priority: Must know.** Expect questions on how GC decides what is garbage, how G1 works, how to read a GC problem from symptoms, and how to diagnose an `OutOfMemoryError`. At SDE-2 level you should be able to choose a collector and explain the trade-off, not recite flags.

## What it is

Garbage collection automatically reclaims heap memory occupied by objects that the program can no longer reach. The collector also decides **where new objects are allocated** and **when and how** the application pauses, which is why GC choice affects latency and throughput, not just memory.

## Why it exists

Manual memory management causes use-after-free, double free and leaks. A GC removes those classes of bugs and enables fast allocation (bump-pointer allocation in thread-local buffers is cheaper than `malloc`). The costs are CPU time, memory headroom, and pauses.

## How the GC decides what is alive

### Reachability, not reference counting

HotSpot uses **tracing**: starting from **GC roots**, it follows references and marks everything reachable. Anything not marked is garbage. Cycles of objects that reference each other but are not reachable from a root are collected, which reference counting alone cannot do.

GC roots include:

- Local variables and operand stack entries in active stack frames of all threads.
- Static fields of loaded classes.
- JNI references.
- Active monitors (objects used for locking), and JVM internals (system class loader, etc.).

**A memory leak in Java** is therefore an object that is still *reachable* but no longer *needed*: entries in a static map that never get removed, listeners never deregistered, `ThreadLocal`s in pooled threads, unbounded caches.

### Reference types

| Type | Collected when | Use |
|---|---|---|
| Strong | Never, while reachable | Normal references |
| `SoftReference` | Under memory pressure, before OOM | Memory-sensitive caches (often a poor choice, see below) |
| `WeakReference` | At the next GC once only weakly reachable | `WeakHashMap`, canonicalising maps, listener registries |
| `PhantomReference` | After finalization, used with a queue | Cleanup of native resources (`Cleaner`) |

Soft-reference caches are unpredictable: the JVM clears them based on heuristics, which can cause GC thrashing under load. Prefer a bounded cache with explicit eviction (Caffeine). Finalization (`finalize()`) is deprecated for removal (JEP 421). Use `try-with-resources` or `Cleaner`.

## The generational hypothesis

Most objects die young (request-scoped DTOs, temporary strings, iterators). A few live long (caches, connection pools, Spring beans). Collectors exploit this by splitting the heap:

```mermaid
flowchart LR
    subgraph Young generation
      E[Eden] --> S0[Survivor 0]
      S0 <--> S1[Survivor 1]
    end
    S1 -->|survived N collections<br/>or survivors full| O[Old generation]
    style E fill:#dbeafe,stroke:#2563eb
```

1. New objects are allocated in **Eden**, inside a per-thread **TLAB** (thread-local allocation buffer), so allocation is a pointer bump with no locking.
2. When Eden fills, a **minor (young) GC** copies live objects from Eden and the active survivor space into the other survivor space. Dead objects cost nothing: copying collectors pay only for survivors.
3. Each survival increments an object's age. Objects older than the tenuring threshold (up to 15) are **promoted** to the old generation. Objects can be promoted early if survivors overflow (**premature promotion**).
4. The old generation is collected less often, with more expensive algorithms.

To collect the young generation alone, the GC must know which old objects point into young ones. A **card table** (and in G1, **remembered sets**) records old-to-young references, maintained by **write barriers** executed on reference stores.

## Core algorithms

| Algorithm | How | Pros | Cons |
|---|---|---|---|
| Mark-sweep | Mark live, free the rest in place | No copying | Fragmentation |
| Mark-compact | Mark, then slide live objects together | No fragmentation | Moving objects is costly |
| Copying | Copy live objects to a fresh space | Fast for mostly-dead spaces, compacts naturally | Needs spare space |

**Stop-the-world (STW)** phases pause all application threads at a **safepoint**. **Concurrent** phases run alongside the application, using barriers to track changes the application makes meanwhile.

## The collectors in modern JDKs

| Collector | Flag | Design | Best for |
|---|---|---|---|
| Serial | `-XX:+UseSerialGC` | Single-threaded, STW, generational | Tiny heaps, single-CPU containers |
| Parallel | `-XX:+UseParallelGC` | Multi-threaded STW young and old | Batch jobs, maximum throughput, pauses acceptable |
| **G1** | `-XX:+UseG1GC` (default) | Region-based, generational, mostly concurrent marking, STW evacuation with a pause goal | General purpose services, the default since JDK 9 |
| **ZGC** | `-XX:+UseZGC` | Concurrent marking *and* relocation, colored pointers, load barriers | Very low pauses (sub-millisecond targets) with large heaps |
| Shenandoah | `-XX:+UseShenandoahGC` | Concurrent compaction | Low pauses (available in many OpenJDK builds) |

Default selection: on a "server-class" machine (at least 2 CPUs and 1792 MB of memory as seen by the JVM) the default is G1. Otherwise it is Serial. In small containers (1 CPU) you may silently get Serial GC. Check with `java -Xlog:gc -version` or `-XX:+PrintCommandLineFlags`.

### G1 in detail

G1 divides the heap into equally sized **regions** (1–32 MB, chosen from heap size). Each region is Eden, Survivor, Old or **Humongous**, and roles change over time.

```mermaid
flowchart TB
    subgraph Heap regions
      direction LR
      R1[E] --- R2[E] --- R3[S] --- R4[O] --- R5[O] --- R6[H] --- R7[H] --- R8[free] --- R9[O] --- R10[E]
    end
```

Collection cycle:

1. **Young-only collections (STW):** evacuate live objects from Eden and Survivor regions into new Survivor or Old regions. Young generation size adapts to meet the pause target.
2. **Concurrent marking:** triggered when old occupancy crosses the **Initiating Heap Occupancy Percent** (adaptive by default, starting at 45%). Starts with an initial-mark piggybacked on a young pause, then marks concurrently using **SATB** (snapshot-at-the-beginning) write barriers, then a short **remark** pause and a **cleanup** phase that frees completely empty regions and computes liveness per region.
3. **Mixed collections (STW):** evacuate young regions plus a set of old regions with the most garbage first (hence "Garbage-First"), staying within the pause budget.
4. **Full GC (fallback):** if evacuation cannot find free regions (evacuation failure, "to-space exhausted") or allocation outruns marking, G1 does a full STW compaction. Parallel since JDK 10, but still a long pause. Seeing Full GCs in G1 logs means it is under-provisioned or mis-tuned.

Important details:

- **Pause goal** `-XX:MaxGCPauseMillis` (default 200 ms) is a target, not a guarantee. G1 sizes the young generation to try to meet it. Very low targets shrink young gen, causing more frequent GCs and more promotion.
- **Humongous objects** are allocations at least half a region in size. They go straight into contiguous old regions, which is expensive and can fragment the heap. Large byte arrays (big JSON payloads, file buffers) are typical culprits. Increase region size (`-XX:G1HeapRegionSize`) or avoid huge allocations by streaming.
- **Remembered sets** per region track incoming references, enabling collection of any subset of regions.
- **String deduplication** (`-XX:+UseStringDeduplication`) can reduce memory for many duplicate strings.

### ZGC in detail

- Performs marking, relocation and reference updating **concurrently**. STW pauses do not grow with heap or live-set size, and are typically well under a millisecond.
- Uses **colored pointers** (metadata bits in references) and **load barriers**: when the application loads a reference, the barrier checks whether the object moved and fixes the reference ("self-healing").
- **Generational ZGC** arrived in JDK 21 (JEP 439, enabled with `-XX:+UseZGC -XX:+ZGenerational`), became the default ZGC mode in JDK 23 (JEP 474), and non-generational mode was removed in JDK 24 (JEP 490).
- Costs: some throughput overhead from barriers and concurrent work, and it needs headroom. If allocation outpaces concurrent collection, threads stall on allocation ("allocation stall"), which looks like a pause.

### Choosing

| Requirement | Choice |
|---|---|
| Typical Spring Boot service, heap 1–16 GB, p99 in tens of ms acceptable | G1 (default) |
| Strict tail latency (payments authorisation, trading), larger heaps | Generational ZGC on JDK 21+ |
| Batch or offline jobs where total time matters | Parallel |
| Tiny containers (under 1 CPU or under ~1.7 GB) | Serial, or give the container more resources |

## Containers and heap sizing

- The JVM is **container-aware** (since JDK 10, backported to 8u191): it reads cgroup CPU and memory limits.
- Default max heap is **25% of available memory** (`MaxRAMPercentage=25`), which is wasteful for a container that only runs the JVM. Set `-XX:MaxRAMPercentage` (commonly 50–75%) or explicit `-Xmx`. Leave room for non-heap memory: metaspace, thread stacks, code cache, direct buffers (Netty, NIO), GC structures.
- If the *process* exceeds the container limit, the kernel kills it (`OOMKilled`, exit code 137) with **no Java `OutOfMemoryError` and no heap dump**. A Java `OutOfMemoryError` means the *heap* (or metaspace, etc.) limit was hit inside the JVM.
- Setting `-Xms` equal to `-Xmx` avoids heap resizing pauses and makes memory use predictable, commonly done for services.

## Diagnosing GC problems

### Enable GC logging (unified logging, JDK 9+)

```
-Xlog:gc*:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=20m
-XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/var/log/app/
```

GC logging overhead is small. Keep it enabled in production. Analyse with GCeasy, GCViewer, or JDK Mission Control (JFR has GC events too).

### Symptom to cause

| Symptom | Likely cause | Next step |
|---|---|---|
| Frequent young GCs, short pauses | High allocation rate | Profile allocations (JFR, async-profiler `-e alloc`). Reduce temporary objects, boxing, large intermediate collections |
| Old gen grows after every GC and never returns to baseline | Memory leak | Heap dump, dominator tree in Eclipse MAT |
| Old gen saw-tooth that climbs steadily, then Full GC | Promotion of medium-lived objects, or leak | Check promotion rate, survivor sizing, caches |
| Long pauses with "to-space exhausted" / "evacuation failure" | Heap too small for live set plus headroom, or humongous allocations | More heap, start marking earlier, fix large allocations |
| `GC overhead limit exceeded` | JVM spends most time in GC recovering little (Parallel GC) | Effectively out of memory. Treat as OOM |
| Pauses dominated by "Pause Remark" or reference processing | Many soft/weak references, finalizers | Reduce reference-based caches |
| High p99 latency without long GC pauses | Allocation stalls (ZGC), safepoint delays, or not GC at all | Safepoint logs (`-Xlog:safepoint`), profiling |
| Container restarts with exit 137 | Process memory exceeded limit | Native memory, heap percentage, direct buffers. Use NMT |

### OutOfMemoryError variants

| Message | Area | Typical cause |
|---|---|---|
| `Java heap space` | Heap | Leak, or live set genuinely larger than `-Xmx` (huge query result loaded into memory) |
| `GC overhead limit exceeded` | Heap | Same, detected by Parallel GC's overhead check |
| `Metaspace` | Metaspace | Class loader leak, dynamic class generation |
| `unable to create native thread` | OS | Too many threads (thread leaks, unbounded pools), ulimits, container pid limits |
| `Direct buffer memory` | Off-heap | NIO / Netty direct buffers not released, `-XX:MaxDirectMemorySize` |
| `Requested array size exceeds VM limit` | Heap | Allocating an enormous array |

### Heap dump analysis

1. Capture: `jcmd <pid> GC.heap_dump /tmp/heap.hprof` (or automatically on OOM). Heap dumps pause the JVM and can be as large as the heap. Do it on an instance removed from traffic when possible.
2. Open in **Eclipse MAT**, look at the **dominator tree** and "Leak Suspects" report: which objects retain the most memory.
3. Follow the **path to GC roots** of a large retained set to find the owning reference (for example a static `ConcurrentHashMap` in a cache class).
4. `jcmd <pid> GC.class_histogram` gives a quick count-by-class without a full dump.

## Real-world backend examples

- **Export endpoint loading 2 million rows into a `List`** causes heap spikes, humongous allocations and OOM. Fix by streaming (JDBC fetch size, `Stream<T>` repositories, paging), writing output incrementally.
- **Unbounded in-memory cache** of customer profiles keyed by id grows until Full GCs dominate. Fix with a bounded Caffeine cache with size and TTL limits.
- **Kafka consumer with large `max.poll.records`** and big messages: high allocation per batch, long GC pauses that exceed `max.poll.interval.ms` or delay heartbeats and trigger rebalances. See [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md).
- **`ThreadLocal` holding a large buffer in a Tomcat worker thread** never cleared, so memory is retained for the life of the thread.
- **Payment authorisation service** with a strict p99 target moved from G1 to generational ZGC on JDK 21, trading a few percent of CPU for consistently sub-millisecond GC pauses.

## Performance and tuning principles

1. **Measure first.** Collect GC logs and allocation profiles. Most "GC problems" are allocation or leak problems.
2. **Right-size the heap.** Too small: frequent GC and Full GCs. Too large: longer individual operations for some collectors and wasted memory. Rule of thumb: live set after Full GC times 3–4 as a starting point for throughput collectors, more headroom for concurrent ones.
3. **Reduce allocation** in hot paths: avoid needless boxing, `String.format` in loops, streams creating intermediate collections, and large temporary byte arrays.
4. **Pick the collector for the goal:** latency (ZGC), balance (G1), throughput (Parallel).
5. **Change one flag at a time** and compare under realistic load.
6. Avoid exotic flags copied from blog posts. Modern collectors are mostly self-tuning. The most effective knobs are heap size, collector choice and pause target.

## Trade-offs

The GC triangle: **throughput**, **latency** (pause time), and **footprint** (memory). Improving one usually costs another. ZGC buys latency with CPU and memory headroom. Parallel buys throughput with long pauses. A smaller heap saves memory at the cost of more frequent collections.

## Common mistakes and misconceptions

- **"Calling `System.gc()` fixes memory issues."** It requests a Full GC (with most collectors), causing a long pause. Often disabled with `-XX:+DisableExplicitGC`.
- **"Java cannot leak memory."** Reachable but unused objects are leaks.
- **"More heap is always better."** It can hide leaks and delay problems, and with some collectors lengthens pauses.
- **"GC pauses are the only source of latency spikes."** Safepoints for other operations (deoptimization, biased lock revocation in older JDKs, thread dumps), page faults, and CPU throttling in containers also stall threads.
- **"`finalize()` is a good way to release resources."** It is deprecated, unpredictable and slow.
- **"Soft references make a great cache."**
- **Confusing `OOMKilled` (kernel) with `OutOfMemoryError` (JVM).**
- **Setting `-Xmx` equal to the container limit,** leaving nothing for non-heap memory.

## Interview questions

<details>
<summary>1. How does the JVM determine which objects are garbage?</summary>

By reachability. It traces references from GC roots: thread stacks (locals, operands), static fields, JNI handles and other JVM roots. Everything reachable is live. Everything else is garbage, including unreachable cycles. Objects reachable only through soft, weak or phantom references are treated specially according to their type.
</details>

<details>
<summary>2. Explain generational GC and why it works.</summary>

Most objects die young, so the heap is split into a young generation (Eden plus two survivor spaces) and an old generation. Allocation happens in Eden through thread-local buffers. Minor GCs copy only the surviving objects, which are few, so they are cheap. Objects that survive several collections are promoted to old gen, which is collected less frequently with algorithms suited to long-lived data. Card tables or remembered sets track old-to-young references so young collections don't scan the whole old generation.
</details>

<details>
<summary>3. Explain how G1 works.</summary>

G1 splits the heap into regions assigned roles (Eden, Survivor, Old, Humongous). Young collections evacuate live objects from young regions in a stop-the-world pause sized to meet `MaxGCPauseMillis`. When old-gen occupancy crosses a threshold, it starts concurrent marking (SATB) to determine liveness per region, followed by mixed collections that evacuate young regions plus the old regions with the most garbage. Remembered sets allow collecting arbitrary region sets. If it cannot keep up, it falls back to a Full GC.
</details>

<details>
<summary>4. G1 vs ZGC: when would you choose each?</summary>

G1 is the default and offers a good balance of throughput and pauses in the tens to low hundreds of milliseconds. ZGC does marking and relocation concurrently using colored pointers and load barriers, so pauses stay sub-millisecond regardless of heap size, at the cost of some throughput and more memory headroom. Choose ZGC (generational, JDK 21+) for strict tail-latency services or large heaps, and G1 for typical services. Measure both under realistic load.
</details>

<details>
<summary>5. What are humongous objects and why do they matter?</summary>

In G1, objects at least half a region in size are allocated directly in contiguous old-generation regions. They bypass the young generation, can trigger concurrent cycles, fragment the heap, and historically were reclaimed only in certain phases. Large arrays from big JSON bodies or file buffers are typical. Mitigate by streaming, chunking, or increasing region size.
</details>

<details>
<summary>6. How do you diagnose a memory leak in production?</summary>

Confirm the pattern from GC logs or metrics: old-gen occupancy after each GC trending upward. Take a class histogram (`jcmd GC.class_histogram`) twice some time apart to see which types grow. Capture a heap dump (on an instance drained from traffic if possible, or automatically on OOM), open it in Eclipse MAT, inspect the dominator tree and path to GC roots for the largest retained sets, then fix the owning reference: unbounded map, static cache, unremoved listener, `ThreadLocal` in a pool.
</details>

<details>
<summary>7. Your container keeps getting OOMKilled but there is no OutOfMemoryError in logs. Why?</summary>

The process's total memory exceeded the cgroup limit, so the kernel killed it. The heap may be fine. Non-heap consumers (metaspace, thread stacks, direct buffers, code cache, GC structures, native libraries) plus the heap exceeded the limit, often because `-Xmx` or `MaxRAMPercentage` left too little room. Use Native Memory Tracking (`-XX:NativeMemoryTracking=summary`, then `jcmd VM.native_memory summary`), lower the heap share, cap direct memory, and limit thread counts.
</details>

<details>
<summary>8. What is a safepoint?</summary>

A point in execution where a thread's state is fully known to the JVM, so operations requiring all threads to be stopped (STW GC phases, deoptimization, some diagnostic operations) can run. Threads reach safepoints at method returns and loop back-edges (with some exceptions for counted loops). Time to safepoint can add latency if a thread runs a long loop without a safepoint poll.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A settlement batch job runs fine for small merchants but dies with OutOfMemoryError: Java heap space for a large merchant.</summary>

The job loads all transactions for the merchant into memory (a `findAll` into a `List`, or building a whole report in memory). The live set scales with data size. Fix by streaming: paged or keyset queries, JDBC fetch size with a forward-only cursor, Spring Data `Stream` inside a read-only transaction, processing and writing in chunks (Spring Batch chunk-oriented steps), and clearing the persistence context periodically if using JPA. Heap increase is only a stopgap.
</details>

<details>
<summary>Scenario B: p99 latency spikes to 800 ms every few minutes in a payment API running G1 with a 4 GB heap.</summary>

Check GC logs around the spikes. Possibilities: mixed collections with long pauses because of high old-gen occupancy, evacuation failures or Full GCs because the live set leaves too little headroom, humongous allocations from large payloads, or a remark phase with heavy reference processing. Actions depend on findings: increase heap or reduce live set, fix humongous allocations, tune IHOP so marking starts earlier, or move to generational ZGC if pause targets are strict. If GC logs show nothing, look at safepoints, CPU throttling (container CPU quota), and downstream latency.
</details>

<details>
<summary>Scenario C: Kafka consumers in a group keep rebalancing during peak traffic.</summary>

Long GC pauses (or processing that takes too long per poll batch) can delay `poll()` beyond `max.poll.interval.ms`, so the member is considered failed. Large batches of large messages also increase allocation and pause time. Check GC logs, reduce `max.poll.records`, make processing faster or asynchronous with care for offsets, size the heap and collector correctly, and consider static membership or cooperative rebalancing. See [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md).
</details>

## What an SDE-2 should know

- Reachability from GC roots, reference types, and what a leak in Java really is.
- Generational collection, TLABs, promotion, and card tables / remembered sets.
- G1's region model and cycle, and ZGC's concurrent design, with when to choose each.
- Container memory: heap percentage, non-heap consumers, OOMKilled vs `OutOfMemoryError`.
- How to diagnose: GC logs, histograms, heap dumps, MAT.

## Quick revision summary

- Tracing from roots. Unreachable cycles are collected. Leaks are reachable-but-unused objects.
- Young: Eden + survivors, copying, cheap. Old: less frequent, costlier.
- G1 (default): regions, pause target 200 ms, concurrent marking, mixed GCs, Full GC fallback.
- ZGC: concurrent relocation, load barriers, sub-ms pauses. Generational in 21+, default mode in 23+.
- Containers: set `MaxRAMPercentage`, leave non-heap headroom. Exit 137 = kernel kill.
- Diagnose with GC logs, `jcmd`, heap dumps, MAT. Reduce allocation before tuning flags.

## Sources

- HotSpot Virtual Machine Garbage Collection Tuning Guide (JDK 21): https://docs.oracle.com/en/java/javase/21/gctuning/
- G1 collector chapter: https://docs.oracle.com/en/java/javase/21/gctuning/garbage-first-g1-garbage-collector1.html
- ZGC chapter: https://docs.oracle.com/en/java/javase/21/gctuning/z-garbage-collector.html
- JEP 439, Generational ZGC: https://openjdk.org/jeps/439
- JEP 474, ZGC: Generational Mode by Default: https://openjdk.org/jeps/474
- JEP 490, ZGC: Remove the Non-Generational Mode: https://openjdk.org/jeps/490
- JEP 421, Deprecate Finalization for Removal: https://openjdk.org/jeps/421
- JEP 307, Parallel Full GC for G1: https://openjdk.org/jeps/307
- Java ergonomics (server-class machine, default heap): https://docs.oracle.com/en/java/javase/21/gctuning/ergonomics.html
- `java` command reference (`-Xlog`, `MaxRAMPercentage`): https://docs.oracle.com/en/java/javase/21/docs/specs/man/java.html
- Eclipse Memory Analyzer: https://eclipse.dev/mat/
