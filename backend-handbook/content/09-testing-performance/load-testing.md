# Load and Stress Testing

**Priority: Should know.** Load tests answer "how much traffic can we handle within our SLOs, and how does the system fail beyond that?". You should know the test types, open vs closed workload models (and coordinated omission), how to design a realistic test, which tools to use, and how to interpret results. Theory is in [Latency, Throughput and Scalability](latency-throughput.md), and finding causes in [Profiling and Bottleneck Analysis](profiling-bottlenecks.md).

## Why load test

- Find the **capacity** at which latency SLOs are still met (for capacity planning).
- Find **bottlenecks** before customers do.
- Verify **behaviour under overload**: graceful degradation, load shedding, no cascading failure.
- Catch **regressions** (a release that doubles DB queries).
- Validate **autoscaling**, pool sizes, timeouts and circuit breakers.
- Detect **leaks** that only appear after hours (memory, connections, threads).

## Test types

| Type | Load profile | Question |
|---|---|---|
| **Smoke** | Very low load, short | Does the script and environment work? |
| **Load (average/peak)** | Expected normal and peak load | Do we meet SLOs at expected traffic? |
| **Stress** | Beyond peak, increasing | Where's the breaking point, and how do we fail? |
| **Breakpoint (capacity)** | Ramp until SLOs are violated | What's the maximum sustainable throughput? |
| **Spike** | Sudden jump (10x in seconds) | Do we survive flash sales, retries after outages, autoscaling lag? |
| **Soak (endurance)** | Normal load for hours | Leaks, slow degradation, log or disk growth, connection churn |
| **Scalability** | Load increased with instances | Does throughput scale linearly with resources? |

```mermaid
xychart-beta
    title "Load profiles (virtual users or RPS over time)"
    x-axis "time" [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    y-axis "load" 0 --> 100
    line [10, 40, 40, 40, 40, 40, 40, 40, 10, 0]
    line [10, 20, 30, 45, 60, 75, 90, 100, 100, 0]
    line [10, 10, 10, 95, 95, 10, 10, 10, 10, 0]
```

(Lines: steady load, stress ramp, spike.)

## Workload models: open vs closed

| | Closed model | Open model |
|---|---|---|
| How load is generated | A fixed number of virtual users, each sends a request, waits for the response (plus think time), then sends the next | Requests arrive at a target **rate** regardless of how fast the system responds |
| Real-world analogue | A fixed pool of workers or clients | Internet traffic: users arrive independently |
| When the system slows | Request rate **drops** automatically (users wait), which hides overload | Requests keep arriving, queues grow, latency reflects reality |
| Tools | JMeter thread groups, k6 `constant-vus`, Gatling closed injection | k6 `constant-arrival-rate`/`ramping-arrival-rate`, Gatling `constantUsersPerSec`, wrk2 |

For public APIs, **open models are usually more realistic**: customers don't slow down because your system did. Closed models suit internal batch clients or fixed worker pools.

### Coordinated omission

