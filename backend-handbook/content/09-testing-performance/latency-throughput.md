# Latency, Throughput and Scalability

**Priority: Must know.** Performance conversations need precise vocabulary: what latency and throughput really mean, why averages lie and percentiles don't add up, how utilisation drives queueing delay, how Little's Law sizes pools, and why scaling out eventually stops helping. These ideas are used in [Executors and Thread Pools](../02-java-jvm/executors-thread-pools.md), [Connection Pooling](../04-databases/connection-pooling.md), and [Load Testing](load-testing.md).

## Definitions

| Term | Meaning | Unit |
|---|---|---|
| **Latency** | Time for one operation, from the client's perspective: wait + service time | ms |
| **Service time** | Time actually spent processing (excluding queueing) | ms |
| **Response time** | Often used interchangeably with latency as experienced by the user (includes network and queueing) | ms |
| **Throughput** | Completed operations per unit time | requests/s, msgs/s, MB/s |
| **Concurrency** | Operations in progress at once | count |
| **Utilisation** | Fraction of time a resource is busy | % |
| **Saturation** | Work waiting because the resource is fully busy (queue length) | count, time |
| **Bandwidth** | Maximum data transfer rate | Gbit/s |

Latency and throughput are different: a system can have high throughput with high latency (batch processing) or low latency with low throughput. Under load they're linked through queueing.

## Percentiles, not averages

Latency distributions are **skewed**: most requests are fast, a few are very slow (GC pauses, cache misses, retries, slow dependencies, lock waits).

```
Example: 1,000 requests
  990 take 20 ms, 10 take 2,000 ms
  mean   = (990×20 + 10×2000) / 1000 = 39.8 ms   ← looks fine
  median (p50) = 20 ms
  p99    = 2,000 ms                               ← 1 in 100 users waits 2 s
```

- **p50** (median): typical experience.
- **p95 / p99 / p99.9:** tail latency, which users notice and which SLOs usually target.
- **Max:** useful for spotting outliers, noisy.

Rules for handling percentiles correctly:

- **You can't average percentiles** across instances or time windows (the average of five instances' p99 values isn't the fleet's p99). Aggregate **histograms** (Prometheus histogram buckets, HdrHistogram) and compute percentiles from the merged distribution.
- Report percentiles **with the time window and load** at which they were measured.
- Client-side and server-side latencies differ (network, queueing in load balancers and connection pools). Measure both.

## Tail latency amplification

When a request **fans out** to many services or shards and waits for all of them, the slow tail of each one dominates.

```
Probability a request avoids a 1%-tail event on all N parallel calls = 0.99^N
  N = 1   → 99%   of requests unaffected
  N = 10  → 90%
  N = 100 → 37%   → 63% of user requests see at least one p99-slow call
```

This is the point of Dean and Barroso's "The Tail at Scale" (2013). Mitigations: reduce fan-out, set per-call timeouts with degraded results, **hedged requests** (send a second request to another replica if the first exceeds the p95), cache, and tackle sources of variability (GC, background jobs, noisy neighbours).

Similarly, **sequential calls add up**: a request that calls 5 services in sequence has latency equal to the sum of the five, and its tail is worse than any single one.

## Little's Law

For a stable system (arrival rate equals completion rate over the long run):

```
L = λ × W

L = average number of requests in the system (concurrency)
λ = average arrival rate (throughput)
W = average time a request spends in the system (latency)
```

Uses:

| Question | Calculation |
|---|---|
| How many threads or connections do I need? | 400 requests/s × 0.25 s per request = **100** concurrent requests |
| What throughput can a 20-connection DB pool sustain if each transaction holds a connection 10 ms? | λ = L / W = 20 / 0.01 = **2,000** transactions/s |
| Latency doubled. What happens to concurrency at the same throughput? | Concurrency doubles, so pools that were sufficient now saturate |

Little's Law explains why **slow dependencies exhaust pools**: if a downstream slows from 50 ms to 2 s, concurrency at the same throughput rises 40x.

## Utilisation and queueing

As utilisation of a resource approaches 100%, **queueing delay grows non-linearly**. For a simple single-server queue (M/M/1), average time in the system is:

```
W = S / (1 − ρ)       S = service time, ρ = utilisation

ρ = 50% → W = 2 × S
ρ = 80% → W = 5 × S
ρ = 90% → W = 10 × S
ρ = 99% → W = 100 × S
```

```mermaid
xychart-beta
    title "Response time vs utilisation (W/S = 1/(1-ρ))"
    x-axis "Utilisation %" [10, 30, 50, 70, 80, 90, 95]
    y-axis "Response time / service time" 0 --> 22
    line [1.1, 1.4, 2, 3.3, 5, 10, 20]
```

Real systems aren't M/M/1, but the shape holds: **latency stays flat until a knee, then explodes**. Practical consequences:

