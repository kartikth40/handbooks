# Micrometer, Prometheus, Grafana, Alerting and SLOs

**Priority: Should know.** This chapter covers the standard metrics stack for Spring Boot services: Micrometer for instrumentation, Prometheus for collection and querying, Grafana for dashboards, Alertmanager for routing alerts, and SLOs with error-budget burn-rate alerts to decide what is worth paging someone for. Signal fundamentals (metric types, cardinality, RED/USE) are in [Logging, Metrics and Tracing](three-pillars.md).

## What it is

```mermaid
flowchart LR
  subgraph Pod[Spring Boot pod]
    App[App code] --> M[Micrometer MeterRegistry]
    M --> E["/actuator/prometheus"]
  end
  P[Prometheus] -- scrape every 15-30s --> E
  P --> R[Recording and alerting rules]
  R --> AM[Alertmanager]
  AM --> PD[PagerDuty / Slack / email]
  G[Grafana] -- PromQL --> P
  P -. remote_write .-> LT[(Long-term store: Thanos, Mimir, Cortex)]
```

| Component | Role |
|---|---|
| **Micrometer** | Vendor-neutral metrics facade for the JVM ("SLF4J for metrics"). Spring Boot Actuator auto-configures it and instruments HTTP, JVM, Hikari, Kafka, caches, executors and more |
| **Prometheus** | Pull-based monitoring system with a local time-series database (TSDB) and the PromQL query language. Scrapes HTTP endpoints, evaluates rules |
| **Alertmanager** | Receives alerts from Prometheus, deduplicates, groups, silences, inhibits and routes them to receivers |
| **Grafana** | Dashboards and visualization over Prometheus and many other data sources (Loki logs, Tempo traces) |
| Long-term storage | Prometheus is designed for single-node, local retention (often 15 days). Thanos, Grafana Mimir or Cortex add horizontal scale, HA and long retention |

## Micrometer in Spring Boot

Dependencies and configuration:

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
<dependency>
  <groupId>io.micrometer</groupId>
  <artifactId>micrometer-registry-prometheus</artifactId>
</dependency>
```

```yaml
management:
  endpoints.web.exposure.include: health,info,prometheus
  metrics:
    tags:
      application: payments        # common tag on every meter
    distribution:
      percentiles-histogram:
        http.server.requests: true # publish buckets for histogram_quantile
      slo:
        http.server.requests: 100ms,300ms,1s   # extra buckets at SLO thresholds
```

### Meter types in code

```java
@Component
class PaymentMetrics {
    private final Counter captured;
    private final Timer pspLatency;
    private final MeterRegistry registry;

    PaymentMetrics(MeterRegistry registry, PendingPaymentsRepository pending) {
        this.registry = registry;
        this.captured = Counter.builder("payments.captured")
            .description("Payments successfully captured")
            .register(registry);
        this.pspLatency = Timer.builder("psp.call")
            .publishPercentileHistogram()
            .register(registry);
        // Gauge: Micrometer holds a weak reference to the object; keep it referenced
        Gauge.builder("payments.pending", pending, PendingPaymentsRepository::count)
            .register(registry);
    }

    void recordFailure(String psp, String reason) {
        // Tags with bounded values only. Builder lookups are cached by the registry.
        registry.counter("payments.failed", "psp", psp, "reason", reason).increment();
    }

