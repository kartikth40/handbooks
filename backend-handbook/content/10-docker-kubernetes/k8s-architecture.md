# Kubernetes Architecture

**Priority: Should know.** As a backend engineer you should understand what happens when you `kubectl apply` a Deployment: which components act, how scheduling decides placement, how pods get IPs and talk to each other, and why Kubernetes is described as a system of reconciliation loops. Workload objects are in [Pods, Deployments, Services and Ingress](k8s-workloads.md).

## What Kubernetes is

Kubernetes is a **container orchestrator**: you declare the **desired state** (run 6 replicas of payments v1.4.2 with these resources, expose them on this Service), and Kubernetes continuously works to make the **actual state** match it, handling scheduling, restarts, scaling, rollouts, service discovery and storage.

The core idea is **declarative configuration + controllers running reconciliation loops**:

```mermaid
flowchart LR
    D[Desired state<br/>stored in the API server / etcd] --> C{Controller<br/>observe → diff → act}
    A[Actual state<br/>reported by nodes] --> C
    C -->|create / delete / update objects| D
    C -->|kubelet starts or stops containers| A
```

Controllers are **level-triggered**: they compare the full desired and actual state rather than reacting only to events, so missed events or crashes are corrected on the next loop.

## Components

```mermaid
flowchart TB
    subgraph CP[Control plane]
      API[kube-apiserver<br/>REST API, authn/authz, admission, validation]
      ETCD[(etcd<br/>cluster state, Raft)]
      SCH[kube-scheduler<br/>assigns pods to nodes]
      CM[kube-controller-manager<br/>Deployment, ReplicaSet, Node, Job, EndpointSlice... controllers]
      CCM[cloud-controller-manager<br/>load balancers, routes, node lifecycle]
      API <--> ETCD
      SCH --> API
      CM --> API
      CCM --> API
    end
    subgraph N1[Worker node]
      KL[kubelet] --> CR[Container runtime<br/>containerd / CRI-O]
      KP[kube-proxy / eBPF dataplane]
      CR --> P1[Pod] & P2[Pod]
    end
    KL --> API
    KP --> API
    U[kubectl / CI / GitOps] --> API
```

| Component | Role |
|---|---|
| **kube-apiserver** | The only component that talks to etcd. Exposes the REST API. Performs authentication, **authorization (RBAC)**, **admission control** (mutating and validating webhooks, policies), and validation. Everything else is a client of it, using **watches** to receive changes |
| **etcd** | Consistent, highly available key-value store (Raft consensus) holding all cluster state. Back it up. Its health is the cluster's health (see [Consensus](../07-distributed-systems/consensus-time.md)) |
| **kube-scheduler** | Watches for pods without a node and picks one (filtering, then scoring) |
| **kube-controller-manager** | Runs built-in controllers: Deployment, ReplicaSet, StatefulSet, DaemonSet, Job, Node lifecycle, EndpointSlice, ServiceAccount, and more |
| **cloud-controller-manager** | Cloud integrations: provisions load balancers for `LoadBalancer` Services, node addresses, routes |
| **kubelet** (each node) | Ensures the containers described in pods assigned to its node are running and healthy. Runs **probes**, mounts volumes, reports status, enforces resource limits via the runtime |
| **Container runtime** | containerd or CRI-O via the CRI. Pulls images and runs containers |
| **kube-proxy** (each node) | Programs iptables or IPVS rules so Service virtual IPs route to backend pods. Some clusters replace it with eBPF dataplanes (Cilium) |
| **CoreDNS** (add-on) | Cluster DNS for Services and pods |
| **CNI plugin** (add-on) | Pod networking: assigns pod IPs, routes between nodes (Calico, Cilium, AWS VPC CNI, ...) |

Managed services (EKS, GKE, AKS) run the control plane for you. You manage nodes (or use serverless node options) and workloads.

## What happens on `kubectl apply -f deployment.yaml`

```mermaid
sequenceDiagram
    participant U as kubectl
    participant API as API server
    participant E as etcd
    participant DC as Deployment controller
    participant RC as ReplicaSet controller
    participant S as Scheduler
    participant K as kubelet (node-3)
    U->>API: apply Deployment (desired: 3 replicas)
    API->>API: authn, RBAC authz, admission, validation
    API->>E: persist Deployment
    DC->>API: (watch) new Deployment → create ReplicaSet
    RC->>API: (watch) ReplicaSet wants 3 pods → create 3 Pod objects (no node yet)
    S->>API: (watch) unscheduled pods → filter and score nodes → bind pod to node-3
    K->>API: (watch) pod bound to me
    K->>K: pull image, create sandbox (network namespace via CNI), start containers
    K->>K: run startup / readiness / liveness probes
    K->>API: update pod status: Running, Ready
    Note over API: EndpointSlice controller adds the ready pod IP to the Service's endpoints
```

Every step is a controller watching the API and writing back to it. No component calls another directly.

## Scheduling

