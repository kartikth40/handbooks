# Health Checks and Actuator

**Priority: Should know.** Health checks decide whether a load balancer or Kubernetes sends traffic to an instance or restarts it. Badly designed checks turn a dependency blip into a full outage. This chapter covers Spring Boot Actuator's health model, liveness vs readiness design, graceful shutdown and securing Actuator. Kubernetes probe mechanics (parameters, startup probes) are in [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md).

## What it is

**Spring Boot Actuator** adds production endpoints to an application: `health`, `info`, `metrics`, `prometheus`, `loggers`, `env`, `threaddump`, `heapdump` and more. Only `health` is exposed over HTTP by default (**Verify** for your version; older 2.x also exposed `info`).

A **health check** answers a question for a specific caller:

| Caller | Question | Consequence of "no" |
|---|---|---|
| Kubernetes liveness probe | Is the process irrecoverably broken? | Container restarted |
| Kubernetes readiness probe / load balancer | Should this instance receive traffic now? | Removed from rotation |
| Startup probe | Has it finished starting? | Wait, eventually restart |
| Humans, dashboards, synthetic monitors | Is the service and its dependencies OK? | Investigation |

Mixing these into one "deep" endpoint is the main design mistake.

## How Actuator health works

```mermaid
flowchart TD
  H["/actuator/health"] --> C[CompositeHealthContributor]
  C --> DB[DataSourceHealthIndicator: SELECT 1 / isValid]
  C --> R[RedisHealthIndicator: PING]
  C --> K[Kafka?]
  C --> D[DiskSpaceHealthIndicator]
  C --> CU[Custom: PspHealthIndicator]
  C --> AGG[StatusAggregator: worst status wins]
  AGG --> MAP[HttpCodeStatusMapper: UP=200, DOWN/OUT_OF_SERVICE=503]
```

