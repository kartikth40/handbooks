# JVM Performance and Diagnostic Tooling

**Priority: Should know.** "The service is slow, what do you do?" and "CPU is at 100%, how do you find the cause?" are standard SDE-2 questions. This chapter covers the tools and the method for production JVMs. General profiling methodology across the stack is in [Profiling and Bottleneck Analysis](../09-testing-performance/profiling-bottlenecks.md), and GC-specific diagnosis is in [Garbage Collection](garbage-collection.md).

## The method before the tools

1. **Define the symptom precisely:** high latency (which percentile, which endpoints), low throughput, high CPU, memory growth, restarts, errors.
2. **Check the obvious first:** recent deploys, traffic changes, dependency latency, saturation of pools (threads, DB connections), GC logs, container CPU throttling.
3. **Use the USE method** for each resource (CPU, memory, threads, connections, disk, network): **U**tilisation, **S**aturation (queueing), **E**rrors.
4. **Form a hypothesis, collect evidence, change one thing, measure again.**

Most "JVM performance" incidents are not JIT or GC problems. They are waiting: on locks, pools, databases or downstream services.

## The toolbox

| Tool | Use | Production-safe? |
|---|---|---|
| `jcmd <pid> <command>` | Swiss army knife: thread dumps, heap dumps, class histograms, JFR control, VM flags, native memory | Yes (heap dumps pause the JVM) |
| `jstack <pid>` | Thread dump | Yes, brief safepoint pause |
| `jmap` | Heap dumps, histograms (largely superseded by `jcmd`) | Heap dumps pause the JVM |
| `jstat -gcutil <pid> 1s` | Live GC statistics | Yes |
| **Java Flight Recorder (JFR)** | Low-overhead continuous profiling: CPU samples, allocations, locks, GC, I/O, exceptions, virtual thread pinning | Yes, designed for production (open source since JDK 11) |
| JDK Mission Control (JMC) | Analyse JFR recordings | Offline |
| **async-profiler** | Sampling CPU, allocation, lock and wall-clock profiler that avoids safepoint bias. Produces flame graphs | Yes, low overhead |
| Eclipse MAT | Heap dump analysis: dominator tree, leak suspects | Offline |
| GC logs (`-Xlog:gc*`) | GC behaviour over time | Yes, keep on |
| Native Memory Tracking (`-XX:NativeMemoryTracking=summary`) | Breakdown of non-heap memory | Small overhead. Must be enabled at startup |
| Spring Boot Actuator + Micrometer | JVM metrics (heap, GC pauses, threads, pools), thread dump and heap dump endpoints | Secure the endpoints |

Common `jcmd` commands:

```bash
jcmd <pid> help                          # list commands
jcmd <pid> Thread.print                  # thread dump
jcmd <pid> GC.class_histogram | head -30 # what is on the heap
jcmd <pid> GC.heap_dump /tmp/heap.hprof  # full heap dump (pauses the JVM)
jcmd <pid> JFR.start duration=120s filename=/tmp/rec.jfr settings=profile
jcmd <pid> VM.flags                      # effective flags
jcmd <pid> VM.native_memory summary      # needs NMT enabled at startup
```

In Kubernetes, run these with `kubectl exec` inside the container (the image needs a JDK, or use `jattach`, or an ephemeral debug container). Copy files out with `kubectl cp`.

## Thread dumps: reading and using them

A thread dump shows every thread's state and stack. Take **3 dumps a few seconds apart**: a single dump is a snapshot, repeated dumps show what is *persistently* happening.

```
"http-nio-8080-exec-17" #63 daemon prio=5 os_prio=0 tid=0x... nid=0x5f2a waiting for monitor entry
   java.lang.Thread.State: BLOCKED (on object monitor)
	at com.acme.fx.RateCache.get(RateCache.java:41)
	- waiting to lock <0x00000006c1a2b3c8> (a java.lang.Object)
	at com.acme.payment.PaymentService.quote(PaymentService.java:88)
```

What to look for:

| Pattern | Meaning |
|---|---|
| Many threads BLOCKED waiting for the same lock address | Lock contention. Find the thread that holds `- locked <same address>` |
| Many threads in `HikariPool.getConnection` (TIMED_WAITING) | DB connection pool exhausted |
| Many RUNNABLE threads in `socketRead0` / NIO read | Waiting on slow downstream I/O. Check timeouts |
| All request threads busy and the same top frames | A hot path or a common dependency |
| "Found one Java-level deadlock" | Deadlock, listed with the cycle |
| Threads growing in count between dumps | Thread leak (executors created per request) |
| `ForkJoinPool.commonPool` workers blocked on I/O | Misuse of the common pool |

