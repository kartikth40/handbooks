# Profiling and Bottleneck Analysis

**Priority: Should know.** "The service is slow, find out why" tests method more than tools. This chapter is the system-wide methodology: RED and USE, breaking latency down with traces, a catalogue of common backend bottlenecks with their signatures, and principles for optimising. JVM tooling (thread dumps, JFR, async-profiler, heap dumps) is in [JVM Performance and Diagnostic Tooling](../02-java-jvm/jvm-performance.md), and database-specific analysis in [Query Execution and Optimization](../04-databases/query-optimization.md).

## The method

```mermaid
flowchart TD
    A[Symptom: latency, throughput, errors, cost] --> B[Quantify: which endpoint, which percentile,<br/>since when, at what load?]
    B --> C[Recent changes? deploys, traffic, data growth, config, dependencies]
    C --> D[RED per service: rate, errors, duration]
    D --> E[Traces: where is the time spent per request?]
    E --> F[USE per resource on the suspect: utilisation, saturation, errors]
    F --> G[Profile the suspect: CPU, wall-clock, allocation, locks, queries]
    G --> H[Hypothesis → single change → measure with the same method]
    H -->|not fixed| E
```

Principles:

1. **Measure before changing.** Intuition about bottlenecks is wrong surprisingly often.
2. **Start broad, then narrow**: system → service → request phase → code or query.
3. **Change one thing at a time** and verify with the same measurement.
4. **Look for waiting before computing**: most backend latency is waiting on I/O, locks or pools, not CPU.

## RED and USE

| Method | Applies to | Metrics |
|---|---|---|
| **RED** (Tom Wilkie) | Request-driven **services** | **R**ate (requests/s), **E**rrors (failed requests/s), **D**uration (latency distribution) |
| **USE** (Brendan Gregg) | **Resources** (CPU, memory, disk, network, pools, locks, queues) | **U**tilisation (% busy), **S**aturation (queued work), **E**rrors |

RED tells you **which service** is unhealthy. USE tells you **which resource** in it is the bottleneck.

USE checklist for a JVM service:

| Resource | Utilisation | Saturation | Errors |
|---|---|---|---|
| CPU | CPU % per container | Run queue, **CFS throttling** | — |
| Memory | Heap after GC, RSS | GC frequency and pause time, swapping | OOM, OOMKilled |
| Request threads | Busy threads / max | Accept queue, Tomcat queue | Rejections, timeouts |
| DB connection pool | Active / max | **Pending threads, acquire time** | Acquisition timeouts |
| HTTP client pools | Leased connections | Pending requests | Timeouts, resets |
| Executors | Active threads | Queue depth | Rejections |
| Locks | Hold time | Threads BLOCKED or waiting | Deadlocks |
| Network | Bandwidth | Retransmits, socket backlog | Connection errors |
| Disk | IOPS, throughput | I/O wait, queue depth | I/O errors |
| Kafka consumer | Records/s | **Lag**, lag in time | Rebalances, DLT writes |

## Breaking latency down with distributed tracing

A trace shows every span of a request across services: HTTP handlers, outbound calls, database queries, Kafka sends.

```
POST /v1/payments                                   total 820 ms
├─ auth filter                                        4 ms
├─ idempotency check (DB)                             6 ms
├─ fraud-service POST /score                        610 ms   ← most of the time
│   └─ fraud-service: risk model inference          590 ms
├─ psp POST /charges                                170 ms
└─ DB transaction (update + outbox)                  22 ms
```

What traces reveal quickly:

- **The slowest span** and whether it's your code or a dependency.
- **Sequential calls that could be parallel.**
- **N+1 patterns:** dozens of near-identical DB spans in one request.
- **Gaps** between spans: time in your code, queueing in pools, GC pauses or thread scheduling (not instrumented).
- **Retries** hidden inside a single logical call.

Compare traces from slow requests with typical ones (exemplars link metrics to traces). See [OpenTelemetry](../11-observability-cicd/opentelemetry.md).

## Common bottlenecks and their signatures