    <T> T timePsp(Supplier<T> call) { return pspLatency.record(call); }
}
```

Points that come up:

- **`Timer`** records count, total time and max, plus optional histogram buckets or client-side percentiles. **`DistributionSummary`** is the same for non-time values (payload size, amount).
- **Gauges sample a value** at scrape time via a function. Micrometer holds a **weak reference** to the state object: if nothing else references it, it gets garbage-collected and the gauge reports NaN. A common bug.
- **Naming**: Micrometer uses dot-separated lowercase names (`http.server.requests`). The Prometheus registry converts them to `http_server_requests_seconds_count`, `_sum`, `_bucket`, appending base units and `_total` for counters.
- **`MeterFilter`** lets you rename, deny, add common tags or cap tag cardinality (`MeterFilter.maximumAllowableTags`).
- **Observation API** (Micrometer 1.10+, Spring Boot 3): one `Observation` produces both a timer metric and a trace span. Spring's own instrumentation (MVC, WebClient, RestClient, Kafka, JDBC with extra libraries) uses it. `@Observed` annotates methods (needs AOP). `@Timed` still works for metrics only. See [AOP and Proxies](../03-spring-boot/aop-proxies.md) for the self-invocation caveat.

## Prometheus

### Pull model

Prometheus scrapes each target's metrics endpoint on an interval (commonly 15–30 s). Targets are found via **service discovery** (Kubernetes pods/endpoints, Consul, EC2, static files). With the Prometheus Operator, `ServiceMonitor` and `PodMonitor` resources declare what to scrape.

| Pull (Prometheus) | Push (StatsD, OTLP push, Datadog agent) |
|---|---|
| Prometheus controls rate, sees target health (`up` metric) | Works through firewalls and for short-lived jobs |
| Targets must be reachable and discovered | Receiver must handle bursts. Harder to tell "dead" from "quiet" |

Short-lived batch jobs that finish before a scrape can push to the **Pushgateway**, but it's for job-level results, not as a general push proxy (it never forgets series and becomes a single point of failure).

### Data model and exposition

```
# HELP http_server_requests_seconds
# TYPE http_server_requests_seconds histogram
http_server_requests_seconds_bucket{method="POST",uri="/payments",status="201",le="0.1"} 9412
http_server_requests_seconds_bucket{method="POST",uri="/payments",status="201",le="0.3"} 9880
http_server_requests_seconds_bucket{method="POST",uri="/payments",status="201",le="+Inf"} 10000
http_server_requests_seconds_count{method="POST",uri="/payments",status="201"} 10000
http_server_requests_seconds_sum{method="POST",uri="/payments",status="201"} 812.4
```

Buckets are **cumulative** (`le` = less than or equal). Each series is stored in memory as recent chunks, then compacted into 2-hour blocks on disk. Memory use scales with active series, which is why cardinality matters.

Newer features (**Verify** for your version): Prometheus 3.0 (late 2024) brought a new UI, UTF-8 metric names and native OTLP ingestion. **Native histograms** (sparse, exponential buckets with no fixed `le` boundaries) reduce the bucket-count trade-off.

### PromQL essentials

| Goal | Query |
|---|---|
| Request rate per second, per endpoint | `sum by (uri) (rate(http_server_requests_seconds_count{application="payments"}[5m]))` |
| Error ratio | `sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m])) / sum(rate(http_server_requests_seconds_count[5m]))` |
| Fleet p99 latency | `histogram_quantile(0.99, sum by (le) (rate(http_server_requests_seconds_bucket{uri="/payments"}[5m])))` |
| Average latency | `rate(..._sum[5m]) / rate(..._count[5m])` |
| Kafka consumer lag | `sum by (topic) (kafka_consumergroup_lag)` (from a lag exporter) |
| Hikari pending threads | `max(hikaricp_connections_pending{pool="HikariPool-1"})` |

Rules:

- **Always `rate()` a counter** before summing. Summing raw counters across restarts is wrong; `rate` handles counter resets.
- **Range must cover several scrapes**: at a 15 s scrape interval, `[1m]` is the practical minimum, `[5m]` is common.
- For `histogram_quantile`, **sum by `le`** (and whatever dimensions you keep) **after** `rate`. The result is an estimate interpolated inside the bucket, so its accuracy depends on bucket boundaries. Put buckets near your SLO threshold.
- **Recording rules** precompute expensive expressions (`job:http_errors:ratio_rate5m`) for dashboards and alerts.

## Grafana dashboards

A good service dashboard, top to bottom:

1. SLO status and error budget remaining.
2. RED: request rate, error ratio, p50/p95/p99 latency per endpoint.
3. Dependencies: latency and errors per downstream (PSP, DB, Redis, Kafka), circuit breaker states.
4. Saturation: CPU (and throttling), heap after GC, GC pause, threads, connection pool, consumer lag.
5. Deployment annotations, so you can see "the error rate rose right after version 1.42".

Avoid dashboards with 80 panels nobody reads. Use variables (`$service`, `$pod`) and link to traces and logs.

## Alerting

### Prometheus alert rule

```yaml
groups:
- name: payments
  rules:
  - alert: PaymentsHighErrorRate
    expr: |
      sum(rate(http_server_requests_seconds_count{application="payments",status=~"5.."}[5m]))
        / sum(rate(http_server_requests_seconds_count{application="payments"}[5m])) > 0.02
    for: 5m                      # must be true for 5 minutes before firing
    labels: { severity: page, team: payments }
    annotations:
      summary: "Payments 5xx ratio above 2%"
      runbook_url: https://runbooks.example.com/payments/high-error-rate