### Finding the thread that burns CPU

```bash
top -H -p <pid>                    # per-thread CPU; note the busiest thread id (decimal)
printf '%x\n' 24362                # convert to hex, e.g. 5f2a
jcmd <pid> Thread.print | grep -A 30 'nid=0x5f2a'
```

The `nid` in a thread dump is the OS thread id in hex. If the hot thread is a GC thread ("GC Thread#", "G1 Conc#"), the problem is memory, not code. Modern alternatives: JFR CPU samples or async-profiler flame graphs show this directly with call stacks aggregated over time.

## Profiling

### Sampling vs instrumentation

- **Sampling** profilers record stacks periodically (low overhead, production-friendly).
- **Instrumenting** profilers record every call (high overhead, distorts timings).

### Safepoint bias

Many traditional profilers (and JVMTI `GetAllStackTraces`-based ones) can sample only at safepoints, so they over-represent code near safepoint polls and miss tight loops. JFR and async-profiler sample without waiting for safepoints, which gives more accurate CPU profiles.

### Flame graphs

Each box is a stack frame. Width is the proportion of samples containing that frame, and the y-axis is stack depth. Look for **wide plateaus at the top**: that's where time is actually spent. Use:

- **CPU mode** for "why is CPU high".
- **Wall-clock mode** for "why is this request slow" (includes waiting threads).
- **Allocation mode** for "why is GC busy".
- **Lock mode** for contention.

```bash
# async-profiler 3.x CLI (asprof); 60 s CPU profile to an HTML flame graph
asprof -d 60 -e cpu -f /tmp/cpu.html <pid>
asprof -d 60 -e alloc -f /tmp/alloc.html <pid>
asprof -d 60 -e wall -t -f /tmp/wall.html <pid>   # -t splits by thread
```

### JFR in practice

```bash
# Start at JVM launch with a continuous, bounded recording you can dump on demand
-XX:StartFlightRecording=name=continuous,maxage=1h,maxsize=250m,settings=default,dumponexit=true,filename=/var/log/app/

# Dump the last hour when an incident happens
jcmd <pid> JFR.dump name=continuous filename=/tmp/incident.jfr
```

The default settings are designed for continuous production use with low overhead (Oracle documents about 1%). The `profile` settings collect more detail at higher cost. Open recordings in JMC: hot methods, allocation pressure, lock contention, GC pauses, socket and file I/O, exceptions thrown, and thread park events.

## Container-specific issues

| Issue | What happens | Fix |
|---|---|---|
| CPU limit with CFS throttling | The JVM runs in bursts and is throttled within each 100 ms period. Latency spikes without high average CPU | Watch `container_cpu_cfs_throttled_periods_total`. Raise limits or use requests without strict limits |
| JVM sees few CPUs | `availableProcessors()` reflects the CPU limit, so GC threads, common pool and default pools are small. 1 CPU may select Serial GC | Set at least 2 CPUs, or `-XX:ActiveProcessorCount` |
| Memory limit | Heap default is 25% of the limit. Total RSS includes non-heap | `-XX:MaxRAMPercentage=60..75`, NMT to size non-heap |
| OOMKilled (exit 137) | Kernel killed the process. No Java OOM, no heap dump | Reduce heap share, cap direct memory, check thread count and native libraries |

## Common performance problems and their signatures

