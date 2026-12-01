# Pods, Deployments, Services and Ingress

**Priority: Should know.** These are the objects you write every day as a backend engineer on Kubernetes. You should know what a Pod really is (and why you don't create them directly), how Deployments manage ReplicaSets, when to use StatefulSets, DaemonSets, Jobs and CronJobs, how Services and DNS route traffic, and how Ingress and the Gateway API expose HTTP. Cluster internals are in [Kubernetes Architecture](k8s-architecture.md), configuration and probes in [ConfigMaps, Secrets and Probes](k8s-config-probes.md), and rollouts in [Scaling and Rolling Deployments](k8s-scaling-rollouts.md).

## Pods

A **Pod** is the smallest deployable unit: one or more containers that are **scheduled together on the same node** and share:

- A **network namespace**: one IP, shared ports, containers talk over `localhost`.
- **Volumes** declared in the pod.
- A lifecycle: pods are created, run, and are replaced, never "moved" or restarted in place on another node.

```mermaid
flowchart LR
    subgraph Pod payments-7f9c (IP 10.2.3.14)
      I[init container: wait-for-migrations] -.runs first.-> A[app container: payments :8080]
      S[sidecar: log shipper / mesh proxy] --- A
      V[(shared volume)] --- A & S
    end
```

| Container type | Purpose |
|---|---|
| **App container** | Your service |
| **Init containers** | Run to completion, in order, **before** app containers start: schema checks, fetching config, waiting for dependencies |
| **Sidecar containers** | Run alongside the app: service mesh proxies, log or metrics agents. Kubernetes added **native sidecars** (init containers with `restartPolicy: Always`, which start before and stop after the app containers): beta and on by default in 1.29, GA in 1.33. **Verify** for your cluster version |
| Ephemeral containers | Added to a running pod for debugging (`kubectl debug`) |

Pods are **ephemeral and disposable**: a node failure or eviction deletes them, and nothing recreates a bare pod. That's why you use controllers (Deployment, StatefulSet, Job) instead of creating pods directly.

### Pod lifecycle and restart policy

Phases: `Pending` (scheduling or pulling images) → `Running` → `Succeeded` / `Failed`. Container states: `Waiting` (`ContainerCreating`, `ImagePullBackOff`, `CrashLoopBackOff`), `Running`, `Terminated` (with exit code and reason such as `OOMKilled`).

`restartPolicy`: `Always` (Deployments), `OnFailure` or `Never` (Jobs). Restarts back off exponentially (up to 5 minutes), which shows as **`CrashLoopBackOff`**.

## Labels and selectors

Labels (`app: payments`, `tier: api`, `version: v1.4.2`) are key-value pairs on objects. **Selectors** are how controllers and Services find their pods. Mismatched labels are a classic reason a Service has no endpoints. Recommended labels: `app.kubernetes.io/name`, `/instance`, `/version`, `/component`, `/part-of`.

## Workload controllers

| Controller | Manages | Identity and storage | Use for |
|---|---|---|---|
| **Deployment** | ReplicaSets → interchangeable pods | Random pod names, no stable storage | **Stateless services** (APIs, consumers) |
| ReplicaSet | N identical pods | | Managed by Deployments. Rarely used directly |
| **StatefulSet** | Pods with **stable names** (`kafka-0`, `kafka-1`), **ordered** start, stop and rollout, and a **PVC per pod** via `volumeClaimTemplates` | Stable network identity via a headless Service (`kafka-0.kafka-headless`) and stable storage | Databases, Kafka, ZooKeeper/etcd, anything needing identity |
| **DaemonSet** | One pod per (selected) node | | Node agents: log collectors, metrics exporters, CNI, security agents |
| **Job** | Pods that run to completion (with retries `backoffLimit`, parallelism, `activeDeadlineSeconds`) | | Migrations, one-off batch processing |
| **CronJob** | Jobs on a schedule | `concurrencyPolicy` (`Forbid`, `Replace`, `Allow`), `startingDeadlineSeconds` | Reconciliation, cleanup, reports |

### Deployment example

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payments
  labels: { app.kubernetes.io/name: payments }
spec:
  replicas: 6
  revisionHistoryLimit: 10
  selector:
    matchLabels: { app.kubernetes.io/name: payments }
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxSurge: 25%, maxUnavailable: 0 }    # never drop below desired capacity
  template:
    metadata:
      labels: { app.kubernetes.io/name: payments, app.kubernetes.io/version: "1.4.2" }
    spec:
      serviceAccountName: payments
      terminationGracePeriodSeconds: 45
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway
          labelSelector: { matchLabels: { app.kubernetes.io/name: payments } }
      securityContext:
        runAsNonRoot: true
        seccompProfile: { type: RuntimeDefault }
      containers:
        - name: app
          image: registry.example.com/payments@sha256:4f1c...     # deploy by digest
          ports: [{ name: http, containerPort: 8080 }]
          resources:
            requests: { cpu: "1", memory: "1Gi" }
            limits:   { memory: "1Gi" }                             # CPU limit omitted deliberately (see probes chapter)
          env:
            - { name: JAVA_TOOL_OPTIONS, value: "-XX:MaxRAMPercentage=70" }
          envFrom:
            - configMapRef: { name: payments-config }
          readinessProbe: { httpGet: { path: /actuator/health/readiness, port: http }, periodSeconds: 5 }
          livenessProbe:  { httpGet: { path: /actuator/health/liveness,  port: http }, periodSeconds: 10 }
          startupProbe:   { httpGet: { path: /actuator/health/liveness,  port: http }, periodSeconds: 5, failureThreshold: 30 }
          lifecycle:
            preStop: { sleep: { seconds: 10 } }     # let endpoints and load balancers deregister first
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: { drop: ["ALL"] }
```

The `preStop.sleep` action is a native sleep handler (Kubernetes 1.30+ beta, enabled by default). On older clusters use `exec: { command: ["sh", "-c", "sleep 10"] }` (which needs a shell in the image). **Verify** for your version. Graceful shutdown is covered in [Scaling and Rolling Deployments](k8s-scaling-rollouts.md).

## Services

Pods come and go with new IPs. A **Service** gives a stable virtual IP and DNS name in front of the **ready** pods matching its selector.

```mermaid
flowchart LR
    C[Client pod] -->|payments.prod.svc.cluster.local:80| SVC[Service payments<br/>ClusterIP 10.96.12.7]
    SVC -->|EndpointSlice: ready pods only| P1[Pod 10.2.3.14:8080]
    SVC --> P2[Pod 10.2.5.9:8080]
    SVC --> P3[Pod 10.2.7.21:8080]
