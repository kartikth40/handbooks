# ConfigMaps, Secrets, Probes and JVM in Containers

**Priority: Should know.** These settings decide whether a Java service is stable on Kubernetes: how configuration and secrets reach the app, how probes avoid both sending traffic to unready pods and restart storms, and how requests and limits interact with the JVM (throttling, OOMKilled, QoS). Container fundamentals are in [Containers vs Virtual Machines](containers-vs-vms.md).

## ConfigMaps

A **ConfigMap** holds non-sensitive configuration as key-value pairs or files.

```yaml
apiVersion: v1
kind: ConfigMap
metadata: { name: payments-config }
data:
  SPRING_PROFILES_ACTIVE: "prod"
  PSP_READ_TIMEOUT: "3s"
  application.yaml: |
    payments:
      max-refund-ratio: 1.0
```

Consumption options:

| Method | Updates on change? | Notes |
|---|---|---|
| Environment variables (`env`, `envFrom`) | **No**: values are fixed at container start. A restart (rollout) is needed | Simplest. Maps naturally to Spring Boot relaxed binding (`PSP_READ_TIMEOUT` → `psp.read-timeout`) |
| Mounted as files (volume) | **Yes, eventually** (kubelet sync, typically within a minute). Not for `subPath` mounts | The app must re-read files (Spring Cloud Kubernetes reload, or a restart) |
| Read via the Kubernetes API | Yes | Spring Cloud Kubernetes Config. Needs RBAC permissions |

Practices:

- Treat config changes like code: version them (GitOps), and **trigger a rollout** when they change (for example by including a hash of the ConfigMap in a pod template annotation, which Helm and Kustomize support). That keeps config changes visible and rollback-able.
- `immutable: true` ConfigMaps and Secrets protect against accidental edits and reduce API server load. Changes then create new objects.
- Size limit is 1 MiB per object (etcd). ConfigMaps aren't for large files.

## Secrets

A **Secret** holds sensitive data (passwords, API keys, TLS certificates). Important facts:

- Values are **base64-encoded, not encrypted**. Anyone with `get` access to Secrets in the namespace can read them.
- Stored in etcd **unencrypted by default** unless the cluster enables **encryption at rest** (an `EncryptionConfiguration` with a KMS provider). Managed services usually offer KMS envelope encryption. Enable it.
- Restrict access with RBAC (few principals can read Secrets), and avoid exposing Secrets in logs, `kubectl describe` output or environment dumps.

Consumption:

| Method | Notes |
|---|---|
| Environment variables | Simple, but visible to anything that can read the process environment (crash dumps, debugging endpoints), and not updated without a restart |
| **Mounted files** (tmpfs) | Preferred. Updated on rotation (eventually). Spring Boot can read them with `spring.config.import=configtree:/etc/secrets/` (each file name becomes a property) |

### External secret management

Most production setups don't store secret values in Git or create Secrets by hand:

| Approach | How |
|---|---|
| **External Secrets Operator** | Syncs values from AWS Secrets Manager, GCP Secret Manager, Azure Key Vault or HashiCorp Vault into Kubernetes Secrets |
| **Secrets Store CSI Driver** | Mounts secrets from the external store directly as files (optionally syncing to Secrets) |
| **Vault Agent Injector** / Vault sidecar | Injects secrets into pods, supports dynamic, short-lived credentials (database users created per pod) |
| **Sealed Secrets** / SOPS | Encrypted secrets stored in Git, decrypted in the cluster |
| Cloud workload identity | The pod's service account maps to a cloud IAM role, so the app fetches secrets (or calls KMS) directly without static credentials |

For a payments platform: secrets in a central manager with rotation, short-lived database credentials where possible, KMS encryption at rest, least-privilege RBAC, and audit logs of secret access.

## Probes

The kubelet runs three kinds of probes per container:

