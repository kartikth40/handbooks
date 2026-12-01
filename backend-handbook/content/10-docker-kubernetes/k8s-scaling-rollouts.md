# Scaling and Rolling Deployments

**Priority: Should know.** You should explain how the Horizontal Pod Autoscaler computes replicas (and why CPU-based scaling often misleads for JVM services), cluster-level autoscaling, how a rolling update proceeds with `maxSurge` and `maxUnavailable`, and how to achieve **zero-downtime deploys and graceful shutdown** for HTTP services and Kafka consumers. Higher-level strategies (blue-green, canary, feature flags) are in [Deployment Strategies, Rollbacks and Release Safety](../11-observability-cicd/deployment-strategies.md).

## Scaling layers

| Layer | Tool | Scales |
|---|---|---|
| Pods (horizontal) | **HorizontalPodAutoscaler (HPA)**, KEDA | Number of replicas |
| Pods (vertical) | VerticalPodAutoscaler (VPA) | Requests and limits per pod (recommendations, or automatic with restarts) |
| Nodes | **Cluster Autoscaler**, **Karpenter** (AWS and others) | Number and type of nodes |
| Manual / scheduled | `kubectl scale`, scheduled scaling | Known events (sales, month-end) |

## Horizontal Pod Autoscaler

The HPA controller (in `autoscaling/v2`) periodically (every 15 s by default) reads metrics and computes:

```
desiredReplicas = ceil( currentReplicas × currentMetricValue / targetMetricValue )
```

For CPU, utilisation is measured **relative to the pod's CPU request**: a target of 70% with a request of 1 CPU means scale so that average usage is about 0.7 CPU per pod. That's why requests must be realistic for HPA to work.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: payments }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: payments }
  minReplicas: 6                    # floor sized for AZ failure and traffic baseline
  maxReplicas: 30                   # ceiling respecting DB connection budget
  metrics:
    - type: Resource
      resource: { name: cpu, target: { type: Utilization, averageUtilization: 65 } }
    - type: Pods
      pods:
        metric: { name: http_server_requests_per_second }     # custom metric via Prometheus adapter
        target: { type: AverageValue, averageValue: "120" }
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies: [{ type: Percent, value: 100, periodSeconds: 30 }]   # can double every 30 s
    scaleDown:
      stabilizationWindowSeconds: 300                                 # default: avoid flapping
      policies: [{ type: Pods, value: 2, periodSeconds: 60 }]
```

Details:

- With multiple metrics, the HPA computes desired replicas for each and takes the **maximum**.
- Pods that aren't ready, or are starting, are treated conservatively in CPU calculations (to avoid scaling on startup CPU spikes).
- A tolerance (10% by default) avoids small oscillations.
- `behavior` controls scaling speed. Scale up fast, scale down slowly.
- Metric sources: resource metrics (CPU, memory via metrics-server), **custom metrics** (per-pod application metrics, via an adapter such as the Prometheus Adapter), **external metrics** (queue length, Kafka lag).

### Choosing the scaling signal

| Signal | Good for | Pitfalls |
|---|---|---|
| CPU utilisation | CPU-bound services | JVM CPU spikes on startup (JIT) and GC. I/O-bound services saturate threads or pools before CPU rises |
| Memory | Rarely a good scaling signal | JVM heap doesn't shrink quickly. Memory usage doesn't track load well |
| **Requests per second per pod** | Request-driven APIs with known per-pod capacity (from load tests) | Needs custom metrics |
| Latency or concurrency (in-flight requests) | Services whose bottleneck isn't CPU | Scaling on latency can amplify problems caused by a slow dependency (adding pods doesn't speed up the DB) |
| **Kafka consumer lag** (KEDA) | Consumers | Can't exceed the partition count. Lag in time is better than raw count |
| Queue depth (SQS, RabbitMQ) | Workers | |

**KEDA** (Kubernetes Event-Driven Autoscaling) adds scalers for Kafka lag, queues, Prometheus queries, cron schedules, and can **scale to zero**. It creates and manages HPAs under the hood.

### Autoscaling limits

- **Scaling isn't instant:** metrics collection, the HPA loop, scheduling, possibly new nodes (minutes), image pulls, JVM startup and warm-up. Spikes faster than this need **headroom** (higher `minReplicas`, over-provisioning) and **load shedding**.
- **Shared bottlenecks:** more pods don't help when the database, a hot partition or a PSP rate limit is the constraint, and they can hurt (more DB connections, see [Connection Pooling](../04-databases/connection-pooling.md)). Set `maxReplicas` with the connection budget in mind.
- **Kafka consumers** can't usefully exceed the partition count.

## Cluster autoscaling

- **Cluster Autoscaler** adds nodes when pods are `Pending` due to insufficient resources (based on requests), and removes underused nodes (respecting PDBs).
- **Karpenter** provisions right-sized nodes directly from pending pods' requirements, often faster and more flexibly (instance types, spot vs on-demand).
- Node provisioning takes minutes. For critical services, keep spare capacity (low-priority placeholder pods that get preempted).

## Rolling updates

A Deployment's default strategy is **RollingUpdate**: it creates a new ReplicaSet for the new pod template and gradually shifts replicas from the old one.

| Parameter | Default | Meaning |
|---|---|---|
| `maxSurge` | 25% | Extra pods allowed **above** desired replicas during the update |
| `maxUnavailable` | 25% | Pods allowed to be **unavailable** below desired replicas |
| `minReadySeconds` | 0 | How long a new pod must be ready before it counts as available |
| `progressDeadlineSeconds` | 600 | After this without progress, the rollout is marked failed (`ProgressDeadlineExceeded`). It doesn't roll back automatically |
| `revisionHistoryLimit` | 10 | Old ReplicaSets kept for rollback |

```mermaid
sequenceDiagram
    participant D as Deployment controller
    participant Old as ReplicaSet v1 (6 pods)
    participant New as ReplicaSet v2
    Note over D: replicas 6, maxSurge 25% (2), maxUnavailable 0
    D->>New: scale to 2 (total 8)
    New-->>D: 2 pods Ready (readiness probe passed, minReadySeconds elapsed)
    D->>Old: scale to 4
    D->>New: scale to 4
    New-->>D: Ready
    D->>Old: scale to 2
    D->>New: scale to 6
    New-->>D: Ready
    D->>Old: scale to 0 (kept for rollback)
