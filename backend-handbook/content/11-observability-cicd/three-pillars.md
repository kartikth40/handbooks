# Logging, Metrics and Tracing

**Priority: Must know.** Every production incident you discuss in an interview depends on observability: how you found the problem, how you narrowed it down, how you proved the fix worked. This chapter covers the three signals (logs, metrics, traces), what each is good and bad at, and how to connect them through a shared trace ID. Tooling details are in [Micrometer, Prometheus, Grafana, Alerting and SLOs](prometheus-grafana-slo.md) and [OpenTelemetry](opentelemetry.md).

## What it is

**Monitoring** answers questions you knew to ask in advance ("is the error rate above 1%?"). **Observability** is the property of a system that lets you answer new questions from the outside ("why are only UPI refunds from one merchant slow since 14:05?") without shipping new code.

The three classic signals:

| Signal | What it is | Best for | Weak at |
|---|---|---|---|
| **Logs** | Timestamped records of discrete events, ideally structured (JSON) | Details of a specific event: the error message, the order ID, the decision taken | Aggregation over time, cost at high volume |
| **Metrics** | Numeric measurements aggregated over time, identified by a name and labels | Dashboards, alerting, trends, capacity planning. Cheap to store and query | Explaining an individual request. High-cardinality dimensions |
| **Traces** | The path of one request across services, as a tree of timed **spans** | Finding where latency or errors happen in a distributed call chain | Aggregate trends (usually sampled) |

A fourth signal is increasingly common: **continuous profiling** (CPU and allocation flame graphs sampled in production, for example with Pyroscope or async-profiler). See [Profiling and Bottleneck Analysis](../09-testing-performance/profiling-bottlenecks.md).

## Why it matters

A typical debugging flow uses all three:

```mermaid
flowchart LR
  A[Alert: payment p99 latency SLO burn] --> B[Metrics dashboard: which endpoint, which pod, since when]
  B --> C[Exemplar or slow trace: which span is slow]
  C --> D[Logs filtered by trace_id: the exact error and inputs]
  D --> E[Fix, then confirm on metrics]
```

Metrics tell you **that** something is wrong and how big it is. Traces tell you **where**. Logs tell you **why**. Without a shared identifier across them, you end up grepping logs by timestamp across ten services.

## Logging

### Structured logging

Plain-text logs (`Payment failed for order 123`) are hard to query. Structured logs emit key-value fields, usually as JSON, so the log backend (Elasticsearch/OpenSearch, Loki, Splunk, CloudWatch) can filter and aggregate on fields.

```json
{"@timestamp":"2025-03-02T10:15:30.123Z","level":"WARN","service":"payments",
 "trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7",
 "message":"PSP call failed, will retry","psp":"razorpay","attempt":2,
 "payment_id":"pay_8f2k","error":"ReadTimeoutException"}
```

In Spring Boot:

- **Spring Boot 3.4+** has built-in structured logging: `logging.structured.format.console=ecs` (also `logstash` and `gelf`). **Verify** the exact property names for your Boot version.
- Before 3.4, the usual choice is `logstash-logback-encoder` configured in `logback-spring.xml`.

Add business fields with the SLF4J 2 fluent API or MDC:

```java
log.atWarn()
   .addKeyValue("payment_id", paymentId)
   .addKeyValue("attempt", attempt)
   .setCause(ex)
   .log("PSP call failed, will retry");
```

### MDC and correlation IDs

The **MDC** (Mapped Diagnostic Context) is a thread-local map whose entries are added to every log line written on that thread. With Micrometer Tracing on the classpath, Spring Boot 3 puts `traceId` and `spanId` in the MDC automatically, and the default log pattern includes them.

Pitfalls:

- **MDC is thread-local.** When work moves to another thread (an `@Async` method, a `CompletableFuture` on a pool, a Reactor operator), the MDC doesn't follow unless you propagate it. Use context-propagation support: a `TaskDecorator` (`ContextPropagatingTaskDecorator` in Spring Framework 6.1+), `Hooks.enableAutomaticContextPropagation()` for Reactor, or the instrumentation the tracing library provides. See [CompletableFuture](../02-java-jvm/completable-future.md) and [WebFlux](../03-spring-boot/webflux.md).
- **Clear the MDC** at the end of a request on pooled threads, or the next request on that thread inherits stale IDs. Filters should use `try/finally` or `MDC.putCloseable`.
- **Kafka consumers** need the trace context from message headers, not from the poll thread. Spring Kafka observation handles this when enabled (see [OpenTelemetry](opentelemetry.md)).

### Log levels