```

### Alertmanager

- **Grouping**: many alerts with the same labels (for example 40 pods) become one notification.
- **Inhibition**: suppress child alerts when a parent fires (no "payments errors" page when "database down" is already paging).
- **Silences**: mute during planned maintenance.
- **Routing**: by labels (`team`, `severity`) to PagerDuty, Slack or email.

### Good alerting practice

- **Page on symptoms users feel** (error rate, latency, SLO burn), not on causes (CPU 85%, one pod restarted). Cause-based signals go to dashboards or low-urgency tickets.
- Every page needs a **runbook** and an owner, and must be **actionable**. If the response is always "ignore it", delete or demote the alert.
- Alert on **absence of data** (`absent(up{job="payments"})`) so a broken scrape doesn't look healthy.
- Track alert noise: pages per on-call shift, percentage acted on.

## SLIs, SLOs, SLAs and error budgets

| Term | Meaning | Example |
|---|---|---|
| **SLI** (indicator) | A measured ratio of good events to valid events | Proportion of `POST /payments` requests that return non-5xx in under 1 s |
| **SLO** (objective) | Target for the SLI over a window | 99.9% over 30 days |
| **SLA** (agreement) | Contractual promise with consequences (credits) | 99.5% monthly, refunds otherwise. Always looser than the SLO |
| **Error budget** | 1 − SLO: the amount of failure allowed | 0.1% of requests, about 43 minutes of full downtime in 30 days |

Choosing SLIs for a payment API:

- **Availability**: successful (non-5xx, not timed out) responses / all valid requests. Exclude client errors (4xx) that are the client's fault, but watch for 4xx caused by your bugs.
- **Latency**: proportion under a threshold (p99 is a percentile, but an SLI is better phrased as "99% of requests under 800 ms").
- **Correctness / freshness** for async pipelines: proportion of payment events processed within 60 s, ledger reconciliation mismatches.

Error budget policy: when the budget is spent, the team slows feature releases and prioritizes reliability work. When there's budget left, it can take more release risk. This turns "reliability vs velocity" into a measured decision.

### Burn-rate alerts

**Burn rate** is how fast you consume budget relative to the SLO: burn rate 1 uses exactly the budget over the window; burn rate 14.4 on a 30-day window would use it in about 2 days.

Threshold alerts like "error rate > 0.1% for 5 minutes" are either noisy or slow. The Google SRE Workbook recommends **multi-window, multi-burn-rate** alerts. For a 99.9% SLO over 30 days:

| Severity | Burn rate | Long window | Short window | Budget consumed when it fires |
|---|---|---|---|---|
| Page | 14.4 | 1 h | 5 m | 2% |
| Page | 6 | 6 h | 30 m | 5% |
| Ticket | 1 | 3 days | 6 h | 10% |

The long window gives significance; the short window makes the alert stop quickly once the problem is fixed.

```yaml
- alert: PaymentsAvailabilityFastBurn
  expr: |
    (job:payments_errors:ratio_rate1h > (14.4 * 0.001))
    and
    (job:payments_errors:ratio_rate5m > (14.4 * 0.001))
  labels: { severity: page }