```

- **Readiness gates the rollout:** new pods must pass readiness before old ones are removed. A new version that never becomes ready stalls the rollout instead of taking the service down (as long as `maxUnavailable` keeps old pods).
- `maxUnavailable: 0` with `maxSurge > 0` keeps full capacity during deploys (needs spare cluster capacity).
- The **Recreate** strategy kills all old pods before creating new ones (downtime). It's used only when two versions can't run concurrently.
- Commands: `kubectl rollout status`, `rollout history`, `rollout undo` (back to the previous ReplicaSet), `rollout pause/resume`.
- During a rolling update **both versions serve traffic simultaneously**, so APIs, events and database schemas must be backward- and forward-compatible (expand/contract migrations, see [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)).

## Graceful termination: zero-downtime in detail

When a pod is deleted (rollout, scale-down, node drain):

```mermaid
sequenceDiagram
    participant API as API server
    participant K as kubelet
    participant EP as EndpointSlice controller / kube-proxy / LB
    participant App as Spring Boot app
    API->>API: pod marked Terminating (deletionTimestamp)
    par in parallel
        API->>EP: remove pod from endpoints (propagates over seconds)
    and
        API->>K: kill pod
        K->>App: run preStop hook (e.g. sleep 10 s)
        K->>App: SIGTERM
        App->>App: readiness → REFUSING_TRAFFIC, stop accepting new requests,<br/>finish in-flight requests, stop Kafka consumers & commit offsets,<br/>flush producers, close pools
        App-->>K: process exits
    end
    Note over K: if still running after terminationGracePeriodSeconds (30 s default): SIGKILL