1. **Filtering:** remove nodes that can't run the pod: insufficient allocatable CPU or memory for the pod's **requests**, `nodeSelector`/node affinity mismatch, **taints** the pod doesn't tolerate, port conflicts, volume topology constraints.
2. **Scoring:** rank the remaining nodes: balanced resource usage, spreading, image locality, affinity preferences.
3. **Binding:** write the chosen node into the pod.

Tools to influence placement:

| Mechanism | Purpose |
|---|---|
| **Resource requests** | The scheduler reserves capacity based on requests (not limits). See [Probes and resources](k8s-config-probes.md) |
| `nodeSelector`, **node affinity** | Run on specific node types (for example compute-optimised nodes, or a PCI-segmented node pool) |
| **Pod anti-affinity** | Don't place replicas of the same service on the same node or zone |
| **Topology spread constraints** | Spread replicas evenly across zones and nodes (`maxSkew`) for availability |
| **Taints and tolerations** | Reserve nodes (dedicated pools, GPU nodes): only pods tolerating the taint can be scheduled there |
| Priority and preemption | Higher-priority pods can evict lower-priority ones when the cluster is full |

Pods stuck in `Pending` usually mean no node fits: insufficient resources, unsatisfiable affinity, taints, or unbound volumes. `kubectl describe pod` shows the scheduler's reasons.

## Networking model

Kubernetes requires:

1. **Every pod gets its own IP address.**
2. **Pods can reach all other pods** across nodes without NAT.
3. Agents on a node can reach pods on that node.

Containers in the same pod share the network namespace, so they talk over `localhost`. The **CNI plugin** implements the model (overlays such as VXLAN, or native cloud routing where pods get VPC IPs).

On top of that:

- **Services** provide stable virtual IPs and DNS names in front of changing pod IPs (see [Pods, Deployments, Services and Ingress](k8s-workloads.md)).
- **CoreDNS** resolves `service.namespace.svc.cluster.local`. Note the `ndots: 5` default and its latency effect for external names (see [DNS and TLS](../01-fundamentals/dns-tls.md)).
- **NetworkPolicies** restrict which pods may talk to which (default is allow-all), enforced by the CNI plugin. In a payments platform, default-deny plus explicit allow rules is a common baseline.

## Storage

| Object | Role |
|---|---|
| Volume (in a pod spec) | Storage attached to a pod: `emptyDir` (scratch, lifetime of the pod), ConfigMap/Secret volumes, projected volumes, persistent volumes |
| **PersistentVolume (PV)** | A piece of storage in the cluster (cloud disk, NFS) |
| **PersistentVolumeClaim (PVC)** | A pod's request for storage (size, access mode). Bound to a PV |
| **StorageClass** | How to provision PVs dynamically (disk type, replication, reclaim policy) |
| **CSI drivers** | Plug-ins implementing storage for each provider |

Stateless services shouldn't need persistent volumes. Stateful systems (databases, Kafka) use StatefulSets with PVCs, but many teams prefer managed databases and brokers over running them in Kubernetes.

## Namespaces, RBAC and service accounts

- **Namespaces** partition a cluster (per team, environment or domain) for naming, quotas (`ResourceQuota`, `LimitRange`), RBAC and network policies. They're not a hard security boundary on their own.
- **RBAC:** `Role`/`ClusterRole` (allowed verbs on resources) bound to users, groups or **service accounts** via `RoleBinding`/`ClusterRoleBinding`. Least privilege: application pods rarely need any Kubernetes API access.
- **Service accounts** give pods an identity. Projected, short-lived tokens can be exchanged for cloud IAM roles (IRSA on EKS, Workload Identity on GKE) so pods access cloud resources without static keys.

## Admission control and policy

Requests to the API server pass through **admission controllers** after authorization: built-in ones (resource quotas, **Pod Security Admission** enforcing the `restricted` or `baseline` Pod Security Standards) and webhooks or policy engines (OPA Gatekeeper, Kyverno) that enforce organisational rules: no privileged containers, images only from trusted registries, required labels, signed images.

## Real-world backend examples

- **Payments cluster:** separate node pools for the PCI-scoped cardholder data environment (taints plus node affinity, strict NetworkPolicies) and general services. Replicas spread across three zones with topology spread constraints. Pod Security Admission `restricted` enforced.
- **Pending pods during a scale-out:** requests were higher than available node capacity, and the cluster autoscaler (or Karpenter) added nodes after a few minutes, which is why critical services keep headroom.
- **Pods accessing S3 or KMS** through service-account-based IAM roles instead of static access keys in Secrets.

## Common mistakes and misconceptions

- **"Kubernetes runs containers directly."** It runs pods via the kubelet and a CRI runtime.
- **"Components talk to each other."** They coordinate through the API server.
- **"Namespaces isolate tenants securely."** Not alone: add RBAC, NetworkPolicies, quotas, and possibly separate node pools or clusters.
- **Ignoring requests**, so the scheduler packs nodes badly.
- **Not backing up etcd** in self-managed clusters.

## Interview questions

<details>
<summary>1. Describe the Kubernetes control plane components.</summary>

