# OpenTelemetry

**Priority: Should know.** OpenTelemetry (OTel) is the CNCF standard for generating and exporting traces, metrics and logs. Interviewers ask how a trace ID crosses an HTTP call and a Kafka topic, how sampling works, and what the Collector does. Signal basics are in [Logging, Metrics and Tracing](three-pillars.md).

## What it is

OpenTelemetry is a set of specifications, APIs, SDKs, instrumentation libraries and a Collector that produce telemetry in a vendor-neutral way. It merged OpenTracing and OpenCensus (2019). You instrument once and send data to any backend: Jaeger, Grafana Tempo, Zipkin, Datadog, New Relic, Honeycomb, Elastic, cloud vendors.

| Part | Role |
|---|---|
| **API** | Interfaces your code and libraries call (`Tracer`, `Span`, `Meter`). No-op if no SDK is installed |
| **SDK** | Implementation: sampling, span processors, batching, exporters, resource attributes |
| **Instrumentation** | Libraries or an agent that create spans and metrics for frameworks (Spring MVC, JDBC, Kafka clients, gRPC, HTTP clients) |
| **OTLP** | OpenTelemetry Protocol over gRPC (port 4317) or HTTP/protobuf (port 4318) |
| **Collector** | Standalone service that receives, processes and exports telemetry |
| **Semantic conventions** | Standard attribute names: `http.request.method`, `http.response.status_code`, `db.system`, `messaging.system`, `service.name` |

Signal status (**Verify**, it changes): traces and metrics are stable in Java; logs are stable in the SDK and usually bridged from existing logging frameworks rather than written through a new API; profiling is in development.

## Why it matters

- **No vendor lock-in**: switching backends is a Collector config change, not a code change.
- **One context** across signals: logs, metrics exemplars and spans share trace and span IDs.
- **Library-level instrumentation**: frameworks emit standard spans, so traces look the same across Java, Go and Node services.

## Core concepts

### Spans

Each span has:

- Name (`POST /payments`, `SELECT payments`, `payments.events publish`).
- Trace ID (16 bytes), span ID (8 bytes), parent span ID.
- **Kind**: `SERVER`, `CLIENT`, `PRODUCER`, `CONSUMER`, `INTERNAL`. Backends use kinds to draw service maps.
- Start and end timestamps.
- **Attributes**: key-value pairs (`payment.method=upi`, `http.response.status_code=502`).
- **Events**: timestamped annotations inside the span (exception recorded, retry attempt).
- **Status**: `UNSET`, `OK`, `ERROR`.
- **Links**: references to other spans that aren't the parent, used when one consumer batch processes messages from many traces.

**Resource** attributes describe the producing entity: `service.name`, `service.version`, `deployment.environment`, `k8s.pod.name`. Set `service.name` explicitly (`OTEL_SERVICE_NAME`), or everything shows up as `unknown_service:java`.

### Context propagation

The **context** (current trace ID, span ID, sampling flag, baggage) is held in a thread-local (Java) and carried across process boundaries by a **propagator** that writes and reads headers.

W3C `traceparent` format:

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             ^  ^ trace-id (32 hex)               ^ parent span-id  ^ flags (01 = sampled)
             version
```

**Baggage** carries application key-values (`tenant.id=merchant_42`) to all downstream services. It's sent in every request header, so keep it small and never put secrets or PII in it. Baggage isn't automatically added to spans; you copy it to attributes if needed.

```mermaid
sequenceDiagram
  participant G as API gateway
  participant P as payments
  participant K as Kafka
  participant L as ledger consumer
  G->>P: POST /payments (traceparent: 00-T-A-01)
  Note over P: SERVER span B (parent A)
  P->>K: produce payment.captured (header traceparent: 00-T-C-01)
  Note over P: PRODUCER span C (parent B)
  K->>L: poll record
  Note over L: CONSUMER span D (parent C, same trace T)