| Level | Use for | Production default |
|---|---|---|
| ERROR | A request or job failed and needs attention. Something an on-call engineer might act on | On |
| WARN | Unexpected but handled: retry succeeded, fallback used, deprecated input | On |
| INFO | Significant business or lifecycle events: started, config loaded, payment captured | On, but keep volume sane |
| DEBUG / TRACE | Developer detail | Off, enable per logger at runtime via `/actuator/loggers` |

Rules that hold up in interviews:

- **Log an exception once**, at the layer that handles it. Logging and rethrowing at every layer produces five stack traces for one error. See [Exceptions](../02-java-jvm/exceptions.md).
- **Don't log in hot loops** at INFO. Logging is I/O and allocation. Use async appenders, and parameterized messages (`log.debug("x={}", x)`) so strings aren't built when the level is off.
- **Errors need context**: which entity, which dependency, which attempt. "Error occurred" is useless.

### Sensitive data

For a payments company this is a compliance issue, not style:

- **Never log** card numbers (PAN), CVV, full bank account numbers, passwords, OTPs, access tokens, or full Aadhaar/PAN identifiers. PCI DSS forbids storing sensitive authentication data (CVV) after authorization, and logs count as storage.
- Mask at the source (log only last 4 digits, token IDs instead of tokens). Add a masking layer in the encoder as a safety net, not as the main control.
- Log retention and access control apply: logs with customer data need the same protection as the database.

See [Building a Secure Payment API](../08-api-security/secure-payment-api.md).

### Log volume and cost

Logs are usually the most expensive signal per unit of insight. Controls: drop or sample noisy INFO lines (health check access logs), set retention tiers (hot 7 days, archive 90+), and turn repeated "same error 10,000 times" into a metric plus a sampled log.

## Metrics

### Metric types

| Type | Meaning | Examples | Query pattern |
|---|---|---|---|
| **Counter** | Monotonically increasing count (resets on restart) | requests, errors, payments captured | Rate over time: `rate(x[5m])` |
| **Gauge** | Current value that goes up and down | queue depth, active connections, heap used, consumer lag | Current value, min/max |
| **Histogram** | Counts of observations in configurable buckets, plus sum and count | request latency, payload size | Percentiles computed at query time, aggregatable across instances |
| **Summary** | Client-side precomputed quantiles | latency p99 per instance | **Cannot be aggregated** across instances |

Micrometer's `Timer` and `DistributionSummary` can publish either histogram buckets or client-side percentiles. Prefer histograms when you need fleet-wide percentiles. Details in [Micrometer, Prometheus, Grafana, Alerting and SLOs](prometheus-grafana-slo.md).

### Which metrics to have

Three well-known checklists:

| Method | For | Metrics |
|---|---|---|
| **RED** (Tom Wilkie) | Request-driven services | **R**ate, **E**rrors, **D**uration |
| **USE** (Brendan Gregg) | Resources (CPU, disk, pools, queues) | **U**tilization, **S**aturation, **E**rrors |
| **Four golden signals** (Google SRE) | User-facing systems | Latency, traffic, errors, saturation |

For a Spring Boot payments service that means at least:

- HTTP server: request rate, error rate (5xx and business failures separately), latency histogram per endpoint (`http.server.requests`).
- Outbound calls: the same per dependency (PSP, bank, database), plus circuit breaker state and retry counts. See [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).
- Saturation: Hikari pool active/pending connections, executor queue size, Tomcat busy threads, Kafka consumer lag, GC pause time, heap after GC. See [Connection Pooling](../04-databases/connection-pooling.md).
- **Business metrics**: payments initiated/succeeded/failed by method and failure reason, refund amounts, settlement mismatches. These often catch problems technical metrics miss (success rate drops for one bank while HTTP is all 200).

### Cardinality

Each unique combination of metric name and label values is a separate **time series**. Labels like `user_id`, `payment_id`, `order_id`, full URLs with IDs, or raw exception messages create millions of series and can take down the metrics backend.

- Labels must be **bounded**: `method`, `status`, `uri` template (`/payments/{id}`, which Spring uses by default), `psp`, `outcome`.
- Put unbounded identifiers in **logs and traces**, not metric labels.
- Rough capacity check: series ≈ product of label value counts × instances. 50 endpoints × 5 statuses × 4 methods × 40 pods = 40,000 series for one histogram, multiplied again by the number of buckets.

## Tracing

### Concepts

- A **trace** is the full journey of one request, identified by a 128-bit **trace ID**.
- A **span** is one timed operation within it (an HTTP handler, a DB query, a Kafka publish), with a 64-bit span ID, a parent span ID, start/end time, attributes, events and status.
- **Context propagation** passes the trace ID and parent span ID across process boundaries in headers. The standard is **W3C Trace Context** (`traceparent`, `tracestate`). Older systems use B3 headers (Zipkin).