- **Health indicators** are auto-configured for detected infrastructure: DataSource, MongoDB, Redis, Elasticsearch, RabbitMQ, Cassandra, disk space, and others. (Spring Boot doesn't ship a Kafka health indicator; **Verify**.)
- **Status aggregation**: the default order is `DOWN`, `OUT_OF_SERVICE`, `UP`, `UNKNOWN`; the most severe status present wins.
- **HTTP mapping**: `DOWN` and `OUT_OF_SERVICE` return 503, `UP` and `UNKNOWN` return 200.
- **Details**: `management.endpoint.health.show-details` = `never` (default), `when-authorized`, or `always`. Expose details only to authorized users; they reveal infrastructure.
- **Groups** combine selected indicators under a sub-path: `/actuator/health/<group>`.

### Liveness and readiness in Spring Boot

Spring Boot tracks **application availability state**:

| State | Values | Meaning |
|---|---|---|
| `LivenessState` | `CORRECT`, `BROKEN` | Internal state is OK or broken beyond recovery |
| `ReadinessState` | `ACCEPTING_TRAFFIC`, `REFUSING_TRAFFIC` | Ready to serve or not |

- When running on Kubernetes (detected from environment variables), Boot enables the probe groups automatically: `/actuator/health/liveness` and `/actuator/health/readiness`. Elsewhere set `management.endpoint.health.probes.enabled=true`.
- By default these groups contain only the availability state (`livenessState`, `readinessState`), **not** the database or other dependencies. This is deliberate.
- Readiness turns `ACCEPTING_TRAFFIC` after the application context is refreshed and `ApplicationRunner`/`CommandLineRunner` beans have run, and `REFUSING_TRAFFIC` when shutdown starts.
- `management.endpoint.health.probes.add-additional-paths=true` exposes `/livez` and `/readyz` on the main server port, useful when Actuator runs on a separate management port (the probe should check the port that serves traffic).

Change state from code, for example when a consumer must stop accepting work:

```java
@Component
class CacheWarmup implements ApplicationRunner {
    private final ApplicationEventPublisher events;
    CacheWarmup(ApplicationEventPublisher events) { this.events = events; }

    @Override public void run(ApplicationArguments args) {
        // Runs before readiness becomes ACCEPTING_TRAFFIC
        warmRatesCache();
    }

    void onUnrecoverable(Exception e) {
        AvailabilityChangeEvent.publish(events, e, LivenessState.BROKEN);  // restart me
    }
}
```

### Custom health indicator

```java
@Component("psp")
class PspHealthIndicator implements HealthIndicator {
    private final CircuitBreakerRegistry breakers;
    PspHealthIndicator(CircuitBreakerRegistry breakers) { this.breakers = breakers; }

    @Override public Health health() {
        var state = breakers.circuitBreaker("psp").getState();
        // Report cached state; don't make a live network call on every probe
        return state == CircuitBreaker.State.OPEN
            ? Health.status("DEGRADED").withDetail("circuit", state).build()
            : Health.up().withDetail("circuit", state).build();
    }
}
```

Custom statuses (`DEGRADED`) need adding to `management.endpoint.health.status.order` and, if they should affect HTTP codes, to `status.http-mapping`. For informational components, putting them in a separate group (not the probe groups) is simpler.

## Designing health checks

### Liveness: shallow

Liveness should fail only when **restarting the container would fix it**: deadlocked request threads, a corrupted internal state, an app that's stuck. Never include databases, caches, brokers or downstream APIs.

If the database goes down and liveness checks it, every pod fails liveness at once, Kubernetes restarts all of them, and you lose warm JIT, caches and connection pools at the worst time. When the database comes back, all pods reconnect at once. See [ConfigMaps, Secrets, Probes and JVM in Containers](../10-docker-kubernetes/k8s-config-probes.md).

### Readiness: careful about shared dependencies

Readiness should reflect whether **this instance** can usefully serve traffic: startup complete, warm-up done, not shutting down, maybe local overload.

Including a **shared** dependency (the one database every pod uses) in readiness is tempting but risky:

- If the database is down, all pods turn unready, the Service has no endpoints, and clients get connection errors or 503 from the ingress instead of a fast, meaningful error from the app (like a cached response or a clear "payments temporarily unavailable").
- The Spring Boot reference documentation recommends caution for the same reason.

Include a dependency in readiness only when it's **instance-specific** (a local sidecar, a per-pod connection that can be broken while others work) or when removing the instance genuinely helps (traffic shifts to healthy instances or another zone). Handle shared dependency failure in the application with timeouts, circuit breakers and fallbacks, and alert on it through metrics.

### Deep checks: for humans and monitors

A full dependency health view (`/actuator/health` with details, authorized) is useful for dashboards, synthetic checks and debugging. It shouldn't drive restarts or traffic routing.

### Checks must be cheap

- Probes run every few seconds on every pod. A probe that runs a heavy query or calls a third-party API adds load and can fail under load, removing capacity exactly when you need it.
- Use cached results or state (circuit breaker state, last successful poll time) rather than live calls. Spring Boot health indicators run on each request by default; health groups and `management.endpoint.health.cache.time-to-live` can help (**Verify** the property for your version).
- Probe timeouts (`timeoutSeconds`, default 1 s) must be larger than the check's worst case under load, or probes fail during GC pauses and traffic spikes.

### Summary of rules

| Check | Includes | Excludes |
|---|---|---|
| Startup | App started | — |
| Liveness | Process-internal health | All external dependencies |
| Readiness | Started, warmed up, not shutting down, instance-local dependencies | Shared dependencies (usually) |
| Deep / dependency health | Everything, with details | Not used by orchestrator |

## Graceful shutdown

During a rolling deploy, the old pod must finish in-flight requests and stop taking new ones.

```yaml
server:
  shutdown: graceful                     # default in Spring Boot 3.4+ (Verify); earlier default was immediate
spring:
  lifecycle:
    timeout-per-shutdown-phase: 30s      # max wait for in-flight requests
```

Sequence on Kubernetes:

```mermaid
sequenceDiagram
  participant K as Kubelet
  participant A as App
  participant E as Endpoints / kube-proxy / ingress
  K->>A: preStop hook (sleep 5-10s)
  K-->>E: pod marked terminating, removal from endpoints starts (in parallel)
  Note over E: load balancers stop routing new requests (takes seconds)
  K->>A: SIGTERM after preStop
  A->>A: readiness REFUSING_TRAFFIC, web server stops accepting, waits for in-flight
  A->>A: close Kafka consumers (commit offsets), pools, executors
  K->>A: SIGKILL if terminationGracePeriodSeconds exceeded
```

- Endpoint removal and SIGTERM happen **concurrently**, so without a `preStop` sleep, new requests can still arrive after the app stopped accepting them, causing 502/connection reset errors during deploys. Kubernetes 1.29+ supports a native `sleep` action in `preStop` (**Verify**).
- `terminationGracePeriodSeconds` (default 30) must exceed preStop + shutdown timeout.
- Kafka consumers should stop polling, finish the current batch and commit offsets, so the rebalance is clean. See [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md).
- Scheduled jobs and async executors need explicit shutdown handling (await termination) so they don't leave half-done work. Work that must complete should be idempotent and resumable anyway. See [Idempotency](../07-distributed-systems/idempotency.md).

## Securing Actuator

| Risk | Endpoint | Mitigation |
|---|---|---|
| Secrets and config disclosure | `env`, `configprops` (values sanitized by default since Boot 3, **Verify**) | Don't expose publicly. Keep sanitization on |
| Memory dump containing secrets, tokens, customer data | `heapdump` | Never expose publicly. Restrict to an internal admin path with authentication |
| Changing runtime behavior | `loggers` (POST), `shutdown` (disabled by default), `refresh` | Require admin role |
| Infrastructure reconnaissance | `health` details, `info`, `metrics` | `show-details: when-authorized`. Metrics only to the scraper |

Practices:

- Expose only what's needed: `management.endpoints.web.exposure.include=health,info,prometheus`.
- Run Actuator on a **separate management port** (`management.server.port=8081`) not routed by the public ingress, and restrict with network policies.
- Secure remaining endpoints with Spring Security (`EndpointRequest.toAnyEndpoint()` matchers) except the unauthenticated probe paths. See [Spring Security](../03-spring-boot/spring-security.md).
- Exposed Actuator endpoints are a well-known source of real breaches (leaked heap dumps and env). It appears under "security misconfiguration" in [OWASP API Security Top 10](../08-api-security/owasp-api-top10.md).

## Info endpoint

`/actuator/info` can show build and Git information, useful for confirming which version is running:

- `spring-boot-maven-plugin` goal `build-info` → `build.version`, `build.time`.
- `git-commit-id-maven-plugin` → `git.commit.id`, `git.branch`.
- Also expose the version as a metric tag (`application.version`) so dashboards can split by version during canaries. See [Deployment Strategies, Rollbacks and Release Safety](deployment-strategies.md).

## Failure scenarios

| Failure | Result | Fix |
|---|---|---|
| Liveness checks the database | Restart storm during DB outage | Liveness = `livenessState` only |
| Readiness includes a shared dependency | All pods unready, Service has no endpoints, total outage instead of degraded mode | Handle in app, alert via metrics |
| Probe timeout 1 s, check takes 1.2 s under load | Pods flap out of rotation under load, cascading overload | Cheap checks, cached state, realistic timeouts |
| No preStop delay | Spikes of 502s during every deploy | preStop sleep + graceful shutdown |
| Heap dump endpoint public | Data breach | Restrict exposure and port |
| Slow JVM start, no startup probe | Liveness kills pods before they're up (CrashLoopBackOff) | Startup probe with generous budget |

## Trade-offs

| Decision | Options |
|---|---|
| Dependency in readiness | Removes broken instance from rotation vs risk of total endpoint loss on shared failure |
| Management port separate vs same | Isolation and security vs simpler networking (and probes then need `add-additional-paths`) |
| Shutdown timeout | Long: fewer dropped requests, slower deploys. Short: faster deploys, more interrupted work |

## Common mistakes and misconceptions

- **One deep `/health` used for both liveness and readiness.**
- **"Readiness failing will restart the pod."** It only removes it from endpoints.
- **Expensive checks run every few seconds per pod.**
- **Exposing `*` Actuator endpoints on the public port.**
- **Assuming SIGTERM means no more traffic.** Endpoint propagation is asynchronous.
- **`terminationGracePeriodSeconds` shorter than the app's shutdown timeout.**

## Interview questions

<details>
<summary>1. How do Spring Boot's liveness and readiness groups work?</summary>

Spring Boot tracks `LivenessState` and `ReadinessState` and exposes them as `/actuator/health/liveness` and `/actuator/health/readiness` (enabled automatically on Kubernetes). Readiness becomes accepting traffic after startup runners finish and refusing traffic at shutdown. By default the groups don't include external dependencies. Applications can publish `AvailabilityChangeEvent`s to change state.
</details>

<details>
<summary>2. Should the readiness probe check the database?</summary>

Usually not if the database is shared by all instances: when it fails, every pod becomes unready at once and the Service loses all endpoints, turning a degraded state into a total outage with less useful errors. Include dependencies in readiness only when they're instance-specific or removing the instance actually helps. Handle shared dependency failures in the app and alert on metrics.
</details>

<details>
<summary>3. How do you achieve zero-downtime shutdown for a Spring Boot app on Kubernetes?</summary>

Enable graceful shutdown with a phase timeout, add a preStop sleep so endpoint removal propagates before the app stops accepting connections, set `terminationGracePeriodSeconds` above preStop plus the shutdown timeout, and close Kafka consumers and executors cleanly. Combine with readiness probes and a rolling update that keeps enough ready replicas.
</details>

<details>
<summary>4. Which Actuator endpoints are dangerous to expose and why?</summary>

`heapdump` (memory contents, including secrets and customer data), `env` and `configprops` (configuration and possibly secrets), `loggers` and `refresh` (runtime changes), `threaddump` and detailed `health` (reconnaissance), and `shutdown`. Expose only health, info and prometheus, preferably on a separate internal port, and secure the rest.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Every deploy causes a few seconds of 502 errors at the ingress.</summary>

Old pods receive requests after they stopped accepting connections because endpoint removal propagates asynchronously after SIGTERM, or new pods get traffic before they're ready. Add a preStop sleep, enable graceful shutdown, check the readiness probe reflects warm-up, set `maxUnavailable: 0` with surge, and ensure the grace period covers the shutdown. Also check ingress keep-alive settings: idle connections to a terminating pod can be reused.
</details>

<details>
<summary>Scenario B: During a 2-minute Redis outage, all payment pods were restarted and recovery took 10 minutes.</summary>

The liveness probe (or a single combined health endpoint) included the Redis health indicator. Fix: liveness only checks `livenessState`, readiness doesn't include shared Redis, the app treats Redis as optional with timeouts and fallback to the database, and a Redis alert fires from metrics. Also review startup time and connection storms on recovery.
</details>

## What an SDE-2 should know

- Actuator health model: indicators, aggregation, HTTP mapping, details, groups.
- Liveness vs readiness vs startup, what each should include, and why.
- Spring Boot availability states and events.
- Graceful shutdown sequence on Kubernetes with preStop and grace periods.
- Actuator security: minimal exposure, separate port, dangerous endpoints.

## Quick revision summary

- `DOWN`/`OUT_OF_SERVICE` → 503. Worst status wins. Details `when-authorized`.
- Liveness: internal only, never dependencies. Readiness: started, warmed, not shutting down. Shared deps → metrics, not probes.
- Probes must be cheap, cached, with realistic timeouts.
- Shutdown: preStop sleep → SIGTERM → graceful drain → close consumers → grace period > total.
- Expose `health,info,prometheus` only. Never public `heapdump` or `env`.

## Sources

- Spring Boot reference, Endpoints (health, groups, Kubernetes probes): https://docs.spring.io/spring-boot/reference/actuator/endpoints.html
- Spring Boot reference, Application availability: https://docs.spring.io/spring-boot/reference/features/spring-application.html#features.spring-application.application-availability
- Spring Boot reference, Graceful shutdown: https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html
- Spring Boot reference, Monitoring and management over HTTP: https://docs.spring.io/spring-boot/reference/actuator/monitoring.html
- Kubernetes documentation, Pod lifecycle (termination): https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination
- Kubernetes documentation, Container lifecycle hooks: https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/
- OWASP API Security Top 10, API8:2023 Security misconfiguration: https://owasp.org/API-Security/editions/2023/en/0xa8-security-misconfiguration/