| Probe | Question | On failure | Typical endpoint |
|---|---|---|---|
| **Startup** | Has the app finished starting? | Other probes are disabled until it succeeds. If it fails `failureThreshold` times, the container is killed and restarted | Same as liveness, with a generous budget |
| **Readiness** | Should this pod receive traffic **now**? | Pod is **removed from Service endpoints** (not restarted). Re-added when it passes again | `/actuator/health/readiness` |
| **Liveness** | Is the app broken beyond self-recovery? | Container is **restarted** | `/actuator/health/liveness` |

Probe mechanisms: `httpGet`, `tcpSocket`, `exec`, `grpc`. Parameters (defaults): `initialDelaySeconds` (0), `periodSeconds` (10), `timeoutSeconds` (1), `failureThreshold` (3), `successThreshold` (1).

```yaml
startupProbe:
  httpGet: { path: /actuator/health/liveness, port: 8080 }
  periodSeconds: 5
  failureThreshold: 30          # up to 150 s to start (JIT, migrations checks, cache warm-up)
readinessProbe:
  httpGet: { path: /actuator/health/readiness, port: 8080 }
  periodSeconds: 5
  timeoutSeconds: 2
  failureThreshold: 3
livenessProbe:
  httpGet: { path: /actuator/health/liveness, port: 8080 }
  periodSeconds: 10
  timeoutSeconds: 2
  failureThreshold: 3           # ~30 s of consecutive failures before restart
```

### Spring Boot integration

- Spring Boot exposes **availability states**: `LivenessState` (`CORRECT` / `BROKEN`) and `ReadinessState` (`ACCEPTING_TRAFFIC` / `REFUSING_TRAFFIC`).
- Actuator provides `/actuator/health/liveness` and `/actuator/health/readiness` health groups. They're enabled automatically when Boot detects it's running on Kubernetes (or with `management.endpoint.health.probes.enabled=true`).
- Readiness is `REFUSING_TRAFFIC` until the application has started (after runners), and switches to refusing again during graceful shutdown.
- You can include specific checks in the readiness group (`management.endpoint.health.group.readiness.include=readinessState,db`) and publish state changes yourself (`AvailabilityChangeEvent.publish(ctx, ReadinessState.REFUSING_TRAFFIC)`, for example while a critical cache is reloading).

### Probe design rules

| Rule | Why |
|---|---|
| **Liveness must not depend on external systems** (database, Kafka, downstream APIs) | If the DB is down, restarting every pod doesn't help and causes restart storms, cold caches and more load on recovery |
| Readiness can include **critical local dependencies** cautiously | If every pod depends on the same database, all pods go unready together, giving a total outage with 503s from the ingress anyway. Many teams keep readiness shallow too, and handle dependency failures in the app (circuit breakers, fast errors) |
| Use a **startup probe** for slow-starting JVMs | Prevents liveness from killing pods that are still starting, without inflating `initialDelaySeconds` |
| Keep probe endpoints **cheap and fast** | They run every few seconds per pod. Avoid heavy queries |
| Set `timeoutSeconds` above the endpoint's worst latency under load | Timeouts count as failures. A GC pause plus a 1 s timeout causes false failures |
| Serve probes on the management port if you separate it | Keep them independent of request thread pool saturation where possible |

## Resources: requests, limits and QoS

```yaml
resources:
  requests: { cpu: "1",   memory: "1536Mi" }
  limits:   { cpu: "2",   memory: "1536Mi" }
```

| Setting | CPU | Memory |
|---|---|---|
| **Request** | Used by the **scheduler** to place the pod, and as the CPU weight under contention | Used by the scheduler. Pods using more than their request may be evicted first under node memory pressure |
| **Limit** | **Hard cap via CFS quota**: exceeding it causes **throttling** (not killing) | **Hard cap**: exceeding it causes an **OOM kill** (exit 137, `OOMKilled`) |

### QoS classes

| Class | Condition | Eviction priority under node pressure |
|---|---|---|
| **Guaranteed** | Every container has requests = limits for CPU and memory | Last to be evicted |
| **Burstable** | Some requests set, not all equal to limits | Middle |
| **BestEffort** | No requests or limits | First |