```mermaid
gantt
  dateFormat X
  axisFormat %L ms
  section api-gateway
  POST /payments           :0, 420
  section payments
  createPayment            :20, 400
  INSERT payment (Postgres):30, 45
  POST /psp/charge         :50, 380
  section psp-adapter
  call bank                :60, 370
```

The waterfall makes it obvious that 320 ms of the 420 ms is the bank call.

### Sampling

Recording every span for every request is expensive at scale. Strategies:

| Strategy | How | Pros | Cons |
|---|---|---|---|
| **Head-based** | Decide at the root span (for example 10% probability), propagate the decision in `traceparent` flags | Cheap, simple, consistent across services | Misses most rare errors and slow requests |
| **Tail-based** | Collect all spans, decide after the trace completes (keep all errors, all slow traces, 5% of the rest) | Keeps the interesting traces | Needs a stateful collector tier that buffers traces. More infrastructure |
| **Rate-limited / adaptive** | N traces per second per service or endpoint | Bounded cost | Low-traffic endpoints may be over- or under-represented |

Spring Boot's default sampling probability with Micrometer Tracing is **0.1** (10%) (`management.tracing.sampling.probability`). **Verify** for your version. Set it to 1.0 in dev.

## Connecting the signals

The highest-leverage practice is making every signal carry the same trace ID:

- **Logs**: `trace_id` and `span_id` fields from the MDC. Grafana, Kibana and Datadog can link from a log line to the trace.
- **Metrics**: **exemplars** attach a sample trace ID to a histogram bucket, so a latency spike on a dashboard links to an actual slow trace. Prometheus supports exemplars with the OpenMetrics format, and Micrometer can emit them when tracing is present.
- **Traces**: span attributes include business keys (`payment.id`, `merchant.id`) so you can search traces by them. Unlike metric labels, high-cardinality attributes are fine on spans.
- **Return the trace ID to clients** (for example in a `X-Request-Id` or `traceresponse` header, or in error bodies) so support tickets can reference it.

## Failure scenarios

| Failure | Symptom | Mitigation |
|---|---|---|
| Logging is synchronous to a slow disk or network appender | Request latency rises with log volume. Threads blocked in appender | Async appenders with bounded queues and a drop policy for low levels. Write to stdout and let the node agent ship logs |
| Cardinality explosion | Prometheus memory grows until OOM, queries time out | Remove unbounded labels, use Micrometer `MeterFilter` to deny or limit tags, alert on series count |
| MDC lost across threads | Logs from async work have no trace ID | Context-propagating executors and Reactor hooks |
| Log pipeline backpressure | Logs delayed or dropped exactly during incidents (when volume peaks) | Buffering agents (Fluent Bit, Vector), rate limits per service, metrics as the primary alerting signal |
| Observability depends on the system it observes | Monitoring down during the outage | Run monitoring on separate infrastructure, alert on "no data" |

## Performance considerations

- Instrumentation overhead is usually small (Micrometer timers are tens of nanoseconds; spans are microseconds), but logging at high volume, JSON serialization of large objects and unbounded tags are real costs.
- Don't build log messages or tag values eagerly in hot paths.
- Histograms multiply series by bucket count. Enable percentile histograms on key endpoints, not every meter.

## Trade-offs

| Decision | Option A | Option B |
|---|---|---|
| Where to keep request details | Logs (full detail, expensive) | Traces with attributes (structured, sampled) |
| Sampling | Head (cheap, misses rare events) | Tail (keeps errors, needs a collector tier) |
| Percentiles | Histogram (aggregatable, more series) | Summary (cheap, per-instance only) |
| Log format | JSON (machine-queryable) | Plain text (readable locally). Common choice: text in dev, JSON in prod |

## Common mistakes and misconceptions

- **"We have logs, so we have observability."** Without metrics you can't alert efficiently, and without traces you can't localize latency across services.
- **Averaging percentiles** across pods. The average of p99s isn't the fleet p99.
- **User or order IDs as metric labels.**
- **Logging PII or card data.**
- **Logging and rethrowing at every layer.**
- **Alerting on causes** (CPU 80%) instead of symptoms (error rate, latency SLO burn).
- **Forgetting async boundaries** for MDC and trace context.

## Interview questions

<details>
<summary>1. What are logs, metrics and traces each good for?</summary>

Metrics are cheap aggregated numbers for dashboards and alerting: they tell you something is wrong and how much. Traces show one request's path across services with timings: they tell you where the time or error is. Logs record detailed events: they tell you why. They work best linked by a shared trace ID.
</details>

<details>
<summary>2. What is cardinality and why does it matter?</summary>

Cardinality is the number of unique label combinations for a metric. Each is a separate time series stored in memory by Prometheus. Unbounded labels such as user IDs or raw URLs create millions of series, blowing up memory and query times. Keep labels bounded and put identifiers in logs and traces.
</details>