| Bottleneck | Signature | Confirm with | Typical fixes |
|---|---|---|---|
| **Slow queries / missing indexes** | DB spans dominate, DB CPU or I/O high | `pg_stat_statements`, `EXPLAIN ANALYZE` | Indexes, query rewrites, keyset pagination |
| **N+1 queries** | Many repeated DB spans per request, latency scales with result size | Traces, Hibernate statistics | Fetch joins, batch fetching, projections |
| **Connection pool exhaustion** | Pending threads in Hikari, acquire time rising, DB not busy | Pool metrics, thread dumps in `getConnection` | Shorter transactions, no remote calls in transactions, right-sized pool |
| **Slow downstream dependency** | Outbound spans dominate, threads waiting in socket reads | Traces, client metrics | Timeouts, caching, async, parallelism, circuit breakers |
| **Thread pool saturation** | Latency up, CPU moderate, request queue growing | Tomcat or executor metrics, thread dumps | Remove blocking, size pools with Little's Law, virtual threads |
| **Lock contention** | Many BLOCKED threads, low CPU, throughput plateau | Thread dumps, JFR lock profile | Smaller critical sections, lock-free structures, sharding |
| **DB row/lock contention (hot rows)** | Lock waits in DB, throughput capped | `pg_locks`, `pg_stat_activity` wait events | Append-only designs, sharded counters |
| **GC pressure** | Frequent or long GC pauses, CPU in GC threads | GC logs, JFR | Reduce allocation, right-size heap, collector choice |
| **CPU-bound code** | CPU near limit, flame graph shows hot methods | async-profiler CPU flame graph | Algorithmic fixes, caching, avoid repeated serialization |
| **CPU throttling (containers)** | Latency spikes, CPU usage below limit on average | `container_cpu_cfs_throttled_periods_total` | Higher CPU limits or none, fewer threads |
| **Serialization overhead** | Jackson frames wide in CPU profile, large payloads | Flame graphs, payload sizes | Smaller DTOs, streaming, compression trade-offs |
| **Logging overhead** | Logging frames hot, I/O waits on appenders | Profiles | Async appenders, lower levels, structured logging without string building |
| **Network / TLS handshakes** | Connect and TLS spans on many calls | Traces, client metrics | Connection reuse, pooling, keep-alive |
| **Cache misses / stampedes** | DB load spikes on expiry, low hit ratio | Cache metrics | TTL jitter, coalescing, better keys (see [Eviction and Invalidation](../05-redis-caching/eviction-invalidation.md)) |
| **Kafka consumer bottleneck** | Lag grows, per-record processing slow | Consumer metrics, traces | Batch processing, more partitions and consumers, async I/O |
| **Hot partition / key** | One partition, shard or consumer much busier | Per-partition metrics | Re-keying, splitting hot keys |

## Profiling in practice

| Profile type | Answers | Tool |
|---|---|---|
| CPU | Where is CPU spent? | async-profiler `-e cpu`, JFR |
| **Wall-clock** | Where do threads spend time, including waiting? | async-profiler `-e wall` |
| Allocation | What allocates the most (GC pressure)? | async-profiler `-e alloc`, JFR |
| Lock | Which monitors are contended? | async-profiler `-e lock`, JFR |
| Database | Which queries cost the most in total? | `pg_stat_statements`, MySQL Performance Schema |
| Off-CPU / system | Kernel waits, I/O | Linux `perf`, eBPF tools |

Profile **under realistic load** (load test or production with low-overhead profilers like JFR and async-profiler), because many bottlenecks appear only under contention. For production, **continuous profiling** (Grafana Pyroscope, Datadog, Parca) keeps historical profiles to compare before and after a regression.

## Optimisation principles

1. **Fix the bottleneck, not what's convenient.** Optimising non-bottleneck code doesn't improve throughput.
2. **Remove work before speeding it up:** avoid calls (caching, batching, eliminating N+1), then parallelise independent waits, then make individual operations faster.
3. **Reduce round trips:** batch DB writes, `MGET` in Redis, bulk APIs, fewer sequential service calls.
4. **Move work off the critical path:** asynchronous processing for non-essential steps (see [Sync vs Async](../01-fundamentals/sync-vs-async.md)).
5. **Cache deliberately**, with invalidation and hit-ratio monitoring (see [Caching Strategies](../05-redis-caching/caching-strategies.md)).
6. **Bound everything:** timeouts, pool sizes, queue sizes, payload sizes, page sizes.
7. **Watch the tail:** improvements to p50 can leave p99 unchanged. Target what the SLO measures.
8. **Verify with the same measurement**, under the same load, and keep a regression test (benchmark threshold or query-count assertion).

## Real-world walkthrough

**Symptom:** payment creation p99 rose from 300 ms to 1.4 s after a release. CPU is flat.

1. **RED:** only `POST /v1/payments` is affected. Error rate unchanged.
2. **Recent change:** the release added a "merchant limits" check.
3. **Traces:** slow requests show 30–40 DB spans for `SELECT ... FROM limits WHERE merchant_id = ? AND rule_id = ?`, an N+1 over the merchant's rules.
4. **USE:** Hikari pending threads rising at peak (connections held longer), DB CPU up 20%.
5. **Fix:** load all rules in one query and cache per merchant (5-minute TTL, evicted on rule changes).
6. **Verify:** p99 back to 290 ms, and a test asserts at most 3 queries for payment creation.

## Common mistakes and misconceptions