```

### Propagation through Kafka

- The producer instrumentation injects `traceparent` into **record headers**. The consumer extracts it and starts a `CONSUMER` span with the producer span as parent (or as a link for batch processing).
- In Spring Boot 3, enable Micrometer observation on Spring Kafka: `spring.kafka.template.observation-enabled=true` and `spring.kafka.listener.observation-enabled=true`. The OTel Java agent instruments the Kafka clients directly.
- Traces across async messaging can span minutes or hours (retries, DLQ replays). Backends display them, but the long gaps are expected.

See [Spring with MongoDB and Kafka](../03-spring-boot/spring-mongo-kafka.md) and [Retries, DLQ and Idempotency](../06-kafka/retries-dlq-idempotency.md).

### Propagation across threads

The context is thread-local. Executors, `CompletableFuture`, schedulers and reactive pipelines lose it unless wrapped:

- OTel API: `Context.current().wrap(runnable)` or `Context.taskWrapping(executor)`.
- The OTel Java agent instruments common executors automatically.
- Micrometer: `ContextExecutorService.wrap(...)`, `ContextPropagatingTaskDecorator`, and `Hooks.enableAutomaticContextPropagation()` for Reactor.
- Virtual threads: context set inside the task is fine. Context from the submitting thread still needs propagation, same as with platform threads. Structured concurrency and scoped values (preview in Java 21–24, **Verify**) are designed to make this simpler.

## Instrumenting a Spring Boot service

There are two common approaches:

| Approach | How | Pros | Cons |
|---|---|---|---|
| **OTel Java agent** (zero-code) | `-javaagent:opentelemetry-javaagent.jar` plus `OTEL_*` env vars | Instruments 100+ libraries without code changes, consistent with other OTel languages | Bytecode manipulation at startup (slower start), agent version must support your library versions, two instrumentation layers if Micrometer is also active |
| **Micrometer Tracing with OTel bridge** (Spring-native) | `micrometer-tracing-bridge-otel` + `opentelemetry-exporter-otlp` | Uses Spring's built-in Observation instrumentation, configured with `management.*` properties, works with native images | Covers what Spring and Micrometer instrument. Some libraries need extra modules |

The **OpenTelemetry Spring Boot starter** (from the OTel project) is a third option: it auto-configures the OTel SDK and library instrumentation without an agent. Spring Boot 4 adds its own `spring-boot-starter-opentelemetry` (**Verify** for your version).

Agent configuration:

```bash
java -javaagent:/otel/opentelemetry-javaagent.jar \
     -Dotel.service.name=payments \
     -Dotel.exporter.otlp.endpoint=http://otel-collector:4318 \
     -Dotel.traces.sampler=parentbased_traceidratio \
     -Dotel.traces.sampler.arg=0.1 \
     -jar app.jar
```

Micrometer Tracing configuration:

```yaml
management:
  tracing:
    sampling.probability: 0.1          # Boot default is 0.1. Use 1.0 in dev
  otlp:
    tracing.endpoint: http://otel-collector:4318/v1/traces
```

Manual spans for business operations (Micrometer Observation, which produces a span and a timer):

```java
Observation.createNotStarted("payment.authorize", observationRegistry)
    .lowCardinalityKeyValue("payment.method", method)   // becomes a metric tag and span attribute
    .highCardinalityKeyValue("payment.id", paymentId)   // span attribute only
    .observe(() -> pspClient.authorize(request));
```

The low/high cardinality distinction maps directly to the metrics cardinality rule from [Logging, Metrics and Tracing](three-pillars.md#cardinality).

### Samplers

| Sampler | Behavior |
|---|---|
| `always_on` / `always_off` | Keep or drop everything |
| `traceidratio` | Keep a fraction, decided from the trace ID (deterministic, so services agree) |
| `parentbased_*` (default `parentbased_always_on` in the SDK) | Follow the parent's sampled flag if there is one; apply the inner sampler only at the root |

Use parent-based sampling in every service so a trace is either complete or absent. An edge service that samples 10% while a downstream service samples independently produces broken traces.

## The Collector

```mermaid
flowchart LR
  A[Apps: OTLP] --> R[Receivers: otlp, prometheus, kafka, filelog]
  R --> PR[Processors: memory_limiter, k8sattributes, attributes/redaction, tail_sampling, batch]
  PR --> EX[Exporters: otlp to Tempo/Jaeger, prometheusremotewrite, loki, vendor]