```

| Type | Exposes | Notes |
|---|---|---|
| **ClusterIP** (default) | A virtual IP inside the cluster | Service-to-service traffic |
| **Headless** (`clusterIP: None`) | DNS returns pod IPs directly | Client-side balancing (gRPC), StatefulSet per-pod DNS |
| **NodePort** | A port (30000–32767) on every node | Rarely used directly. A building block for external load balancers |
| **LoadBalancer** | A cloud load balancer (via cloud-controller-manager) | External L4 exposure. One LB per Service can be costly |
| **ExternalName** | DNS CNAME to an external name | Aliasing external dependencies |

Mechanics:

- The **EndpointSlice** controller tracks ready pod IPs for each Service. **Readiness probes** decide membership, so a pod failing readiness stops receiving Service traffic without being restarted.
- **kube-proxy** (or eBPF) load-balances **connections** to endpoints, typically randomly or round robin per connection. Long-lived HTTP/2 or gRPC connections stick to one pod (see [HTTP versions](../01-fundamentals/http-versions.md), [Load Balancing](../07-distributed-systems/discovery-load-balancing.md)).
- DNS: `payments` (same namespace), `payments.prod`, or `payments.prod.svc.cluster.local`.
- `sessionAffinity: ClientIP` exists but is rarely appropriate.
- `internalTrafficPolicy` / `externalTrafficPolicy: Local` keeps traffic on the node to preserve client IPs or reduce hops, at the cost of balance.

## Ingress and Gateway API

**Ingress** is an API object describing HTTP(S) routing from outside the cluster to Services: hosts, paths, TLS. An **Ingress controller** (NGINX, Traefik, HAProxy, cloud load balancer controllers such as the AWS Load Balancer Controller) implements it.

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: api
  annotations:
    # controller-specific settings (timeouts, body size, rate limits) live in annotations
spec:
  ingressClassName: nginx
  tls:
    - hosts: [api.example.com]
      secretName: api-tls            # certificate, often managed by cert-manager
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /v1/payments
            pathType: Prefix
            backend: { service: { name: payments, port: { number: 80 } } }
          - path: /v1/merchants
            pathType: Prefix
            backend: { service: { name: merchants, port: { number: 80 } } }
```