| Problem | Signature | Tool | Typical fix |
|---|---|---|---|
| Slow SQL or N+1 queries | Threads waiting on JDBC reads, DB CPU high | Thread dumps, APM traces, SQL logs | Indexes, fetch joins, batching (see [JPA and Hibernate](../03-spring-boot/jpa-hibernate.md)) |
| Connection pool exhaustion | Threads in `getConnection`, pool wait time metrics | Hikari metrics | Shorter transactions, no remote calls inside transactions, right-size pool |
| Lock contention | BLOCKED threads, low CPU, low throughput | Thread dumps, JFR lock events, async-profiler lock mode | Smaller critical sections, lock-free structures |
| Excessive allocation | Frequent young GCs, high allocation rate | JFR allocation profile, async-profiler alloc | Avoid boxing, streaming instead of materialising, reuse buffers carefully |
| Memory leak | Old gen grows after each GC | GC logs, histograms, heap dump + MAT | Fix retention |
| JSON serialization hot spots | Jackson frames wide in CPU flame graph | async-profiler | Reuse `ObjectMapper` (it's thread-safe once configured), avoid huge payloads |
| Regex or string building in hot paths | `Pattern.compile` or `String.format` frames wide | Flame graph | Precompile patterns, use `StringBuilder` sensibly |
| Logging overhead | Logging frames wide, contention in appenders | Flame graph | Parameterised logging, async appenders, lower levels |
| Exceptions as control flow | `fillInStackTrace` wide | Flame graph, JFR exception events | Remove exceptions from hot paths |
| Warm-up after deploy | High latency for first minutes | JIT logs, JFR | Warm-up, readiness gating (see [JVM Architecture](jvm-architecture.md)) |

## Microbenchmarks with JMH

Naive benchmarks are unreliable: JIT warm-up, dead-code elimination (unused results get optimised away), constant folding, and on-stack replacement all distort results. Use **JMH**:

```java
@BenchmarkMode(Mode.AverageTime)
@OutputTimeUnit(TimeUnit.NANOSECONDS)
@Warmup(iterations = 5) @Measurement(iterations = 5) @Fork(2)
@State(Scope.Benchmark)
public class MoneyFormatBench {
    long amount = 1_234_567L;

    @Benchmark
    public String stringFormat() { return String.format("%d.%02d", amount / 100, amount % 100); }

    @Benchmark
    public void builder(Blackhole bh) {               // Blackhole prevents dead-code elimination
        bh.consume(new StringBuilder().append(amount / 100).append('.')
                .append(amount % 100 < 10 ? "0" : "").append(amount % 100).toString());
    }
}
```

Only optimise code that profiles show to be hot. A 10x faster method that accounts for 0.1% of request time changes nothing.

## Real-world backend examples

- **CPU 100% after a release:** `top -H` plus thread dump pointed at a regex with catastrophic backtracking on a new validation rule for merchant names. Fixed with a linear regex and input length limits.
- **p99 doubled with flat CPU:** thread dumps showed request threads waiting in `HikariPool.getConnection`. A new code path called an external API inside a `@Transactional` method, holding connections for seconds.
- **Gradual heap growth:** heap dump showed a `ConcurrentHashMap` in an idempotency "cache" keyed by request id with no eviction.
- **Throttled pods:** latency spikes every second under moderate load. Container CPU throttling metrics confirmed the limit. Raising the limit (or removing it) fixed it with no code change.

## Failure scenarios during diagnosis

- **Heap dumps pause the JVM** for seconds to minutes and need disk space equal to the used heap. Drain traffic first, or use histograms.
- **Thread dumps during an outage** can be slow if the JVM is struggling to reach a safepoint, which is itself a signal.
- **Diagnostic endpoints** (`/actuator/heapdump`, `/actuator/threaddump`) leak sensitive data if exposed. Restrict them.
- **Missing JDK tools in slim images:** plan for diagnosis in advance (`jcmd` availability, `jattach`, or debug containers).

## Common mistakes and misconceptions

- Tuning GC flags before looking at allocation and leaks.
- Trusting averages instead of percentiles.
- Profiling in a non-representative environment (tiny data, no warm-up).
- Using a single thread dump as proof.
- Optimising code that is not hot.
- Forgetting the container when the JVM looks fine.

## Interview questions

<details>
<summary>1. A Java service is using 100% CPU. How do you find out why?</summary>

Identify the busy threads with `top -H -p <pid>`, convert the thread id to hex, and find the matching `nid` in a thread dump to see its stack. Take several dumps to confirm it's persistent. If busy threads are GC threads, investigate memory (GC logs, allocation, leaks). Otherwise, capture a CPU profile with async-profiler or JFR and read the flame graph to find the hot code path. Check what changed recently, then fix and verify with the same measurements.
</details>

<details>
<summary>2. How do you diagnose high latency when CPU is low?</summary>

Low CPU and high latency means threads are waiting. Thread dumps reveal where: DB connection acquisition, socket reads to slow dependencies, locks, or queues. Distributed traces break down time per dependency. A wall-clock profile shows waiting time too. Check pool metrics (Tomcat threads, Hikari), dependency latency, GC pauses, and container CPU throttling.
</details>

<details>
<summary>3. What is JFR and why is it suitable for production?</summary>

Java Flight Recorder is built into the JVM and records events (CPU samples, allocations, GC, locks, I/O, exceptions) into a ring buffer with low overhead, about 1% with default settings. You can run it continuously and dump recent history when an incident occurs, then analyse in JDK Mission Control.
</details>

<details>
<summary>4. What is safepoint bias?</summary>

Profilers that can only collect stacks when threads reach a safepoint over-represent code near safepoint polls and miss code in between, like tight counted loops, giving misleading profiles. JFR and async-profiler sample asynchronously and avoid this bias.
</details>

<details>
<summary>5. How do you read a flame graph?</summary>

Each rectangle is a stack frame. Its width is the fraction of samples in which it appears, and frames are stacked by call depth. Colours are usually not meaningful. The widest frames at the top of stacks (the leaves) are where CPU or waiting time is actually spent. Look for broad plateaus, then follow them down to find which of your code paths causes them.
</details>

<details>
<summary>6. Why is JMH needed for microbenchmarks?</summary>

Because the JIT changes code as it warms up, eliminates computations whose results aren't used, folds constants, and compiles loops mid-execution. JMH handles warm-up iterations, forks fresh JVMs, prevents dead-code elimination with `Blackhole`, and reports statistically meaningful results.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After a release, the payment API's p99 rose from 120 ms to 900 ms. CPU is flat. What is your investigation plan?</summary>

Compare traces before and after for the slow endpoints to see which span grew. Take three thread dumps a few seconds apart and look for clustering: threads in `getConnection` suggests pool exhaustion, socket reads suggests a slow dependency, BLOCKED suggests a new lock. Check Hikari and Tomcat metrics and GC pause metrics. Diff the release for new remote calls inside transactions, new synchronized code, or missing timeouts. Roll back if impact is severe, then fix and verify.
</details>

<details>
<summary>Scenario B: A pod is OOMKilled every few hours, but heap usage on dashboards never exceeds 60%.</summary>

Non-heap memory is growing: direct buffers (Netty, NIO), metaspace, thread stacks from a thread leak, or native libraries. Enable Native Memory Tracking and compare summaries over time with `jcmd VM.native_memory summary.diff`. Check thread counts and direct buffer pool metrics. Cap with `MaxDirectMemorySize` and `MaxMetaspaceSize`, fix leaks, and lower `MaxRAMPercentage` to leave headroom.
</details>

## What an SDE-2 should know

- A systematic method: symptom, USE, hypothesis, evidence, change, measure.
- `jcmd` for thread dumps, histograms, heap dumps and JFR. Reading thread dumps.
- CPU-hot-thread workflow with `top -H` and `nid`.
- JFR and async-profiler flame graphs, and safepoint bias.
- Container-specific causes: throttling, CPU count, memory limits.
- Using JMH correctly and optimising only hot code.

## Quick revision summary

- Most latency problems are waiting, not computing. Thread dumps reveal what threads wait on.
- `jcmd`: `Thread.print`, `GC.class_histogram`, `GC.heap_dump`, `JFR.start/dump`, `VM.native_memory`.
- Hot thread: `top -H`, hex id, `nid` in the dump.
- JFR continuously, async-profiler for flame graphs (cpu, alloc, wall, lock).
- Containers: watch CPU throttling and non-heap memory.
- JMH for microbenchmarks. Profile before optimising.

## Sources

- JDK troubleshooting guide (JDK 21): https://docs.oracle.com/en/java/javase/21/troubleshoot/
- `jcmd` reference: https://docs.oracle.com/en/java/javase/21/docs/specs/man/jcmd.html
- JDK Flight Recorder (API and runtime guide): https://docs.oracle.com/en/java/javase/21/jfapi/
- JDK Mission Control: https://www.oracle.com/java/technologies/jdk-mission-control.html
- async-profiler: https://github.com/async-profiler/async-profiler
- Native Memory Tracking: https://docs.oracle.com/en/java/javase/21/troubleshoot/diagnostic-tools.html#GUID-1F53A50E-86FF-491D-A023-8EC4F1D1AC77
- Brendan Gregg, the USE Method: https://www.brendangregg.com/usemethod.html
- Brendan Gregg, Flame Graphs: https://www.brendangregg.com/flamegraphs.html
- OpenJDK JMH: https://github.com/openjdk/jmh
- Spring Boot Actuator endpoints: https://docs.spring.io/spring-boot/reference/actuator/endpoints.html