```

```yaml
receivers:
  otlp:
    protocols: { grpc: {}, http: {} }
processors:
  memory_limiter: { check_interval: 1s, limit_percentage: 80 }
  attributes/scrub:
    actions:
      - { key: http.request.header.authorization, action: delete }
  tail_sampling:
    decision_wait: 10s
    policies:
      - { name: errors, type: status_code, status_code: { status_codes: [ERROR] } }
      - { name: slow, type: latency, latency: { threshold_ms: 1000 } }
      - { name: baseline, type: probabilistic, probabilistic: { sampling_percentage: 5 } }
  batch: {}
exporters:
  otlp/tempo: { endpoint: tempo:4317, tls: { insecure: true } }
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, attributes/scrub, tail_sampling, batch]
      exporters: [otlp/tempo]
```

Deployment patterns:

- **Agent** (DaemonSet or sidecar): close to apps, adds Kubernetes metadata, buffers and batches.
- **Gateway** (Deployment): central processing, tail sampling, credentials for backends. For tail sampling, all spans of a trace must reach the same gateway instance, which needs a **load-balancing exporter** routing by trace ID in front of it.
- Apps export to a local Collector rather than directly to the vendor, so backend credentials and changes stay out of app configs.

## Failure scenarios

| Failure | Effect | Mitigation |
|---|---|---|
| Collector down or slow | SDK export queue fills, spans dropped (the SDK drops rather than blocking the app by default) | Collector HA, `memory_limiter`, monitor dropped-span metrics. Telemetry loss must never fail requests |
| Broken propagation (a proxy strips headers, a custom HTTP client isn't instrumented, mixed B3/W3C) | Traces split into fragments | Configure propagators consistently (`OTEL_PROPAGATORS=tracecontext,baggage`, add `b3` if needed), test end-to-end |
| Independent sampling per service | Partial traces | Parent-based samplers everywhere |
| Sensitive data in attributes (auth headers, card data in SQL parameters, request bodies) | Compliance breach in the tracing backend | Don't capture bodies or parameters by default, redact in the Collector |
| Agent incompatible with a library version | Missing spans or startup errors | Pin and test agent upgrades in CI |

## Performance considerations

- The batch span processor exports asynchronously. Overhead per span is microseconds; cost comes from volume (spans per request × requests per second) and backend storage.
- The Java agent adds startup time (seconds for large apps). Relevant for scale-out speed.
- Tail sampling Collectors hold traces in memory for `decision_wait`; size them for throughput × wait time.

## Trade-offs

| Decision | Options |
|---|---|
| Agent vs Micrometer Tracing | Broad zero-code coverage vs Spring-native, lighter, native-image friendly |
| Head vs tail sampling | Cheap and simple vs keeps errors and slow traces but needs a stateful tier |
| Direct export vs Collector | Fewer moving parts vs buffering, redaction, routing and vendor independence |
| Rich attributes vs cost and privacy | More debuggability vs storage cost and PII risk |

## Common mistakes and misconceptions

- **"OpenTelemetry is a backend."** It produces and transports telemetry. Storage and UI are Jaeger, Tempo or a vendor.
- **Missing `service.name`.**
- **Sampling independently in each service.**
- **Putting PII or secrets in baggage**, which is forwarded to every downstream including third parties if not stripped at the edge.
- **Double instrumentation** (agent plus Micrometer bridge) producing duplicate spans.
- **Not propagating context through Kafka or thread pools.**

## Interview questions

<details>
<summary>1. What are the main components of OpenTelemetry?</summary>

The API (interfaces used by code), the SDK (sampling, processing, exporting), instrumentation libraries and the Java agent (automatic spans for frameworks), OTLP (the wire protocol), the Collector (receive, process, export pipeline) and semantic conventions (standard attribute names).
</details>

<details>
<summary>2. How does a trace continue from a REST call into a Kafka consumer?</summary>

The HTTP server span is the parent of a producer span; the producer instrumentation writes the `traceparent` header into the Kafka record headers. The consumer instrumentation reads it when processing the record and starts a consumer span whose parent (or link) is the producer span, so it shares the trace ID. In Spring Kafka this requires observation to be enabled on the template and listener container, or the OTel agent.
</details>

<details>
<summary>3. What does the Collector add over exporting directly from the app?</summary>

Buffering and retries independent of the app, batching, memory limits, enrichment with Kubernetes metadata, redaction of sensitive attributes, tail sampling, fan-out to multiple backends, and keeping vendor credentials and choices out of application config.
</details>

<details>
<summary>4. Why use a parent-based sampler?</summary>

So that the sampling decision made at the root of a trace is followed by every downstream service, producing complete traces. Without it, each service samples independently and most traces have missing spans.
</details>

<details>
<summary>5. What is baggage and when would you use it?</summary>

Baggage is a set of key-value pairs propagated alongside the trace context to all downstream services, for example a tenant or merchant ID used for routing or for tagging spans. It travels in headers on every call, so it should be small and must not contain sensitive data.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Traces show the payments service and the ledger service as separate traces.</summary>

Propagation is broken between them. Check whether the hop is HTTP or Kafka; if Kafka, confirm producer and consumer observation or agent instrumentation and that headers are present on the record. Check for header-stripping proxies, mismatched propagators (B3 vs W3C), uninstrumented custom clients, or consumers that hand records to a thread pool without context wrapping.
</details>

<details>
<summary>Scenario B: Tracing costs are growing faster than traffic and the team wants to cut 80% without losing failure visibility.</summary>

Move from high head sampling to tail sampling in a Collector gateway: keep all error traces and traces above the latency SLO, plus a small probabilistic baseline. Route by trace ID with a load-balancing exporter. Drop noisy spans (health checks, actuator scrapes) and verbose attributes. Keep RED metrics unsampled from Micrometer so alerting is unaffected.
</details>

## What an SDE-2 should know

- OTel components and OTLP, and that it's vendor-neutral.
- Span structure, kinds, attributes, events, links, resources.
- W3C `traceparent`, baggage, propagation through HTTP, Kafka and threads.
- Agent vs Micrometer Tracing bridge in Spring Boot 3.
- Samplers (parent-based), Collector pipelines, tail sampling deployment.

## Quick revision summary

- API + SDK + instrumentation + OTLP + Collector + semantic conventions.
- `traceparent: 00-traceid-spanid-flags`. Baggage is propagated, small, no secrets.
- Kafka: context in record headers. Threads: wrap executors.
- Agent = zero-code, broad. Micrometer bridge = Spring-native. Pick one.
- Parent-based sampling. Tail sampling in Collector gateway with trace-ID routing.
- Collector: memory_limiter → redact → sample → batch → export.

## Sources

- OpenTelemetry documentation: https://opentelemetry.io/docs/
- OpenTelemetry Java agent: https://opentelemetry.io/docs/zero-code/java/agent/
- OpenTelemetry Spring Boot starter: https://opentelemetry.io/docs/zero-code/java/spring-boot-starter/
- OpenTelemetry Collector: https://opentelemetry.io/docs/collector/
- OpenTelemetry semantic conventions: https://opentelemetry.io/docs/specs/semconv/
- OpenTelemetry, Sampling concepts: https://opentelemetry.io/docs/concepts/sampling/
- W3C Trace Context: https://www.w3.org/TR/trace-context/
- W3C Baggage: https://www.w3.org/TR/baggage/
- Spring Boot reference, Tracing: https://docs.spring.io/spring-boot/reference/actuator/tracing.html
- Micrometer Tracing documentation: https://docs.micrometer.io/tracing/reference/