- **Guessing without measuring.**
- **Profiling idle or development environments** where bottlenecks don't appear.
- **Looking only at CPU** when the problem is waiting.
- **Fixing p50** when users suffer from p99.
- **Adding instances** when a shared resource is the bottleneck.
- **Several changes at once**, so nobody knows which helped.

## Interview questions

<details>
<summary>1. How do you approach a performance problem in a microservice system?</summary>

Quantify the symptom (endpoint, percentile, load, start time) and check recent changes. Use RED metrics to find the affected service, traces to see where time goes in slow requests, then USE on the suspect's resources (CPU and throttling, GC, thread and connection pools, locks, downstream clients). Then profile (CPU, wall-clock, allocation, locks, queries) to find the precise cause, form a hypothesis, make one change, and verify with the same measurements and a regression check.
</details>

<details>
<summary>2. RED vs USE?</summary>

RED (rate, errors, duration) describes the health of request-driven services from the user's perspective and tells you which service is in trouble. USE (utilisation, saturation, errors) is applied to every resource (CPU, memory, pools, locks, disks, network) and tells you which resource is the bottleneck. RED finds the where, USE finds the why.
</details>

<details>
<summary>3. How do traces help find bottlenecks?</summary>

They show the timeline of each request across services and dependencies: which span is slowest, whether calls are sequential that could run in parallel, repeated queries (N+1), retries, and unexplained gaps that point to queueing, GC or uninstrumented code. Comparing slow traces with typical ones isolates what differs.
</details>

<details>
<summary>4. Latency increased but CPU is flat. What do you suspect?</summary>

Waiting: connection pool or thread pool saturation, a slow downstream dependency, database lock waits or slow queries, lock contention inside the JVM, container CPU throttling (average CPU looks fine), or GC pauses. Thread dumps, pool metrics, traces and DB wait events distinguish them.
</details>

<details>
<summary>5. What optimisation would you try first for a slow endpoint?</summary>

Find what dominates its latency first. Usually the biggest wins come from removing work: eliminating N+1 queries or redundant calls, caching stable data, batching round trips, parallelising independent calls, and moving non-essential work off the request path, before micro-optimising code.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Kafka consumer lag grows every evening, although CPU on consumers is low.</summary>

Consumers are waiting rather than computing: per-record DB writes or remote calls, lock waits, or a hot partition. Check per-partition lag (one partition or all?), consumer traces for time per record, DB metrics, and the evening traffic pattern. Batch writes per poll, parallelise by key within partitions, add partitions and consumers if the work is well distributed, or fix the slow dependency.
</details>

<details>
<summary>Scenario B: After moving to Kubernetes, p99 latency doubled with the same code and traffic.</summary>

Likely container-specific: CPU throttling under CFS quotas (bursty JVM threads exceed the quota within each period), fewer available processors changing GC and pool defaults, memory limits causing a smaller default heap and more GC, extra network hops (sidecars, kube-proxy), or DNS lookup overhead (`ndots`). Check throttling metrics, JVM flags and processor counts, GC logs, and traces for network spans.
</details>

## What an SDE-2 should know

- A repeatable methodology from symptom to verified fix.
- RED for services, USE for resources, with a JVM-service checklist.
- Reading traces for latency breakdowns.
- The catalogue of common bottlenecks and how each one shows up.
- Profile types and when to use each, under realistic load.
- Optimisation principles: bottleneck first, remove work, bound everything, verify.

## Quick revision summary

- Measure → narrow down → hypothesise → one change → verify.
- RED (rate, errors, duration) per service. USE (utilisation, saturation, errors) per resource.
- Traces: slowest span, sequential calls, N+1, retries, gaps.
- Flat CPU + high latency = waiting (pools, locks, downstream, throttling, GC).
- Profiles: CPU, wall-clock, allocation, lock, DB statements. Continuous profiling in production.
- Fix the bottleneck. Remove work before optimising it. Watch p99.

## Sources

- Brendan Gregg, The USE Method: https://www.brendangregg.com/usemethod.html
- Tom Wilkie, "The RED Method: How to Instrument Your Services": https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/
- Google SRE Book, "Monitoring Distributed Systems" (four golden signals): https://sre.google/sre-book/monitoring-distributed-systems/
- Brendan Gregg, Flame Graphs: https://www.brendangregg.com/flamegraphs.html
- async-profiler: https://github.com/async-profiler/async-profiler
- OpenTelemetry documentation, Traces: https://opentelemetry.io/docs/concepts/signals/traces/
- Grafana Pyroscope (continuous profiling): https://grafana.com/docs/pyroscope/latest/
- PostgreSQL documentation, `pg_stat_statements`: https://www.postgresql.org/docs/current/pgstatstatements.html
- Brendan Gregg, *Systems Performance*, 2nd edition (book).