```

Tools like Sloth and Pyrra generate these rules from an SLO definition.

## Failure scenarios

| Failure | Effect | Mitigation |
|---|---|---|
| Scrape fails (network policy, wrong port, auth on actuator) | Gaps, `up == 0`, alerts silently stop evaluating | Alert on `up == 0` and `absent()`. Separate management port if needed |
| Cardinality explosion | Prometheus OOM | Tag limits via `MeterFilter`, `sample_limit` in scrape config, series-count alerts |
| Single Prometheus down | No alerts during incident | Run an HA pair (Alertmanager deduplicates), plus a watchdog "dead man's switch" alert that always fires and pages when it stops |
| Histogram buckets don't match SLO threshold | `histogram_quantile` says p99 = 1 s when it's actually 650 ms | Add SLO boundaries via `management.metrics.distribution.slo` |
| Gauge object garbage-collected | Gauge reports NaN | Keep a strong reference to the state object |

## Trade-offs

| Decision | Options |
|---|---|
| Client percentiles vs histograms | Percentiles: cheap, exact per instance, not aggregatable. Histograms: aggregatable, approximate, more series |
| Scrape interval | 15 s: more resolution, more load. 60 s: cheaper, slower alerts |
| Self-hosted Prometheus vs managed (Amazon Managed Prometheus, Grafana Cloud, Datadog) | Control and cost vs operational effort |
| Strict SLO (99.99%) vs looser (99.9%) | 4.3 minutes/month vs 43 minutes/month budget. Every extra nine costs much more engineering |

## Common mistakes and misconceptions

- **Summing raw counters** instead of `rate()` first.
- **Averaging percentiles** from summaries across pods.
- **SLO of 100%.** It leaves no budget for deploys, and dependencies can't meet it anyway.
- **SLA tighter than or equal to the SLO.** The internal target must be stricter than the contract.
- **Paging on CPU or memory thresholds.**
- **Forgetting that `for:`** delays alerts: a 10-minute `for` means at least 10 minutes before the page.
- **Exposing all actuator endpoints** (`include: "*"`) publicly. See [Health Checks and Actuator](health-checks.md).

## Interview questions

<details>
<summary>1. How does Prometheus collect metrics from a Spring Boot app?</summary>

Actuator with `micrometer-registry-prometheus` exposes `/actuator/prometheus` in the Prometheus text format. Prometheus discovers pods (Kubernetes service discovery or a ServiceMonitor) and scrapes the endpoint on an interval, storing each series in its TSDB. Rules are evaluated on the stored data and alerts are sent to Alertmanager.
</details>

<details>
<summary>2. How do you compute p99 latency across all pods?</summary>

Publish histogram buckets (`percentiles-histogram`) and query `histogram_quantile(0.99, sum by (le) (rate(http_server_requests_seconds_bucket[5m])))`. Rate per series first, sum buckets across pods by `le`, then compute the quantile. Client-side percentiles can't be combined this way.
</details>

<details>
<summary>3. Define SLI, SLO, SLA and error budget.</summary>

An SLI is a measured ratio of good to valid events, such as successful requests under 1 s. An SLO is the target for it over a window, such as 99.9% in 30 days. An SLA is an external contract with penalties, set looser than the SLO. The error budget is 1 minus the SLO, the allowed unreliability, used to balance release velocity against reliability.
</details>

<details>
<summary>4. What is a burn-rate alert and why is it better than a threshold alert?</summary>

Burn rate measures how fast the error budget is being consumed relative to the SLO. Multi-window burn-rate alerts page when a high burn rate is seen over both a long window (significant) and a short window (still happening), for example 14.4× over 1 h and 5 m. They catch fast severe outages quickly and slow leaks eventually, with fewer false pages than fixed thresholds, and they reset soon after recovery.
</details>

<details>
<summary>5. Counter vs gauge, with examples?</summary>

A counter only increases (resetting to zero on restart): requests served, payments failed. You query its rate. A gauge is a current value that goes up and down: queue depth, pool connections in use, consumer lag. You query its value directly.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Define SLOs and alerts for a new UPI payment-initiation API.</summary>

SLIs: availability (non-5xx, non-timeout responses over valid requests) and latency (requests completing under, say, 1 s). Also an async SLI: proportion of payments reaching a final state within 2 minutes. SLO 99.9% over 30 days for availability, 99% under 1 s for latency, agreed with product. Configure histogram buckets at 1 s, recording rules for error ratios over 5m/30m/1h/6h, multi-window burn-rate pages, and a slow-burn ticket. Dashboard with budget remaining and deploy annotations, runbooks per alert, and a budget policy for releases.
</details>

<details>
<summary>Scenario B: On-call gets 30 pages a week and ignores most of them.</summary>

Review each alert: was it actionable and user-impacting? Replace cause-based alerts (CPU, single pod restarts, transient dependency blips) with SLO burn-rate alerts, add `for` durations and grouping, use inhibition for dependency outages, demote informational alerts to tickets or dashboards, and require runbooks. Track pages per shift and the fraction acted upon.
</details>

## What an SDE-2 should know

- How Micrometer, Actuator, Prometheus, Alertmanager and Grafana fit together.
- Micrometer meter types, tags, Observation API, gauge weak-reference pitfall.
- PromQL basics: `rate`, `sum by`, `histogram_quantile`, error ratios.
- Alerting principles: symptoms, actionable, runbooks, Alertmanager grouping/inhibition.
- SLI/SLO/SLA/error budget and multi-window burn-rate alerting.

## Quick revision summary

- Micrometer → `/actuator/prometheus` → Prometheus scrape → rules → Alertmanager → pager. Grafana for dashboards.
- `rate()` counters first, then `sum`. `histogram_quantile` over `sum by (le)`.
- Histograms aggregate across pods; summaries don't.
- Page on symptoms with runbooks. Alert on missing data.
- SLO 99.9% / 30 d = 43 min budget. Burn-rate page at 14.4× (1 h + 5 m) and 6× (6 h + 30 m).
- SLA looser than SLO. Never 100%.

## Sources

- Micrometer documentation: https://docs.micrometer.io/micrometer/reference/
- Micrometer Observation API: https://docs.micrometer.io/micrometer/reference/observation.html
- Spring Boot reference, Metrics: https://docs.spring.io/spring-boot/reference/actuator/metrics.html
- Prometheus documentation, Overview: https://prometheus.io/docs/introduction/overview/
- Prometheus documentation, Querying basics: https://prometheus.io/docs/prometheus/latest/querying/basics/
- Prometheus documentation, Histograms and summaries: https://prometheus.io/docs/practices/histograms/
- Prometheus documentation, Alertmanager: https://prometheus.io/docs/alerting/latest/alertmanager/
- Google SRE book, Service level objectives: https://sre.google/sre-book/service-level-objectives/
- Google SRE Workbook, Alerting on SLOs: https://sre.google/workbook/alerting-on-slos/
- Grafana documentation: https://grafana.com/docs/grafana/latest/