Limits of Ingress: only basic HTTP host and path routing is standardised, and everything else (timeouts, rewrites, canary weights, header matching) is controller-specific annotations.

The **Gateway API** (`gateway.networking.k8s.io`, v1.0 GA in October 2023) is the successor: role-oriented resources (`GatewayClass` for infrastructure providers, `Gateway` for cluster operators, `HTTPRoute`/`GRPCRoute`/`TCPRoute` for application teams), with standard support for header matching, traffic splitting (canaries) and cross-namespace routing. New platforms increasingly adopt it.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: payments }
spec:
  parentRefs: [{ name: public-gateway, namespace: infra }]
  hostnames: [api.example.com]
  rules:
    - matches: [{ path: { type: PathPrefix, value: /v1/payments } }]
      backendRefs:
        - { name: payments-stable, port: 80, weight: 90 }
        - { name: payments-canary, port: 80, weight: 10 }     # canary traffic split
```

## Other useful objects

| Object | Purpose |
|---|---|
| **PodDisruptionBudget (PDB)** | Limits voluntary disruptions (node drains, upgrades): "at least 4 payments pods available" |
| **HorizontalPodAutoscaler** | Scales replicas from metrics (see [Scaling](k8s-scaling-rollouts.md)) |
| **NetworkPolicy** | Restricts pod-to-pod traffic (see [Architecture](k8s-architecture.md)) |
| **ResourceQuota / LimitRange** | Namespace-level limits and default requests |
| **ServiceAccount** | Pod identity for RBAC and cloud IAM |
| **PriorityClass** | Scheduling priority and preemption |

## Real-world backend examples

- **Payments API:** Deployment with 6 replicas spread across zones, `maxUnavailable: 0`, readiness-gated ClusterIP Service, HTTPRoute from the public Gateway, PDB `minAvailable: 4`.
- **Ledger Kafka consumer:** Deployment without a Service (no inbound traffic), replicas ≤ partitions, graceful shutdown to commit offsets.
- **Nightly settlement:** CronJob with `concurrencyPolicy: Forbid`, `backoffLimit: 2`, an idempotent job, and alerts on failure.
- **Database migrations:** a Job (or init container) running Flyway before the new version rolls out, with backward-compatible migrations (see [Deployment Strategies](../11-observability-cicd/deployment-strategies.md)).
- **gRPC fraud service:** headless Service with client-side round robin, or mesh L7 balancing.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| Service has no endpoints | Selector doesn't match pod labels, or pods aren't ready | Check labels, readiness |
| `CrashLoopBackOff` | App exits on startup (config error, missing secret, failing dependency), or liveness kills it | `kubectl logs --previous`, `describe`, fix config, use startup probes |
| `ImagePullBackOff` | Wrong image or tag, registry auth | Check image and pull secrets |
| `Pending` | No node fits requests, affinity or taints | `describe pod` events, capacity |
| One pod gets most traffic | Long-lived connections through ClusterIP | L7 balancing or client-side |
| CronJob runs twice or overlaps | `concurrencyPolicy: Allow`, missed schedules | `Forbid`, idempotent jobs |
| Cluster upgrade takes all replicas down | No PDB, all replicas on one node | PDB, topology spread |

## Common mistakes and misconceptions

- **Creating bare pods** instead of Deployments.
- **Putting multiple unrelated services in one pod.** Pods are for tightly coupled containers.
- **StatefulSets for stateless apps** (slower ordered rollouts for no benefit).
- **One LoadBalancer Service per microservice** instead of a shared ingress or gateway.
- **Relying on controller-specific annotations** without knowing they're non-portable.
- **No PDBs or topology spread** for critical services.

## Interview questions

<details>
<summary>1. What is a Pod and why not just a container?</summary>

A Pod is a group of one or more containers scheduled together on one node, sharing a network namespace (one IP, localhost communication) and volumes. It lets tightly coupled helpers (init containers, sidecars such as proxies or log shippers) run alongside the main container with shared resources. Pods are ephemeral: controllers like Deployments recreate them elsewhere when they die.
</details>

<details>
<summary>2. Deployment vs StatefulSet vs DaemonSet?</summary>

A Deployment manages interchangeable, stateless replicas through ReplicaSets with rolling updates. A StatefulSet gives each pod a stable name and DNS identity, ordered startup and updates, and its own persistent volume, for databases and brokers. A DaemonSet runs one pod per node for node-level agents like log collectors or monitoring.
</details>

<details>
<summary>3. How does a Service route traffic to pods?</summary>

A Service selects pods by labels. The EndpointSlice controller maintains the list of IPs of **ready** matching pods. Cluster DNS maps the Service name to its ClusterIP, and kube-proxy (iptables or IPVS) or an eBPF dataplane on each node forwards connections for that IP to one of the endpoints. Readiness probes control membership, so unready pods get no traffic.
</details>

<details>
<summary>4. Ingress vs Gateway API?</summary>

Ingress is the older API for HTTP host and path routing to Services, implemented by an Ingress controller, with most features (timeouts, canaries, header routing) in controller-specific annotations. The Gateway API (GA since 2023) separates roles (GatewayClass, Gateway, routes), standardises richer routing such as header matching and weighted traffic splitting, supports more protocols, and allows safer cross-namespace delegation. It's the recommended direction for new setups.
</details>

<details>
<summary>5. What is a PodDisruptionBudget?</summary>

A policy limiting how many pods of an application can be voluntarily disrupted at once (node drains, cluster upgrades, autoscaler scale-down), expressed as `minAvailable` or `maxUnavailable`. Eviction requests that would violate it are refused, protecting availability during maintenance. It doesn't protect against involuntary failures such as node crashes.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After a deploy, the payments Service returns 503s, and kubectl shows the pods Running but the Service has no endpoints.</summary>

Either the new pod template's labels no longer match the Service selector, or the pods never become ready (readiness probe failing: wrong path or port, dependency check failing, slow startup). Check `kubectl get endpointslices`, compare labels and selector, and inspect readiness probe results in `describe pod` events. Roll back if needed.
</details>

<details>
<summary>Scenario B: How would you run a nightly reconciliation job reliably on Kubernetes?</summary>

A CronJob with `concurrencyPolicy: Forbid`, a sensible `startingDeadlineSeconds`, `backoffLimit` for retries and `activeDeadlineSeconds` to cap runtime. The job logic is idempotent and checkpointed (so retries and partial runs are safe), it emits metrics and a last-success timestamp with alerts for missed or failed runs, and it has resource requests suited to the work.
</details>

## What an SDE-2 should know

- Pod semantics, init and sidecar containers, lifecycle states, restart behaviour.
- Labels and selectors.
- Deployment, StatefulSet, DaemonSet, Job and CronJob, and when to use each.
- A production-grade Deployment manifest (resources, probes, spread, security context, graceful termination).
- Service types, EndpointSlices, DNS, readiness-driven routing, connection-level balancing.
- Ingress vs Gateway API, PDBs and related objects.

## Quick revision summary

- Pod = co-scheduled containers sharing IP and volumes. Ephemeral. Use controllers.
- Deployment (stateless), StatefulSet (identity + PVC per pod), DaemonSet (per node), Job/CronJob (batch).
- Service = stable VIP + DNS → ready pods via EndpointSlices. ClusterIP, headless, NodePort, LoadBalancer.
- kube-proxy balances connections, so gRPC needs L7 or client-side balancing.
- Ingress = basic HTTP routing + annotations. Gateway API = role-based, richer, standard traffic splitting.
- PDBs and topology spread for availability during maintenance.

## Sources

- Kubernetes documentation, Pods: https://kubernetes.io/docs/concepts/workloads/pods/
- Kubernetes documentation, Init containers: https://kubernetes.io/docs/concepts/workloads/pods/init-containers/
- Kubernetes documentation, Sidecar containers: https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/
- Kubernetes documentation, Pod lifecycle: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/
- Kubernetes documentation, Deployments: https://kubernetes.io/docs/concepts/workloads/controllers/deployment/
- Kubernetes documentation, StatefulSets: https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/
- Kubernetes documentation, DaemonSet: https://kubernetes.io/docs/concepts/workloads/controllers/daemonset/
- Kubernetes documentation, Jobs and CronJobs: https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/
- Kubernetes documentation, Services: https://kubernetes.io/docs/concepts/services-networking/service/
- Kubernetes documentation, Ingress: https://kubernetes.io/docs/concepts/services-networking/ingress/
- Gateway API documentation: https://gateway-api.sigs.k8s.io/
- Kubernetes documentation, Pod disruption budgets: https://kubernetes.io/docs/tasks/run-application/configure-pdb/
- Kubernetes documentation, Container lifecycle hooks (sleep action): https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/