The API server is the front end and the only path to etcd, handling authentication, RBAC authorization, admission and validation. etcd stores all cluster state with Raft consensus. The scheduler assigns unscheduled pods to nodes. The controller manager runs reconciliation controllers (Deployments, ReplicaSets, nodes, jobs, endpoints). The cloud controller manager integrates with the cloud provider. On each node, the kubelet runs pods via the container runtime and reports status, and kube-proxy programs Service routing.
</details>

<details>
<summary>2. What happens when you create a Deployment?</summary>

The API server authenticates, authorizes, runs admission and stores the Deployment in etcd. The Deployment controller creates a ReplicaSet, and the ReplicaSet controller creates the pod objects. The scheduler binds each pod to a node after filtering and scoring. The kubelet on that node pulls images, sets up networking through CNI, starts the containers and runs probes, then reports readiness, after which the EndpointSlice controller adds the pod to matching Services.
</details>

<details>
<summary>3. How does the scheduler pick a node?</summary>

It filters out nodes that can't satisfy the pod: insufficient allocatable resources for its requests, node selectors and affinity, taints without tolerations, port and volume constraints. Then it scores the rest on criteria like resource balance, spreading and affinity preferences, and binds the pod to the highest-scoring node. Requests, affinity, anti-affinity, topology spread constraints, taints and tolerations influence it.
</details>

<details>
<summary>4. Explain the Kubernetes networking model.</summary>

Every pod has its own IP, all pods can communicate with each other directly without NAT, and containers in a pod share the network namespace (localhost). CNI plugins implement it. Services provide stable virtual IPs and DNS names load-balanced to ready pod IPs via kube-proxy or eBPF, and NetworkPolicies restrict traffic, which is allowed by default.
</details>

<details>
<summary>5. What does "declarative" and "reconciliation" mean in Kubernetes?</summary>

You describe the desired end state in objects rather than issuing commands. Controllers continuously compare desired and actual state and take actions to converge them. Because they're level-based, they self-heal: if a pod dies or a node disappears, the next loop notices the difference and recreates what's missing.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: New pods of a deployment stay in Pending.</summary>

`kubectl describe pod` shows the scheduler's reason in events. Common causes: insufficient CPU or memory for the requests on any node, taints without matching tolerations, node affinity or topology spread constraints that can't be satisfied, an unbound PersistentVolumeClaim or volume in another zone, or a namespace ResourceQuota. Fix the requests, add capacity (cluster autoscaler), or relax constraints.
</details>

<details>
<summary>Scenario B: The control plane (API server) is unavailable for 15 minutes. What happens to running payment pods?</summary>

Running pods keep running and serving traffic: kubelets keep containers alive and kube-proxy keeps existing Service rules. What stops: deployments, scaling, scheduling of new pods, rescheduling after node failures, config changes, and anything that calls the API server (some controllers, operators, leader election through Leases, which may make leader-elected components step down). That is why the control plane runs highly available and why apps shouldn't depend on the API server in their request path.
</details>

## What an SDE-2 should know

- Control plane and node components and their responsibilities.
- The flow from `kubectl apply` to a running, ready pod.
- Scheduling inputs (requests, affinity, taints, topology spread) and debugging `Pending` pods.
- The networking model, CNI, CoreDNS and NetworkPolicies.
- PV/PVC/StorageClass basics, namespaces, RBAC, service accounts and admission policies.

## Quick revision summary

- Declarative desired state + controllers reconciling via the API server (watches).
- API server (authn, RBAC, admission) ↔ etcd (Raft). Scheduler binds pods. Controller manager reconciles.
- Node: kubelet + CRI runtime + kube-proxy. CNI gives each pod an IP.
- Scheduling: filter (requests, affinity, taints) then score. Spread across zones.
- Every pod routable, Services give stable VIP + DNS, NetworkPolicies restrict (default allow).
- Namespaces + RBAC + quotas + Pod Security Admission. Service accounts → cloud IAM.

## Sources

- Kubernetes documentation, Cluster architecture and components: https://kubernetes.io/docs/concepts/overview/components/
- Kubernetes documentation, Controllers: https://kubernetes.io/docs/concepts/architecture/controller/
- Kubernetes documentation, Scheduler: https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/
- Kubernetes documentation, Assigning pods to nodes (affinity): https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/
- Kubernetes documentation, Taints and tolerations: https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/
- Kubernetes documentation, Topology spread constraints: https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/
- Kubernetes documentation, Cluster networking: https://kubernetes.io/docs/concepts/cluster-administration/networking/
- Kubernetes documentation, Network policies: https://kubernetes.io/docs/concepts/services-networking/network-policies/
- Kubernetes documentation, Persistent volumes: https://kubernetes.io/docs/concepts/storage/persistent-volumes/
- Kubernetes documentation, RBAC authorization: https://kubernetes.io/docs/reference/access-authn-authz/rbac/
- Kubernetes documentation, Pod Security Admission: https://kubernetes.io/docs/concepts/security/pod-security-admission/