```

The classic race: endpoint removal and SIGTERM happen **concurrently**. kube-proxy rules, ingress controllers and cloud load balancers may keep sending new requests to the pod for a few seconds after SIGTERM. If the app stops accepting connections immediately, those requests fail with 502/503.

Zero-downtime recipe:

1. **`preStop` delay** (5–15 s) so traffic stops arriving before shutdown begins.
2. **Spring Boot graceful shutdown** (`server.shutdown=graceful`, default since Boot 3.4) with `spring.lifecycle.timeout-per-shutdown-phase` (default 30 s): stop accepting new requests and wait for in-flight ones.
3. **`terminationGracePeriodSeconds` ≥ preStop + shutdown timeout + margin** (for example 10 + 30 + 5 = 45 s).
4. **Readiness probes** that reflect startup completion, so new pods get traffic only when ready.
5. **Load balancer deregistration delay / connection draining** aligned with the above (for example AWS target group deregistration delay).
6. **Clients retry** idempotent requests on connection errors (see [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)).
7. **Exec-form entrypoint** so SIGTERM reaches the JVM (see [Docker](docker.md)).

### Kafka consumers during rollouts

- On SIGTERM, Spring Kafka stops listener containers: finishes current records, commits offsets and leaves the group, triggering a rebalance.
- Each pod restart causes rebalances. Mitigate with the **cooperative sticky assignor** or the KIP-848 protocol, and **static membership** (`group.instance.id` from a stable pod identity, such as a StatefulSet ordinal) so a restarted pod reclaims its partitions without a rebalance (see [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md)).
- Ensure shutdown fits in the grace period, otherwise SIGKILL causes redelivery (duplicates), so idempotent processing is still required.

## Availability during maintenance

- **PodDisruptionBudgets** stop node drains and autoscaler scale-downs from evicting too many replicas at once.
- **Topology spread constraints** across zones and nodes prevent one failure or drain from taking out most replicas.
- Enough **replicas** that losing one zone still meets capacity (see [Fault Tolerance](../07-distributed-systems/fault-tolerance.md)).

## Real-world backend examples

- **Payments API:** HPA on CPU (65% of request) plus requests per second per pod. `minReplicas` 6 across three zones, `maxReplicas` 30 limited by DB connections through PgBouncer. Rolling update `maxSurge: 25%`, `maxUnavailable: 0`, `preStop` 10 s, graceful shutdown 30 s, grace period 45 s.
- **Ledger consumers:** KEDA scaling on consumer lag between 3 and 24 replicas (24 partitions), static membership via StatefulSet ordinals, cooperative rebalancing.
- **Flash sale:** pre-scaled `minReplicas` to 20 the hour before (scheduled scaling), with Karpenter capacity and load shedding as a safety net.
- **Incident:** every deploy produced roughly 200 502 errors. The cause was missing `preStop` and shell-form entrypoint (no SIGTERM), so pods were removed while endpoints still pointed to them. Fixed with the recipe above.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| 502/503 during every deploy | Endpoint-removal race, no graceful shutdown | `preStop` delay, graceful shutdown, grace period |
| Rollout stuck | New pods never ready (bad config, failing probe, insufficient capacity for surge) | `rollout status`, `describe`, roll back. Cluster capacity |
| HPA flapping | Noisy metric, short scale-down window | Stabilisation windows, better metrics |
| HPA not scaling | Missing requests (CPU utilisation undefined), metrics-server or adapter missing | Set requests, check `kubectl describe hpa` |
| Scale-out doesn't help latency | Shared bottleneck (DB, partition) | Fix the bottleneck. Cap `maxReplicas` |
| Duplicate Kafka processing on deploys | SIGKILL before commit, rebalances | Grace period, static membership, idempotency |
| Old and new versions incompatible during rollout | Breaking API, event or schema change | Expand/contract, versioned contracts |

## Common mistakes and misconceptions

- **"HPA on CPU works for every service."** Not for I/O-bound JVM services.
- **No requests set**, so the HPA can't compute utilisation and the scheduler can't place pods well.
- **Assuming rolling updates are zero-downtime by default.** They need readiness, `preStop` and graceful shutdown.
- **Grace period shorter than the shutdown work.**
- **Unlimited `maxReplicas`** overwhelming the database.
- **Forgetting both versions run at once during a rollout.**

## Interview questions

<details>
<summary>1. How does the Horizontal Pod Autoscaler work?</summary>

Every 15 seconds by default, the HPA controller reads the configured metrics (CPU or memory utilisation relative to requests, custom per-pod metrics, or external metrics) and computes desired replicas as `ceil(current × currentValue / target)`, taking the maximum across metrics, within min and max bounds. Behaviour policies and stabilisation windows (5 minutes for scale-down by default) control speed and prevent flapping. It needs realistic resource requests and a metrics pipeline.
</details>

<details>
<summary>2. Why can CPU-based autoscaling be a poor fit for Java services?</summary>

Many Java services are I/O-bound: they saturate threads, connection pools or downstream capacity before CPU rises, so the HPA doesn't scale when needed. JVM startup (JIT, class loading) and GC create CPU spikes unrelated to load, which can trigger unnecessary scaling. Requests per second, in-flight requests, or queue and lag metrics are often better signals, alongside headroom for startup time.
</details>

<details>
<summary>3. Explain maxSurge and maxUnavailable.</summary>

During a rolling update, `maxSurge` is how many pods above the desired count may be created (for new versions), and `maxUnavailable` is how many may be unavailable below it. With 10 replicas, surge 25% and unavailable 0, Kubernetes adds up to 3 new pods, waits until they're ready, then removes old ones, never dropping below 10 available, at the cost of temporary extra capacity.
</details>

<details>
<summary>4. How do you achieve zero-downtime deployments on Kubernetes?</summary>

Readiness probes so only ready pods get traffic and rollouts wait for them. `maxUnavailable: 0` with surge capacity. A `preStop` delay so endpoints and load balancers stop routing before shutdown. Spring Boot graceful shutdown to finish in-flight requests. `terminationGracePeriodSeconds` longer than preStop plus shutdown time. An exec-form entrypoint so the JVM receives SIGTERM. Aligned load balancer deregistration delays. Backward-compatible APIs and schemas because both versions run concurrently. Client retries for idempotent requests.
</details>

<details>
<summary>5. What happens to Kafka consumers during a rolling deploy, and how do you minimise disruption?</summary>

Each terminating pod stops its consumers, commits offsets and leaves the group, and each new pod joins, triggering rebalances. Eager rebalancing pauses the whole group each time. Use cooperative sticky assignment or the KIP-848 protocol, static membership with stable instance ids so restarts reclaim partitions without rebalancing, enough grace period to commit cleanly, and idempotent processing for the redeliveries that still happen.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: During a traffic spike, the HPA scaled from 6 to 30 pods, and the database fell over.</summary>

Every new pod opened its full connection pool, pushing the database past its connection limit and CPU capacity, while the real bottleneck was the database itself. Cap `maxReplicas` according to the connection budget, introduce PgBouncer or RDS Proxy, size per-pod pools smaller, and address the database bottleneck (queries, caching, read replicas). Add load shedding so excess traffic is rejected rather than amplified.
</details>

<details>
<summary>Scenario B: A rollout of a new version got stuck at 2 of 6 new pods, and the old pods are still serving.</summary>

That's the safety mechanism working: new pods aren't becoming ready (failing readiness probe, crash loop, missing secret or config, insufficient node capacity for the surge, or long startup beyond the probe budget). Inspect `kubectl rollout status`, `describe pod` events and logs. Roll back with `kubectl rollout undo` if needed. After `progressDeadlineSeconds` the rollout is marked failed, so alert on that.
</details>

## What an SDE-2 should know

- HPA formula, metric types, behaviour tuning, and picking the right signal. KEDA for event-driven scaling.
- Cluster Autoscaler and Karpenter, and autoscaling's latency and shared-bottleneck limits.
- Rolling update mechanics and parameters, rollback commands, version coexistence.
- The graceful termination sequence, the endpoint race, and the zero-downtime recipe.
- Kafka consumers during rollouts, PDBs and topology spread.

## Quick revision summary

- HPA: `desired = ceil(current × current/target)`, CPU relative to requests, max across metrics, scale-down stabilisation 300 s.
- Prefer RPS, concurrency or lag (KEDA) for I/O-bound JVM services. Cap `maxReplicas` by shared limits.
- Rolling update: `maxSurge` 25%, `maxUnavailable` 25% by default. Readiness gates progress. `rollout undo`.
- Termination: endpoint removal ∥ preStop → SIGTERM → graceful shutdown → SIGKILL at the grace period (30 s).
- Zero downtime: readiness + `preStop` sleep + graceful shutdown + longer grace period + exec entrypoint + compatible versions.
- Kafka: cooperative/KIP-848, static membership, idempotency.

## Sources

- Kubernetes documentation, Horizontal Pod Autoscaling (algorithm, behaviour): https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/
- Kubernetes documentation, HPA walkthrough: https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale-walkthrough/
- Kubernetes documentation, Deployments (rolling update, rollback, progress deadline): https://kubernetes.io/docs/concepts/workloads/controllers/deployment/
- Kubernetes documentation, Pod termination: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination
- Kubernetes documentation, Container lifecycle hooks: https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/
- Kubernetes Cluster Autoscaler: https://github.com/kubernetes/autoscaler/tree/master/cluster-autoscaler
- Karpenter documentation: https://karpenter.sh/docs/
- KEDA documentation (Kafka scaler): https://keda.sh/docs/latest/scalers/apache-kafka/
- Vertical Pod Autoscaler: https://github.com/kubernetes/autoscaler/tree/master/vertical-pod-autoscaler
- Spring Boot reference, Graceful shutdown: https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html
- Spring Boot reference, Kubernetes container lifecycle (preStop): https://docs.spring.io/spring-boot/how-to/deployment/cloud.html#howto.deployment.cloud.kubernetes.container-lifecycle