### Recommendations for JVM services

- **Memory:** set request = limit (predictable, no overcommit surprises). Size the limit for the **whole process**: heap + metaspace + thread stacks + code cache + direct buffers + GC overhead. Set the heap as a percentage of the limit (`-XX:MaxRAMPercentage=60–75`). Use Native Memory Tracking to measure non-heap usage.
- **CPU:** set a realistic request (sized from measured usage). Whether to set a CPU limit is debated: limits cause throttling and latency spikes for bursty JVM workloads (GC, JIT, request bursts), and many teams omit CPU limits for latency-sensitive services while relying on requests for fair sharing, or set limits generously. Monitor `container_cpu_cfs_throttled_periods_total`.
- **At least 2 CPUs** of request or limit avoids single-CPU JVM ergonomics (Serial GC, tiny common pool). Alternatively set `-XX:ActiveProcessorCount`.
- **Startup CPU:** JVMs need more CPU while starting (JIT, class loading). Kubernetes **in-place pod resize** (alpha 1.27, beta 1.33) may help in the future. **Verify** availability.
- Set `-XX:+ExitOnOutOfMemoryError` so a JVM that hit an `OutOfMemoryError` exits and is restarted, rather than limping along.

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: >-
      -XX:MaxRAMPercentage=70
      -XX:+ExitOnOutOfMemoryError
      -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/dumps
      -Xlog:gc*:stdout:time,uptime,level,tags
