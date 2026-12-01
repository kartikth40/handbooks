# Service Discovery, Load Balancing and API Gateway

**Priority: Should know.** In a microservice system, instances come and go constantly. This chapter covers how callers find healthy instances (client-side vs server-side discovery, Kubernetes Services, registries), how load is spread (algorithms, L4 vs L7), and what API gateways and service meshes do. The basic request path is in [Client-Server and the Request Path](../01-fundamentals/request-path.md).

## Service discovery

### The problem

Instances are created and destroyed by autoscaling, deploys and failures, with dynamic IP addresses. Hard-coded addresses don't work. A caller needs an up-to-date list of **healthy** instances for a logical service name.

### Server-side discovery

```mermaid
flowchart LR
    C[Client service] --> LB[Load balancer / Kubernetes Service<br/>virtual IP + DNS name]
    LB --> I1[Instance 1]
    LB --> I2[Instance 2]
    LB --> I3[Instance 3]
    REG[(Registry / endpoint list<br/>health-checked)] -.-> LB
```

The client calls a stable address (DNS name or virtual IP). A load balancer or proxy knows the healthy instances and forwards requests.

- **Pros:** clients stay simple and language-agnostic.
- **Cons:** an extra hop, and the load balancer must be highly available.
- Examples: AWS ALB/NLB with target groups, **Kubernetes Services** (`ClusterIP` resolved by cluster DNS, traffic distributed by kube-proxy via iptables or IPVS rules, or eBPF with Cilium), service mesh sidecars.

### Client-side discovery

```mermaid
flowchart LR
    C[Client service<br/>with LB library] -->|query| REG[(Service registry<br/>Eureka / Consul / K8s API)]
    C -->|direct call| I1[Instance 1]
    C -->|direct call| I2[Instance 2]
```

The client fetches the instance list from a registry (and caches it), then chooses an instance itself.

- **Pros:** no extra hop, client-side algorithms (least requests, zone awareness), per-request balancing for multiplexed connections.
- **Cons:** discovery and balancing logic in every client (language-specific libraries), stale caches.
- Examples: Netflix Eureka + Spring Cloud LoadBalancer, Consul, gRPC client-side balancing with Kubernetes headless services (DNS returns all pod IPs).

### Registries and registration

| Approach | How | Examples |
|---|---|---|
| Self-registration | Instances register themselves and send heartbeats | Eureka clients, Consul agents |
| Third-party registration | The platform registers instances | **Kubernetes** (Endpoints / EndpointSlices populated from pods matching a Service selector, honouring readiness) |
| DNS | Names resolve to instance IPs (A/SRV records) | Kubernetes DNS, Consul DNS |

In Kubernetes you rarely need Eureka: Services and DNS provide discovery, and **readiness probes** control whether a pod receives traffic. Spring Cloud Kubernetes can expose this to Spring Cloud abstractions if needed.

DNS-based discovery caveats: TTL caching and long-lived pooled connections ignore changes (see [DNS and TLS](../01-fundamentals/dns-tls.md)).

## Load balancing

### Where it happens

| Layer | What it sees | Balances | Examples |
|---|---|---|---|
| **L4** (transport) | IPs and ports | **Connections** | AWS NLB, kube-proxy, HAProxy TCP mode |
| **L7** (application) | HTTP methods, paths, headers, gRPC methods | **Requests** | AWS ALB, NGINX, Envoy, Spring Cloud Gateway, service mesh proxies |

L4 balancing of long-lived HTTP/2 or gRPC connections pins all of a client's requests to one backend (see [HTTP versions](../01-fundamentals/http-versions.md)). Use L7 or client-side balancing for multiplexed protocols.

### Algorithms