<details>
<summary>3. How does a trace ID flow from one service to another?</summary>

The caller's instrumentation injects the current context into outgoing request headers, typically the W3C `traceparent` header containing version, trace ID, parent span ID and sampling flags. The callee's instrumentation extracts it, creates a child span with the same trace ID, and stores the context (and MDC) for the request. For Kafka, the context goes in record headers.
</details>

<details>
<summary>4. Head-based vs tail-based sampling?</summary>

Head-based decides at the start of the trace and propagates the decision. It's cheap but random, so most rare errors are discarded. Tail-based buffers all spans and decides after completion, keeping errors and slow traces. It needs a stateful collector layer (for example the OpenTelemetry Collector tail sampling processor) with all spans of a trace routed to the same instance.
</details>

<details>
<summary>5. Why can't you average p99 latency across instances?</summary>

Percentiles aren't linear. One pod with a p99 of 2 s and nine with 100 ms average to 290 ms, but the real fleet p99 depends on the full distribution and request share. Compute fleet percentiles from merged histogram buckets (`histogram_quantile` over `sum by (le)`).
</details>

<details>
<summary>6. What should a payment service never log?</summary>

Full card numbers, CVV, PINs, passwords, OTPs, access or refresh tokens, and full national identifiers or bank account numbers. Log tokens or masked values (last 4 digits) instead, and treat logs as regulated data with access control and retention policies.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Customers report intermittent payment failures, but the error-rate dashboard looks normal.</summary>

The failures may be business failures returned as HTTP 200 (a declined status in the body), or concentrated in a slice hidden by the aggregate (one bank, one payment method, one region). Check business success-rate metrics broken down by PSP, bank and method. Search traces by merchant or payment ID from the tickets, and read the logs for those trace IDs. Add a success-rate metric per bounded dimension with an SLO alert so it's caught next time.
</details>

<details>
<summary>Scenario B: After a release, Prometheus memory usage tripled and some dashboards time out.</summary>

Likely a new high-cardinality label: an ID in a tag, a URI without templating (a client built paths that Spring couldn't map, or a custom `RestTemplate` call without URI templates), or exception messages as tags. Find the metric with the most series (`topk(10, count by (__name__)({__name__=~".+"}))`), fix the tag, add a `MeterFilter` to cap tag values, and set an alert on head series count.
</details>

<details>
<summary>Scenario C: Logs from Kafka consumers and @Async methods have no trace IDs.</summary>

Trace context lives in a thread-local and isn't propagated automatically to new threads or from Kafka headers. Enable Spring Kafka observation on the listener container so the context is extracted from record headers, wrap executors with a context-propagating `TaskDecorator`, and for Reactor enable automatic context propagation.
</details>

## What an SDE-2 should know

- The purpose and limits of each signal, and a debugging flow that uses all three.
- Structured logging, MDC, correlation across threads and Kafka, log levels, log-once rule, PII rules.
- Counter, gauge, histogram, summary. RED, USE, golden signals. Cardinality control.
- Trace, span, context propagation (W3C), sampling strategies.
- How to link signals with trace IDs and exemplars.

## Quick revision summary

- Metrics: that and how much. Traces: where. Logs: why. Link with trace ID.
- Structured JSON logs, MDC with traceId/spanId, propagate across threads, clear on pooled threads.
- Never log PAN, CVV, tokens, passwords, OTPs.
- Counter (rate), gauge (current), histogram (aggregatable percentiles), summary (not aggregatable).
- RED for services, USE for resources. Business metrics matter.
- Bounded labels only. IDs go in logs and spans.
- W3C `traceparent`. Head sampling is cheap, tail sampling keeps errors.

## Sources

- Google SRE book, Monitoring distributed systems (four golden signals): https://sre.google/sre-book/monitoring-distributed-systems/
- Brendan Gregg, The USE method: https://www.brendangregg.com/usemethod.html
- Grafana Labs, The RED method: https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/
- W3C Trace Context: https://www.w3.org/TR/trace-context/
- OpenTelemetry documentation, Observability primer: https://opentelemetry.io/docs/concepts/observability-primer/
- Spring Boot reference, Logging (structured logging): https://docs.spring.io/spring-boot/reference/features/logging.html
- Spring Boot reference, Tracing: https://docs.spring.io/spring-boot/reference/actuator/tracing.html
- Prometheus documentation, Metric types: https://prometheus.io/docs/concepts/metric_types/
- Prometheus documentation, Instrumentation best practices (labels): https://prometheus.io/docs/practices/instrumentation/
- PCI Security Standards Council, PCI DSS document library: https://www.pcisecuritystandards.org/document_library/