- Don't run critical resources (CPU, DB, threads) near 100%. Target 50–70% at peak to leave headroom for bursts and failover.
- Small increases in load near saturation cause large latency increases, which is why outages often look like a sudden cliff.
- Variability in arrivals and service times makes the knee arrive earlier.

## Throughput limits: the bottleneck

A system's throughput is limited by its **most constrained resource** (the bottleneck): CPU, a lock, a single partition, a connection pool, a downstream rate limit, disk I/O, network. Optimising anything else doesn't increase throughput. Finding it is the job of [profiling and bottleneck analysis](profiling-bottlenecks.md).

## Scalability

**Scalability** is the ability to handle more load by adding resources, ideally with throughput rising proportionally and latency staying flat.

| Approach | How | Limits |
|---|---|---|
| **Vertical (scale up)** | Bigger machine: more CPU, memory, faster disks | Hardware ceiling, cost, single point of failure. Often the simplest first step |
| **Horizontal (scale out)** | More instances behind a load balancer | Requires stateless services or partitioned state. Shared resources (DB) become the bottleneck |

### Amdahl's Law

If a fraction `s` of the work is serial (can't be parallelised), the maximum speed-up with `N` processors is:

```
Speedup(N) = 1 / (s + (1 − s)/N)       → upper bound 1/s as N → ∞
```

With 5% serial work, you can never exceed 20x, however many instances you add. Serial parts in backend systems include a single DB primary, a global lock, a hot partition or key, and a single-threaded consumer.

### Universal Scalability Law (Gunther)

Adds **coherency cost** (crosstalk between nodes: coordination, cache invalidation, lock contention, consensus):

```
C(N) = N / (1 + α(N − 1) + βN(N − 1))
α = contention (serialisation), β = coherency (coordination)
```

With β > 0, throughput **peaks and then declines** as you add nodes: past a point, more instances make things worse (more lock contention, more cache coherence traffic, more coordination messages). This is why adding database connections or threads beyond a sweet spot reduces throughput (see [Connection Pooling](../04-databases/connection-pooling.md)).

## Performance targets: SLIs and SLOs

- **SLI** (service level indicator): a measured quantity, such as the proportion of requests faster than 300 ms, or the success rate.
- **SLO** (objective): a target for an SLI over a window, such as 99.9% of `POST /payments` requests succeed and 99% complete under 500 ms over 30 days.
- **Error budget:** 1 − SLO, the allowed unreliability that guides release velocity.

Define latency SLOs per endpoint class (payments vs reports), measured at the edge as users experience them. Details in [Prometheus, Grafana, Alerting and SLOs](../11-observability-cicd/prometheus-grafana-slo.md).

## Capacity planning

1. **Measure** current throughput, latency percentiles and resource utilisation per instance at peak.
2. **Find the per-instance limit** with a load test: the throughput where latency SLOs start being violated (the knee), not where it crashes.
3. **Forecast** peak demand (seasonality, sales events, growth) with a safety margin.
4. **Compute instances** = peak demand / safe per-instance throughput, plus headroom for losing an availability zone (N+1).
5. **Check shared resources:** databases, Kafka partitions, downstream rate limits and connection budgets often cap scale before compute does.
6. Re-test after significant changes.

## Real-world backend examples

- **Payment API SLO:** p99 below 400 ms for authorisation, measured at the gateway. Dashboards show p50, p95, p99 from merged histograms per endpoint.
- **Pool sizing:** 600 TPS × 0.05 s DB hold time = 30 concurrent connections across the fleet, so pool size 6 per instance on 5 instances, with headroom to 10.
- **Fan-out page** calling 8 services in parallel: the p99 was dominated by the slowest service's tail. Per-call timeouts of 150 ms with degraded results cut the page's p99 in half.
- **Scaling plateau:** adding instances beyond 12 didn't increase throughput because the bottleneck was a hot row (merchant balance) in the database, a serial section in Amdahl's terms.

## Common mistakes and misconceptions

- **Using averages for latency.**
- **Averaging percentiles across instances.**
- **Running resources near 100% utilisation** "for efficiency".
- **Assuming horizontal scaling is linear forever.**
- **Measuring only server-side latency** and missing queueing in clients and load balancers.
- **Confusing throughput limits with latency problems.**

## Interview questions

<details>
<summary>1. Why are percentiles better than averages for latency?</summary>

Latency distributions are long-tailed, so the mean hides the slow requests that users notice and that indicate problems such as GC pauses, lock waits or slow dependencies. Percentiles (p50, p95, p99, p99.9) describe the distribution directly, and SLOs are usually set on tails. They must be computed from merged histograms, not averaged across instances.
</details>

<details>
<summary>2. Explain Little's Law and give a backend use.</summary>

In a stable system, the average number of items in the system equals the arrival rate times the average time each spends in it: L = λW. For example, to handle 500 requests per second with 200 ms latency, you need about 100 concurrent workers. If latency rises to 1 s at the same rate, concurrency rises to 500, which is why slow dependencies exhaust thread and connection pools.
</details>

<details>
<summary>3. Why does latency increase sharply as utilisation approaches 100%?</summary>

Queueing: when a resource is busy most of the time, new requests increasingly wait for it. In simple queueing models, time in system scales with 1/(1 − utilisation), so going from 80% to 90% doubles the response time, and 99% makes it a hundred times the service time. Variability in arrivals and service makes it worse. Hence headroom targets of 50–70% at peak.
</details>

<details>
<summary>4. What is tail latency amplification?</summary>

When a request depends on many parallel sub-requests, the chance that at least one of them hits its own tail grows with the fan-out (1 − 0.99^N for p99 events), so the overall tail is much worse than any component's. Mitigations include fewer dependencies, timeouts with partial results, hedged requests, caching and reducing variability.
</details>

<details>
<summary>5. Why doesn't adding instances always increase throughput?</summary>

Throughput is limited by the bottleneck, often a shared resource such as a database primary, a lock, a hot key or partition, or a downstream rate limit. Amdahl's Law caps speed-up by the serial fraction, and the Universal Scalability Law shows that coordination costs can make throughput decrease beyond a point as more nodes are added.
</details>

<details>
<summary>6. How would you plan capacity for a sale event with 5x normal traffic?</summary>

Measure the current per-instance throughput at which latency SLOs still hold (from load tests), forecast peak demand with a margin, compute required instances plus N+1 headroom, and verify shared resources (database capacity and connections, Kafka partitions and consumers, PSP rate limits, caches). Load-test at the projected level, pre-scale before the event, and prepare load-shedding and degradation switches.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Average CPU is only 70% but p99 latency explodes during peak.</summary>

Queueing delay grows non-linearly as utilization approaches 100%, and 70% average often means short bursts at 100% on some pods or resources. The bottleneck may not be CPU: a connection pool, a lock, or a downstream at high utilization queues requests. Look at saturation metrics (pool wait, thread pool queue depth, run-queue length), per-pod distribution and CPU throttling. Keep the bottleneck resource well below saturation at peak, or add load shedding.
</details>

<details>
<summary>Scenario B: A checkout request fans out to 10 services in parallel, each with p99 of 100 ms and p50 of 20 ms. What is checkout's p99?</summary>

The request is as slow as the slowest of 10 calls. The chance that all 10 are below their p99 is 0.99¹⁰ ≈ 90%, so about 10% of checkouts see at least one call at or above 100 ms: checkout's p90 is roughly the backends' p99, and its p99 is near the backends' p99.9. Reduce fan-out, set tight per-call timeouts with fallbacks, and consider hedged requests for idempotent reads.
</details>

## What an SDE-2 should know

- Latency vs throughput vs concurrency vs utilisation vs saturation.
- Percentiles, histograms, and why percentiles can't be averaged.
- Tail amplification and sequential latency addition.
- Little's Law for pool sizing and diagnosing pool exhaustion.
- The utilisation-latency curve and headroom.
- Bottlenecks, vertical vs horizontal scaling, Amdahl and USL.
- SLIs, SLOs and capacity planning steps.

## Quick revision summary

- Latency = time per request. Throughput = requests per second. They're linked through queueing.
- Use p50/p95/p99 from merged histograms. Never average percentiles.
- Fan-out: 1 − 0.99^N of requests hit a p99 event. Sequential calls add up.
- Little's Law: concurrency = throughput × latency.
- W ≈ S/(1 − ρ): latency explodes near 100% utilisation. Keep 50–70% at peak.
- Bottleneck limits throughput. Amdahl caps speed-up by the serial fraction. USL shows a peak then decline.
- Capacity: per-instance safe throughput from load tests, forecast, N+1, shared resource limits.

## Sources

- Dean and Barroso, "The Tail at Scale" (Communications of the ACM, 2013): https://research.google/pubs/the-tail-at-scale/
- John Little, "A Proof for the Queuing Formula L = λW" (1961), summarised in: https://en.wikipedia.org/wiki/Little%27s_law
- Neil Gunther, Universal Scalability Law: http://www.perfdynamics.com/Manifesto/USLscalability.html
- Gil Tene, "How NOT to Measure Latency" (talk) and HdrHistogram: https://hdrhistogram.github.io/HdrHistogram/
- Google SRE Book, "Service Level Objectives": https://sre.google/sre-book/service-level-objectives/
- Brendan Gregg, *Systems Performance*, 2nd edition, chapter 2 (methodologies, queueing) (book).
- Prometheus documentation, Histograms and summaries: https://prometheus.io/docs/practices/histograms/
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 1 "Describing Performance" (book).