```

(Write heap dumps to a mounted volume, and make sure they don't contain data you're not allowed to store, such as card data.)

## Real-world backend examples

- **Payments service:** ConfigMap via `envFrom` with a checksum annotation to roll pods on change. Secrets from AWS Secrets Manager via External Secrets Operator, mounted as files and read with `configtree`. KMS encryption at rest.
- **Probe incident:** liveness included a database check. During a 2-minute DB failover, every pod failed liveness and restarted, and the cold restarts prolonged the outage by 10 minutes. The fix was a liveness check on application state only, and readiness without DB checks.
- **OOMKilled pods:** a 2 GiB limit with `-Xmx2g` left no room for non-heap memory. The fix was `MaxRAMPercentage=70` and NMT measurements to size the limit.
- **Latency spikes:** a CPU limit of 1 with 200 Tomcat threads caused throttling during GC. The fix was a request of 2, no CPU limit, and alerts on throttling.

## Common mistakes and misconceptions

- **"Secrets are encrypted."** They're base64 unless encryption at rest is configured.
- **Expecting env-var config to update without a restart.**
- **Deep liveness checks** causing restart storms.
- **No startup probe** for slow JVMs, so liveness kills them during startup.
- **Memory limit equal to `-Xmx`.**
- **Ignoring CPU throttling.**
- **BestEffort pods in production.**

## Interview questions

<details>
<summary>1. Liveness vs readiness vs startup probes?</summary>

Startup probes indicate the application has finished starting and suspend the other probes until then, so slow starters aren't killed. Readiness says whether the pod should receive traffic now: failing removes it from Service endpoints without restarting. Liveness says whether the container is irrecoverably broken: failing restarts it. Liveness should be shallow and independent of external dependencies.
</details>

<details>
<summary>2. Why shouldn't a liveness probe check the database?</summary>

If the database becomes unavailable, every pod's liveness fails at once and Kubernetes restarts them all. Restarts don't fix the database, discard warm caches and JIT state, and create a thundering herd when it returns, turning a dependency outage into a longer, larger one. Dependency failures should be handled in the application and reflected in metrics and alerts.
</details>

<details>
<summary>3. How are Secrets protected in Kubernetes?</summary>

By default only by base64 encoding and RBAC. Production setups enable etcd encryption at rest with a KMS provider, restrict Secret access via RBAC, mount secrets as files rather than environment variables, and source values from an external secret manager (External Secrets Operator, CSI driver, Vault) with rotation, or avoid static secrets with workload identity.
</details>

<details>
<summary>4. Requests vs limits, and what happens when they're exceeded?</summary>

Requests are what the scheduler reserves on a node and act as CPU weights under contention. Limits are hard caps. Exceeding a CPU limit throttles the container through the CFS quota (latency, not death). Exceeding a memory limit gets the container OOM-killed (exit 137). Requests and limits also determine the QoS class, which decides eviction order under node pressure.
</details>

<details>
<summary>5. How do you size memory for a Java container?</summary>

Measure the total process footprint: heap plus metaspace, thread stacks, code cache, direct buffers and GC structures (Native Memory Tracking helps). Set the memory request equal to the limit at that size plus headroom, and set the heap to a percentage of it (`MaxRAMPercentage` around 60–75), never `-Xmx` equal to the limit. Monitor RSS and OOMKilled events.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A config change to a ConfigMap didn't take effect in running pods.</summary>

The config is consumed as environment variables (fixed at container start), or the file is mounted with `subPath`, which doesn't update, or the app doesn't reload files. Trigger a rollout (checksum annotation or `kubectl rollout restart`), and make config changes part of the deployment pipeline so they're versioned and rollback-able.
</details>

<details>
<summary>Scenario B: Pods restart every few hours with OOMKilled, but heap usage in metrics is only 60%.</summary>

Non-heap memory pushes RSS over the limit: thread stacks (thread leak or many threads), direct buffers (Netty, NIO), metaspace growth, or glibc arena fragmentation. Enable Native Memory Tracking, compare summaries over time, check thread counts and direct buffer metrics, cap direct memory and metaspace, reduce `MaxRAMPercentage`, and size the limit for the real footprint.
</details>

## What an SDE-2 should know

- ConfigMap and Secret consumption methods and update semantics. Rolling pods on config changes.
- Secret security: base64, encryption at rest, RBAC, external secret managers, workload identity.
- The three probes, Spring Boot's availability states and Actuator probe groups, and probe design rules.
- Requests vs limits, throttling vs OOM kill, QoS classes.
- JVM sizing in containers and the CPU limit trade-off.

## Quick revision summary

- ConfigMap: env (static until restart) or files (eventually updated). Roll pods via checksum annotations.
- Secret: base64, not encrypted by default. Enable KMS encryption at rest, RBAC, mount as files, use an external manager.
- Startup (wait for start), readiness (traffic on/off), liveness (restart). Liveness never checks external deps.
- Spring Boot: `/actuator/health/liveness` and `/readiness`, availability states.
- CPU limit → throttling. Memory limit → OOMKilled (137). QoS: Guaranteed > Burstable > BestEffort.
- JVM: memory request = limit, `MaxRAMPercentage` 60–75, ≥ 2 CPUs, watch throttling, `ExitOnOutOfMemoryError`.

## Sources

- Kubernetes documentation, ConfigMaps: https://kubernetes.io/docs/concepts/configuration/configmap/
- Kubernetes documentation, Secrets (and good practices): https://kubernetes.io/docs/concepts/configuration/secret/
- Kubernetes documentation, Encrypting confidential data at rest: https://kubernetes.io/docs/tasks/administer-cluster/encrypt-data/
- Kubernetes documentation, Configure liveness, readiness and startup probes: https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/
- Kubernetes documentation, Resource management for pods and containers: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/
- Kubernetes documentation, Pod quality of service classes: https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/
- Spring Boot reference, Kubernetes probes: https://docs.spring.io/spring-boot/reference/actuator/endpoints.html#actuator.endpoints.kubernetes-probes
- Spring Boot reference, Application availability: https://docs.spring.io/spring-boot/reference/features/spring-application.html#features.spring-application.application-availability
- Spring Boot reference, Configuration trees (`configtree:`): https://docs.spring.io/spring-boot/reference/features/external-config.html#features.external-config.files.configtree
- External Secrets Operator: https://external-secrets.io/
- Secrets Store CSI Driver: https://secrets-store-csi-driver.sigs.k8s.io/