With closed models (and naive measurement), when the system stalls, the load generator also stops sending, so **the requests that would have been sent during the stall are never measured**. Reported latency percentiles look far better than what real users experience (Gil Tene's term). Mitigations: open-model, rate-based generators (k6 arrival-rate executors, wrk2, Gatling open injection), and tools that correct for it.

## Designing a realistic test

1. **Define goals:** target throughput, latency SLOs per endpoint (p95/p99), acceptable error rate, test type.
2. **Model traffic:** the mix of endpoints from production analytics (for example 70% reads, 20% payment creation, 10% refunds), payload sizes, and **data distributions** (realistic merchant sizes, including the largest ones that cause hot keys).
3. **Test data:** enough unique users, merchants, cards (test tokens), and idempotency keys. Reusing one record hides contention or creates artificial hot spots.
4. **Environment:** as production-like as possible (instance types, database size and data volume, configuration, network). Never load-test production dependencies you don't own (PSPs): stub them with realistic latency (WireMock or mock servers with delay distributions).
5. **Warm-up:** run a warm-up phase (JIT compilation, caches, connection pools) and exclude it from results (see [JVM Architecture](../02-java-jvm/jvm-architecture.md)).
6. **Duration:** long enough for steady state (minutes for load tests, hours for soak).
7. **Observability:** collect server-side metrics during the test (CPU, GC, pool usage, DB metrics, Kafka lag, traces), not just the generator's numbers.
8. **Load generator capacity:** make sure the generator itself isn't the bottleneck (CPU, network, connection limits). Distribute it if needed.

## Tools

| Tool | Language for scripts | Strengths |
|---|---|---|
| **k6** (Grafana) | JavaScript | Developer-friendly, open and closed executors, thresholds as pass/fail criteria, CI-friendly, Grafana integration |
| **Gatling** | Scala, Java, Kotlin DSL | High performance, good open-model injection, detailed HTML reports |
| **Apache JMeter** | GUI + XML (and plugins) | Mature, many protocols, large ecosystem. Heavier |
| Locust | Python | Easy scripting, distributed |
| wrk / wrk2 | Lua | Very lightweight HTTP benchmarking. wrk2 uses constant-rate generation |
| Vegeta | Go (CLI) | Constant-rate HTTP load |

### k6 example: open model with thresholds

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

export const options = {
  scenarios: {
    payments: {
      executor: 'ramping-arrival-rate',      // open model: requests per second, not users
      startRate: 50, timeUnit: '1s',
      preAllocatedVUs: 200, maxVUs: 1000,
      stages: [
        { target: 200, duration: '2m' },     // warm-up and ramp
        { target: 200, duration: '10m' },    // steady peak
        { target: 600, duration: '5m' },     // stress beyond peak
        { target: 0,   duration: '1m' },
      ],
    },
  },
  thresholds: {
    'http_req_duration{endpoint:create_payment}': ['p(95)<300', 'p(99)<600'],
    'http_req_failed': ['rate<0.01'],
  },
};

const merchants = JSON.parse(open('./merchants.json'));   // realistic distribution of merchants

export default function () {
  const m = merchants[Math.floor(Math.random() * merchants.length)];
  const res = http.post(`${__ENV.BASE_URL}/v1/payments`,
    JSON.stringify({ amount: 1999, currency: 'INR', payment_method: m.testToken, order_reference: uuidv4() }),
    { headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${m.token}`,
                 'Idempotency-Key': uuidv4() },
      tags: { endpoint: 'create_payment' } });
  check(res, { 'status is 201': (r) => r.status === 201 });
}
```

Thresholds make the test fail in CI when SLOs are violated, enabling performance regression gates.

## Interpreting results

Look at these together, over time:

| Signal | What to look for |
|---|---|
| Throughput vs offered load | Throughput stops rising while offered load increases: saturation |
| Latency percentiles vs load | The **knee**: where p99 starts climbing steeply |
| Error rate | Timeouts, 5xx, 429s (rate limiting) and connection errors, by type |
| Server resources | CPU, GC pauses, heap after GC, thread and connection pool usage (pending), DB CPU, locks, IOPS, Kafka lag |
| Traces | Where time is spent per request at high load |
| Recovery | After the spike or stress, does latency return to normal, or does the system stay degraded (stuck queues, retry storms)? |

```
Typical pattern:
  Load ↑ → throughput ↑ linearly, latency flat          (healthy region)
  Load ↑ → throughput flattens, p99 rises sharply       (knee: bottleneck saturated)
  Load ↑ → errors and timeouts, throughput may DROP     (overload / collapse without load shedding)
```

The **maximum sustainable throughput** is the load at the knee where SLOs still hold, not the point where the system crashes. If throughput *drops* under overload (rather than plateauing with rejections), the system lacks load shedding or backpressure (see [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)).

## Performance testing in the delivery pipeline

- **Per-PR or nightly benchmarks** for critical endpoints with fixed load and thresholds (regression detection). Keep the environment stable to reduce noise.
- **Pre-release load tests** for significant changes.
- **Periodic capacity tests** and **game days** before peak seasons.
- **Microbenchmarks** with JMH for hot code paths (see [JVM Performance](../02-java-jvm/jvm-performance.md)).

## Real-world backend examples

- **Sale-day preparation:** breakpoint test showed the payment API's knee at 1,800 RPS per 10 instances, with the bottleneck in DB connection pool waits. After query optimisation and pool tuning it reached 3,200 RPS, and the plan pre-scaled to 20 instances for a forecast of 4,500 RPS.
- **Soak test** over 8 hours revealed heap growth from an unbounded in-memory cache, and a slow connection leak in a rarely used client.
- **Spike test** showed autoscaling took 4 minutes to add capacity, during which latency violated SLOs, so the team set a higher minimum replica count and added load shedding.
- **Kafka consumer throughput test:** produce 1M events, measure consumer lag drain time, and find that per-record DB writes were the bottleneck (fixed by batching).

## Common mistakes and misconceptions

- **Testing with tiny datasets** that fit entirely in caches.
- **Closed models only**, hiding queueing (coordinated omission).
- **No warm-up**, or including warm-up in results.
- **Ignoring server-side metrics** and only reading the generator's report.
- **Calling real third-party APIs** (PSPs) in load tests.
- **Load generator as the bottleneck.**
- **Reporting the crash point as capacity.**
- **Single hot test user or merchant**, creating artificial contention, or the opposite: uniform data that hides real hot spots.

## Interview questions

<details>
<summary>1. What types of performance tests are there and when do you use each?</summary>

Smoke tests check the setup. Load tests verify SLOs at expected and peak load. Stress and breakpoint tests push beyond peak to find capacity limits and failure behaviour. Spike tests check sudden bursts and autoscaling lag. Soak tests run for hours to find leaks and slow degradation. Scalability tests check that throughput grows with resources.
</details>

<details>
<summary>2. Open vs closed workload model?</summary>

A closed model uses a fixed number of virtual users that wait for each response before sending the next, so when the system slows down, load decreases, which hides overload. An open model generates requests at a given arrival rate regardless of response times, like real internet traffic, so queues and latency grow realistically. Open models avoid coordinated omission and are usually better for public APIs.
</details>

<details>
<summary>3. What is coordinated omission?</summary>

A measurement error where the load generator stops sending requests while the system is stalled (because it waits for responses), so the delays those unsent requests would have experienced are never recorded, making percentiles look much better than reality. Use rate-based open-model generators and tools that account for it.
</details>

<details>
<summary>4. How do you design a realistic load test for a payments API?</summary>

Derive the endpoint mix, rates and payload sizes from production. Use realistic data distributions (many merchants with a realistic skew, unique idempotency keys, test tokens), a production-like environment and data volume, and stub PSPs with realistic latency distributions. Use an open-model rate profile with warm-up, steady state, stress and spike phases, set thresholds for p95/p99 and error rates, and monitor server-side metrics and traces throughout.
</details>

<details>
<summary>5. How do you identify the maximum sustainable throughput?</summary>

Ramp the arrival rate gradually and find the knee where latency percentiles start rising sharply or exceed the SLO, or errors appear. Throughput just below that point, with SLOs met, is the sustainable capacity. Correlate it with server metrics to identify the saturated resource.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A load test reports p99 = 80 ms, but production p99 at similar traffic is 900 ms.</summary>

Possible causes: a closed workload model with coordinated omission, a test dataset small enough to fit in caches, uniform test data with no hot merchants, stubs much faster than real dependencies, a test environment that differs (fewer services, smaller DB), no background jobs, or measuring at the service instead of the edge. Make the model open, use production-like data and dependency latencies, and measure at the same point as production.
</details>

<details>
<summary>Scenario B: Under stress, throughput drops from 2,000 RPS to 300 RPS instead of plateauing.</summary>

The system collapses under overload: queues and retries build up (retry storms), threads block on exhausted pools, GC thrashes, or timeouts cause work to be repeated. Add load shedding (reject early with 503 when saturated), bounded queues, short timeouts, circuit breakers, retry budgets, and concurrency limits so throughput plateaus at capacity rather than collapsing.
</details>

## What an SDE-2 should know

- Test types and their questions.
- Open vs closed models and coordinated omission.
- How to design a realistic test: traffic mix, data, environment, stubs, warm-up, observability.
- Tools (k6, Gatling, JMeter), thresholds and CI gates.
- Reading results: the knee, collapse vs plateau, correlating with server metrics.

## Quick revision summary

- Types: smoke, load, stress/breakpoint, spike, soak, scalability.
- Prefer open (arrival-rate) models for public APIs. Beware coordinated omission.
- Realistic mix, data skew, unique keys, production-like environment, stubbed PSPs with real latency, warm-up.
- k6/Gatling/JMeter. Thresholds on p95/p99 and error rate gate CI.
- Capacity = load at the knee within SLOs. Collapse under overload means missing load shedding.
- Always watch server-side metrics and traces during tests.

## Sources

- Grafana k6 documentation: https://grafana.com/docs/k6/latest/
- k6, Open and closed models (executors): https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/
- k6, Load test types: https://grafana.com/docs/k6/latest/testing-guides/test-types/
- Gatling documentation, Injection profiles (open vs closed): https://docs.gatling.io/reference/script/core/injection/
- Apache JMeter user manual: https://jmeter.apache.org/usermanual/index.html
- Gil Tene, "How NOT to Measure Latency" (coordinated omission): https://www.infoq.com/presentations/latency-response-time/
- wrk2 (constant throughput, coordinated omission correction): https://github.com/giltene/wrk2
- Google SRE Book, "Handling Overload": https://sre.google/sre-book/handling-overload/