| Algorithm | How | Good for | Weakness |
|---|---|---|---|
| Round robin | Rotate through instances | Homogeneous instances and requests | Ignores load and slow instances |
| Weighted round robin | Proportional to weights | Mixed instance sizes, canaries | Static weights |
| Random | Pick at random | Simple, stateless balancers | Same as round robin |
| **Least connections / least outstanding requests** | Choose the instance with the fewest active requests | Variable request cost, long requests | Needs per-instance state |
| **Power of two choices** | Pick two at random, send to the less loaded | Near-optimal with little state, scales across many balancers | — |
| Latency-aware (EWMA) | Prefer instances with lower recent latency | Heterogeneous performance | Can herd onto one fast instance |
| **Consistent hashing** (ring hash, Maglev) | Same key → same instance | Session affinity, cache locality | Uneven load for hot keys |
| Sticky sessions | Cookie or IP affinity | Legacy stateful apps | Uneven load, failover loses state |

Least-outstanding-requests or power-of-two choices are often the best defaults for microservices because they react to slow instances automatically.

### Health checking and outlier detection

- **Active health checks:** the balancer probes instances periodically and removes failing ones.
- **Passive health checks / outlier detection:** eject instances that return too many errors or are too slow on real traffic (Envoy's outlier detection), then reintroduce them after a period.
- **Slow start:** gradually ramp traffic to newly added instances (cold JIT and caches, see [JVM Architecture](../02-java-jvm/jvm-architecture.md)).
- **Connection draining / deregistration delay:** on shutdown, stop sending new requests and let in-flight ones finish (coordinate with graceful shutdown and Kubernetes `preStop`, see [Kubernetes Scaling and Rollouts](../10-docker-kubernetes/k8s-scaling-rollouts.md)).
- **Zone awareness:** prefer instances in the caller's availability zone to cut latency and cross-AZ cost, spilling over when local capacity is insufficient.

### Spring Cloud LoadBalancer (client-side)

```java
@Configuration
class ClientConfig {
    @Bean
    @LoadBalanced                                  // resolves "http://fraud-service" via discovery
    RestClient.Builder lbRestClientBuilder() {
        return RestClient.builder();
    }
}

@Service
class FraudClient {
    private final RestClient client;
    FraudClient(@LoadBalanced RestClient.Builder builder) {
        this.client = builder.baseUrl("http://fraud-service").build();   // logical name, not a host
    }
}
```

Spring Cloud LoadBalancer replaced Netflix Ribbon. Its default algorithm is round robin, with options for random, health-check-based instance lists, zone preference and caching. **Verify** details and `RestClient` support for your Spring Cloud release train.

## API gateway

An **API gateway** is the single entry point for external clients, handling cross-cutting concerns before requests reach services.

```mermaid
flowchart LR
    M[Mobile app] --> GW
    W[Web app] --> GW
    PT[Partners] --> GW
    GW[API gateway<br/>TLS, authN, rate limits,<br/>routing, transformation] --> S1[Payments]
    GW --> S2[Orders]
    GW --> S3[Merchants]
```

| Responsibility | Notes |
|---|---|
| TLS termination | Often with WAF in front |
| Authentication | Validate JWTs or API keys, forward identity to services. Services still authorise (zero trust, see [Spring Security](../03-spring-boot/spring-security.md)) |
| Rate limiting and quotas | Per client or plan (see [Rate Limiting](../01-fundamentals/rate-limiting.md)) |
| Routing | By path, host, header, version. Canary routing by weight |
| Request and response transformation | Header manipulation, protocol translation (REST to gRPC) |
| Aggregation | Combine several service calls for one client request (careful: business logic creeps in) |
| Observability | Access logs, metrics, trace context injection |
| Caching | For cacheable GETs |

Products: AWS API Gateway, Kong, Apigee, Azure API Management, Spring Cloud Gateway, Envoy-based gateways (Envoy Gateway, Gloo), NGINX.

### Pitfalls

- **Gateway as a monolith:** business logic and orchestration accumulate in the gateway, making it a bottleneck for every team. Keep it to cross-cutting concerns.
- **Single point of failure:** deploy it redundantly. It's on every request's path.
- **Timeouts and retries:** the gateway's timeout must exceed services' expected latency, and its retries must respect idempotency (see [Resilience Patterns](resilience-patterns.md)).

### Backend for Frontend (BFF)

A separate gateway or thin service per client type (mobile, web, partner) that tailors APIs to that client's needs: aggregation, payload shaping, client-specific auth flows. It avoids a one-size-fits-all gateway, at the cost of more components.

## Service mesh

A **service mesh** moves service-to-service networking concerns into infrastructure: a proxy (usually Envoy) next to each service instance (sidecar), or a per-node proxy in newer "ambient" or sidecarless modes, controlled by a control plane.

| Capability | Benefit |
|---|---|
| mTLS between services | Encryption and workload identity without application code |
| L7 load balancing | Per-request balancing for HTTP/2 and gRPC, outlier detection |
| Retries, timeouts, circuit breaking | Uniform policies across languages |
| Traffic shifting | Canaries, A/B tests, fault injection |
| Telemetry | Consistent metrics and traces for all calls |
| Authorization policies | Service-to-service access rules |

Costs: operational complexity, extra latency per hop (sub-millisecond to a few milliseconds), resource overhead, and debugging through another layer. Examples: **Istio**, **Linkerd**, Consul Connect, Cilium Service Mesh.

Coordinate mesh retries with application retries to avoid amplification.

## Real-world backend examples

- **Kubernetes-native payments platform:** services discovered through Kubernetes Services and DNS, readiness probes gate traffic, Istio provides mTLS and L7 balancing for gRPC between services, and an external API gateway handles partner API keys, rate limits and routing.
- **Partner-facing gateway:** per-merchant API keys, plan-based quotas, IP allowlists, request size limits, and versioned routing (`/v1` and `/v2` to different backends).
- **gRPC load skew fix:** clients switched to a headless Service with client-side round-robin (or mesh L7 balancing) after one pod received all traffic over a single HTTP/2 connection.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Stale discovery cache | Calls to terminated instances | Short cache TTLs, retries on connection errors, health-checked lists |
| Pods receive traffic before ready | Errors after deploy | Readiness probes, slow start |
| Pods killed with in-flight requests | 502/503 spikes during deploys | Graceful shutdown, `preStop` delay, connection draining |
| One slow instance | Tail latency for its share of traffic | Least-requests balancing, outlier detection |
| Gateway outage | Total outage for external clients | Redundant gateways across AZs, health checks |
| Retries at gateway, mesh and app | Retry storms | Single retry layer, budgets |
| L4 balancing of gRPC | Hot pod | L7 or client-side balancing |

## Common mistakes and misconceptions

- **Running Eureka on Kubernetes without a reason.** The platform already provides discovery.
- **Round robin everywhere** when request costs vary.
- **Trusting the gateway to authorise everything.** Services must enforce authorisation too.
- **Business logic in the gateway.**
- **Ignoring connection draining during deploys.**

## Interview questions

<details>
<summary>1. Client-side vs server-side service discovery?</summary>

In server-side discovery, clients call a stable address (load balancer or Kubernetes Service), and the balancer forwards to healthy instances from a registry. Clients stay simple, at the cost of an extra hop. In client-side discovery, clients query a registry (Eureka, Consul, Kubernetes API or DNS) and pick an instance themselves, avoiding a hop and enabling smarter per-request balancing, but every client needs discovery and balancing logic.
</details>

<details>
<summary>2. How does service discovery work in Kubernetes?</summary>

A Service selects pods by labels. The control plane maintains EndpointSlices listing the IPs of pods that are **ready**. Cluster DNS resolves `service.namespace.svc.cluster.local` to the Service's virtual IP, and kube-proxy (or an eBPF dataplane) routes connections to one of the endpoints. Headless Services instead return pod IPs directly via DNS for client-side balancing.
</details>

<details>
<summary>3. Which load-balancing algorithm would you choose and why?</summary>

For microservices with variable request cost, least outstanding requests or power of two choices, because they adapt to slow or overloaded instances with little state. Round robin is fine for uniform workloads. Consistent hashing when affinity matters (caches, sessions). Weighted variants for canaries or mixed instance sizes. Pair it with health checks, outlier detection and slow start.
</details>

<details>
<summary>4. What does an API gateway do, and what shouldn't it do?</summary>

It's the entry point for external traffic: TLS termination, authentication, rate limiting and quotas, routing and versioning, request transformation, observability, sometimes caching and aggregation. It shouldn't accumulate business logic or orchestration, which makes it a bottleneck and couples teams, and it shouldn't be the only place authorisation happens.
</details>

<details>
<summary>5. What is a service mesh and when is it worth it?</summary>

An infrastructure layer of proxies, managed by a control plane, that handles service-to-service traffic: mTLS, L7 load balancing, retries and timeouts, traffic shifting and telemetry, uniformly across languages. It's worth it with many services, polyglot stacks, or strong zero-trust requirements. For a few JVM services, libraries plus Kubernetes primitives may be simpler.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: During every deploy, clients see a burst of 502 errors for about 10 seconds.</summary>

Pods are removed from endpoints after they stop accepting connections, or the load balancer still routes to terminating pods. Add a `preStop` sleep so endpoints and load balancers deregister the pod before shutdown starts, enable graceful shutdown in Spring Boot, set the LB deregistration delay, and make readiness fail at shutdown start. Also ensure new pods pass readiness only after warm-up.
</details>

<details>
<summary>Scenario B: One instance of the pricing service has much higher latency, and overall p99 doubled.</summary>

Round robin keeps sending it an equal share. Switch to least-outstanding-requests or power-of-two balancing, enable outlier detection to eject it temporarily, and investigate the instance (noisy neighbour, GC, CPU throttling, a bad node).
</details>

## What an SDE-2 should know

- Client-side vs server-side discovery, registration models, and Kubernetes Services and EndpointSlices.
- L4 vs L7 balancing and the multiplexed-connection problem.
- Load-balancing algorithms and health and outlier mechanisms, slow start and draining.
- API gateway responsibilities and pitfalls, BFFs.
- Service mesh capabilities and costs.

## Quick revision summary

- Discovery: server-side (LB or K8s Service) vs client-side (registry + library). K8s: Service → ready EndpointSlices → DNS → kube-proxy.
- L4 balances connections, L7 balances requests. gRPC/HTTP2 needs L7 or client-side.
- Algorithms: round robin, weighted, least requests, power of two, consistent hashing.
- Health checks + outlier detection + slow start + connection draining.
- Gateway: TLS, auth, rate limits, routing. No business logic. Services still authorise.
- Mesh: mTLS, L7 LB, retries, telemetry. Watch overhead and retry amplification.

## Sources

- microservices.io, Client-side discovery and server-side discovery: https://microservices.io/patterns/client-side-discovery.html
- Kubernetes documentation, Services: https://kubernetes.io/docs/concepts/services-networking/service/
- Kubernetes documentation, EndpointSlices: https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/
- Envoy documentation, Load balancing and outlier detection: https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/overview
- Mitzenmacher, "The Power of Two Choices in Randomized Load Balancing": https://www.eecs.harvard.edu/~michaelm/postscripts/tpds2001.pdf
- Spring Cloud Commons reference, Spring Cloud LoadBalancer: https://docs.spring.io/spring-cloud-commons/reference/spring-cloud-commons/loadbalancer.html
- Spring Cloud Gateway reference: https://docs.spring.io/spring-cloud-gateway/reference/index.html
- Istio documentation, Concepts: https://istio.io/latest/docs/concepts/
- Sam Newman, "Backends For Frontends": https://samnewman.io/patterns/architectural/bff/
