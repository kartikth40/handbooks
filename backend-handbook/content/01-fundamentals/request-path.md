# Client-Server and the Request Path

**Priority: Must know.** This chapter is the map for the rest of the module. Later chapters zoom into individual hops (TCP, DNS, TLS, HTTP). Here you learn the whole path a request takes, where time goes, and where each hop can fail.

## What it is

In a client-server architecture, a **client** initiates requests and a **server** holds the resources or logic and responds. The client may be a browser, a mobile app, or another backend service. Most backend systems you build act as both: a payment service is a server to the mobile app and a client to the card network, the database, and Kafka.

"The request path" is the ordered list of components a single request crosses between the client's code and your business logic, and back.

## Why it matters

Almost every production question reduces to "which hop?" A p99 latency spike, a spike of 502s, a payment that charged twice, a connection reset: each lives at a specific layer. Engineers who can name the hops, and the timeouts and retries configured at each, diagnose faster and design safer systems. Interviewers also use "what happens when you call this API" as an open-ended depth probe.

## The end-to-end path

```mermaid
sequenceDiagram
    participant C as Client (app or browser)
    participant DNS as DNS resolver
    participant E as CDN / Edge / WAF
    participant LB as Load balancer
    participant GW as API gateway
    participant S as Spring Boot service
    participant D as DB / Cache / Kafka

    C->>DNS: Resolve api.example.com
    DNS-->>C: IP address(es)
    C->>E: TCP handshake, then TLS handshake
    C->>E: HTTP request
    E->>LB: Forward (cache miss, WAF passed)
    LB->>GW: Choose healthy backend
    GW->>GW: AuthN, rate limit, routing
    GW->>S: Forward request
    S->>S: Tomcat thread, filters, DispatcherServlet, controller
    S->>D: Query / cache lookup / publish event
    D-->>S: Result
    S-->>GW: HTTP response
    GW-->>C: Response (through LB and edge)
```

### Hop by hop

| Hop | What happens | Typical failure |
|---|---|---|
| DNS | The name resolves to one or more IPs, cached by the OS, the runtime and resolvers | Stale records after failover, resolver outage, JVM caching old IPs |
| TCP connect | Three-way handshake with the edge or load balancer. See [TCP/IP Essentials](tcp-ip.md) | SYN timeouts, connection refused, port exhaustion |
| TLS | Handshake negotiates keys and verifies the certificate. See [DNS and TLS](dns-tls.md) | Expired certificate, unsupported protocol version, SNI mismatch |
| CDN / edge / WAF | Serves cacheable content, blocks malicious traffic, terminates TLS | Wrong cache key, WAF false positives |
| Load balancer | Picks a backend (L4 by connection, L7 by request) and health-checks backends | Idle timeout shorter than the app's, uneven distribution, draining issues |
| API gateway | Authenticates, rate limits, routes, transforms | Gateway timeout lower than the backend's, misconfigured routes |
| Application server | A worker thread takes the request, runs filters and your handler | Thread pool exhaustion, slow handlers, GC pauses |
| Dependencies | DB, cache, other services, message broker | Pool exhaustion, slow queries, cascading timeouts |
| Return path | Serialization, compression, response headers, connection reuse | Large payloads, missing cache headers |

> [!NOTE]
> Not every system has every layer. A small service may have only a load balancer and the app. The point is that each layer you do have adds latency, a timeout, and a failure mode.

## Forward proxy, reverse proxy, load balancer, gateway

These terms are used loosely, so be precise in interviews.

| Component | Sits in front of | Purpose |
|---|---|---|
| Forward proxy | Clients | Egress control, caching, anonymity. The server sees the proxy. |
| Reverse proxy | Servers | TLS termination, caching, compression, routing. The client sees the proxy. Nginx, Envoy and HAProxy often act as one. |
| Load balancer | A pool of identical servers | Distributes traffic and removes unhealthy servers. May be L4 (TCP) or L7 (HTTP). |
| API gateway | Services (often many different ones) | Cross-cutting API concerns: auth, rate limiting, routing, request transformation, usage analytics. |
| CDN | Origin servers, geographically | Serves cacheable responses from locations near users. |

**L4 vs L7 load balancing.** An L4 balancer routes by IP and port and does not read HTTP. It is fast and works for any TCP protocol, but it balances *connections*. With HTTP/2 or gRPC, where one connection carries many requests, an L4 balancer can send one client's entire load to a single backend. An L7 balancer parses HTTP, so it can balance per request, route by path or header, and retry. See [Service Discovery, Load Balancing and API Gateway](../07-distributed-systems/discovery-load-balancing.md).

## Stateless servers and why they scale

A server is **stateless** if any instance can serve any request, because nothing needed to process the request lives only in that instance's memory. State lives in the request (tokens, parameters) or in shared stores (database, cache).

Why this matters:

- Instances become interchangeable, so a load balancer can send a request anywhere and you can add or remove instances freely.
- A crashed instance loses no user state.
- Deployments become rolling replacements.

Stateful designs (in-memory HTTP sessions, local caches holding the truth, local file uploads) force sticky sessions and make failover lossy. Local caches are fine as an *optimisation*, with the shared store as the source of truth.

Stateless does not mean "no data". It means no *instance-affine* data.

## How the application server handles the request

In classic Spring MVC on embedded Tomcat, the model is **thread-per-request**: an acceptor takes the connection, a worker thread from a pool processes the whole request, blocking on I/O, and writes the response.

```mermaid
flowchart LR
    A[Client connections] --> B[OS accept queue]
    B --> C[Tomcat acceptor / poller]
    C --> D[Worker thread pool]
    D --> E[Servlet filters]
    E --> F[DispatcherServlet]
    F --> G[Controller / service]
    G --> H[(DB / downstream)]
```

Three queues matter, and each can overflow:

1. **OS accept (backlog) queue.** Completed TCP connections waiting for the application to accept them.
2. **Connection and request queues in the server.** In Spring Boot's Tomcat these are controlled by `server.tomcat.accept-count` (default 100) and `server.tomcat.max-connections` (default 8192).
3. **Worker threads.** `server.tomcat.threads.max` defaults to 200.

If all 200 threads are blocked waiting on a slow downstream call, new requests queue, then connections are refused or time out. That is why a slow dependency can look like your *own* service being down. [Executors and Thread Pools](../02-java-jvm/executors-thread-pools.md) and [Resilience Patterns](../07-distributed-systems/resilience-patterns.md) cover the remedies.

Defaults are from the Spring Boot reference (Application Properties). Verify against the Boot version you run.

## Latency: where the time goes

For a cold request over a new connection, latency is roughly the sum of network round trips plus processing:

```
DNS lookup           ~ 1 RTT to resolver (often cached)
TCP handshake        ~ 1 RTT
TLS 1.3 handshake    ~ 1 RTT (TLS 1.2: 2 RTT)
HTTP request/response~ 1 RTT + server processing time
```

Practical consequences:

- **Connection reuse** (HTTP keep-alive, HTTP/2 multiplexing, connection pools) removes the TCP and TLS cost from most requests. A client that opens a new connection per call to another service pays several round trips every time.
- **Geography matters.** A cross-continent RTT is on the order of 100 ms or more, which no code optimisation can remove. CDNs, regional deployments and edge termination attack this.
- **Percentiles beat averages.** One slow hop in a chain of five dependencies makes the *end-to-end* p99 much worse than any hop's p99, because slow outliers accumulate. See [Latency, Throughput and Scalability](../09-testing-performance/latency-throughput.md).

## Timeouts must be hierarchical

Every network call needs a timeout, and the timeouts must nest correctly: the outer layer must wait *longer* than the inner layers it contains, otherwise it gives up while inner work continues, wasting resources and creating ambiguous outcomes.

```mermaid
flowchart TD
    A["Client timeout: 10 s"] --> B["Gateway timeout: 8 s"]
    B --> C["Service call to dependency: 3 s"]
    C --> D["DB query timeout: 1 s"]
```

If the client gave up at 2 s while the service kept charging a card for 8 s, you have a payment that may have succeeded with the client believing it failed. That ambiguity is exactly why payment APIs need [idempotency](../07-distributed-systems/idempotency.md).

Example configuration of a Spring `RestClient` with explicit timeouts (Spring Framework 6.1+, Boot 3.2+):

```java
@Bean
RestClient pspClient(RestClient.Builder builder) {
    var settings = ClientHttpRequestFactorySettings.DEFAULTS
            .withConnectTimeout(Duration.ofMillis(500))
            .withReadTimeout(Duration.ofSeconds(3));
    return builder
            .baseUrl("https://psp.example.com")
            .requestFactory(ClientHttpRequestFactories.get(settings))
            .build();
}
```

> [!VERIFY]
> `ClientHttpRequestFactorySettings` and `ClientHttpRequestFactories` were introduced in Spring Boot 3.2 and were reworked in later releases (Boot 3.4 introduced `ClientHttpRequestFactoryBuilder`). Check the reference for your exact version before copying this.

## Real-world example: card payment request

A mobile app calls `POST /v1/payments`:

1. DNS resolves `api.pay.example.com` to the edge. The app already holds a TLS connection from a previous call, so connect and handshake are skipped.
2. The edge/WAF checks the request and forwards to an L7 load balancer.
3. The gateway validates the JWT, applies a per-merchant rate limit, and forwards.
4. The payment service validates input, checks the `Idempotency-Key`, and begins a DB transaction.
5. It calls the card network over HTTPS with a 3 s timeout.
6. It writes the result and an outbox row in the same transaction, commits, and returns `201`.
7. A separate relay publishes the outbox row to Kafka for the ledger and notification services. See [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md).

Anything after step 5's response is asynchronous on purpose: the user does not need to wait for the ledger or the email.

## Failure scenarios

| Symptom | Likely layer | Questions to ask |
|---|---|---|
| `Connection refused` | App not listening, or port closed, or accept queue full | Is the process up and bound? Are SYN or accept queues overflowing? |
| `Connection timed out` | Network, firewall, SYN dropped | Security group? Is the host reachable at all? |
| `Connection reset by peer` | Peer or middlebox closed the connection | Idle timeout on an LB or NAT shorter than your keep-alive? Server crashed? |
| 502 Bad Gateway | Proxy got an invalid response or could not reach the upstream | Did the app crash or close the connection mid-response? |
| 503 Service Unavailable | No healthy backend, or the service is shedding load | Health checks failing? Rolling deploy without readiness gating? |
| 504 Gateway Timeout | Proxy timed out waiting for the upstream | Is the upstream slow? Is the proxy timeout lower than the app's? |
| Intermittent errors only on long-idle clients | Idle connection silently dropped by LB or NAT | Align keep-alive timeouts, use validate-before-reuse or shorter idle eviction |
| One instance much hotter than others | LB algorithm or long-lived connections | L4 balancing of HTTP/2? Sticky sessions? |

## Trade-offs

| Decision | Option A | Option B | Consideration |
|---|---|---|---|
| Where to terminate TLS | At the edge or LB | End to end to the pod | Edge is simpler and offloads CPU. End to end (or mTLS inside the mesh) protects internal traffic, which many compliance regimes require for payment data. |
| Thread-per-request vs reactive | Simple, blocking code | Non-blocking, fewer threads | Reactive helps with many slow, I/O-bound connections but costs complexity. Virtual threads (Java 21) restore simple code with high concurrency. See [Virtual Threads](../02-java-jvm/virtual-threads.md). |
| Gateway vs per-service logic | Central policy | Library per service | Central is consistent but a shared dependency and potential bottleneck. |
| Retry at which layer | Only at the edge of your system | At every hop | Retrying at every layer multiplies load (retry amplification). Retry at one layer, with a budget. |

## Common mistakes and misconceptions

- **"Stateless means no database."** It means no instance-specific state.
- **"The load balancer solves scaling."** It only helps if the app is stateless and the bottleneck is not shared, such as the database.
- **No timeout on outbound calls.** The default in many HTTP clients is infinite or very large, so one slow dependency exhausts your threads.
- **Timeouts that don't nest.** Inner timeouts longer than outer ones cause orphaned work and duplicate retries.
- **Retrying at every layer.** Three layers with three attempts each can produce up to 27 attempts at the bottom for one user action.
- **Equating 5xx with "server crashed".** 502, 503 and 504 are usually produced by a proxy.
- **Thinking the first byte is only your code.** Connection setup and queueing often dominate small requests.

## Interview questions

<details>
<summary>1. What happens when you type a URL (or call an API) and press Enter? Answer as a backend engineer.</summary>

Resolve the hostname through the OS cache, then a recursive resolver, then root, TLD and authoritative servers if nothing is cached. Open a TCP connection to one of the returned IPs (three-way handshake). For HTTPS, run a TLS handshake: negotiate version and cipher, verify the server certificate chain and hostname, derive session keys. Send the HTTP request. It typically passes a CDN or WAF, a load balancer and a gateway before reaching an application server, where a worker thread runs filters, routing, the controller, and calls to databases or other services. The response travels back; the connection is usually kept alive for reuse.

A strong answer adds where it breaks and what is cached: DNS TTLs, connection reuse, TLS session resumption, HTTP caching, and which timeout fires at each layer.
</details>

<details>
<summary>2. Why should application servers be stateless?</summary>

Any instance can then serve any request, so horizontal scaling, rolling deployments and failover are simple. Losing an instance loses no user state. The state moves to shared systems (a database, a cache, or a signed token held by the client), which you then have to scale and protect.

The trade-off is that you push the state problem elsewhere and pay a network hop to read it. In-memory caches are acceptable if they are only optimisations and the shared store is authoritative.
</details>

<details>
<summary>3. Difference between a reverse proxy, a load balancer and an API gateway?</summary>

A reverse proxy is the general role of sitting in front of servers on the client's behalf. A load balancer is a reverse proxy specialised in spreading traffic over identical backends and health-checking them. An API gateway is a reverse proxy that also applies API-level policy: authentication, rate limiting, routing to different services, request and response transformation. In practice, one product (Envoy, Nginx, a cloud service) often plays several roles.
</details>

<details>
<summary>4. Why does a slow downstream service make *your* service look down?</summary>

With thread-per-request, each in-flight call holds a worker thread. If a downstream takes 30 s instead of 30 ms, threads accumulate until the pool (200 by default in Boot's Tomcat) is exhausted. New requests, including health checks and unrelated endpoints, queue or fail. The failure spreads upward (cascading failure). Mitigations: timeouts, bulkheads (separate pools per dependency), circuit breakers, load shedding, and async or virtual-thread designs that make waiting cheap.
</details>

<details>
<summary>5. How should timeouts be set across layers?</summary>

Outer timeouts must exceed the sum of what they wrap, including permitted retries. Set explicit connect and read timeouts on every outbound client, a query timeout on the database, and a gateway timeout slightly above the service's worst acceptable latency. Track timeouts as metrics, because a rising timeout count is an early warning. Where the outcome is ambiguous (a timeout on a payment call), the caller needs idempotency and a way to query the final status.
</details>

<details>
<summary>6. Why can L4 load balancing be a problem for gRPC or HTTP/2 traffic?</summary>

HTTP/2 multiplexes many requests over one long-lived connection. An L4 balancer picks a backend per connection, so one client can pin all its traffic to one backend while others idle. An L7 balancer, or client-side load balancing, balances per request. See [HTTP versions](http-versions.md).
</details>

<details>
<summary>7. What is the difference between 502, 503 and 504?</summary>

502: the proxy received an invalid response or the connection to the upstream broke. 503: no backend is available or the service deliberately refuses (overload, maintenance). 504: the proxy waited for the upstream and its timeout expired. All three are generated by an intermediary or by a service shedding load, so check the proxy logs and upstream health, not just application logs.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After deployment, a small percentage of requests fail with "connection reset", mostly from clients idle for a few minutes. What do you check?</summary>

Suspect an idle-timeout mismatch. A load balancer or NAT drops connections idle longer than its timeout (for example 60 s on an AWS ALB by default), but the client's pool still considers the connection usable and sends on a dead socket. Check the LB idle timeout, the server's keep-alive timeout and the client pool's max idle time. Set the server keep-alive timeout above the LB's idle timeout, and make the client evict idle connections sooner than the LB closes them (or validate before reuse). Confirm with packet capture or LB logs showing the reset.

Verify the specific default idle timeout in your load balancer documentation.
</details>

<details>
<summary>Scenario B: p99 latency of your payment API doubled, but CPU and DB metrics look normal. How do you localise it?</summary>

Break the latency down per hop using distributed traces and per-dependency client metrics: time in the gateway, in queueing before a worker thread, in each outbound call, in connection acquisition from pools. Common culprits that do not show up as CPU: thread pool or connection pool queueing, a downstream dependency's tail latency, GC pauses (check GC logs), DNS or TLS reconnects after a deployment changed connection reuse, and retries inflating latency. See [Profiling and Bottleneck Analysis](../09-testing-performance/profiling-bottlenecks.md) and [Three Pillars](../11-observability-cicd/three-pillars.md).
</details>

<details>
<summary>Scenario C: A client times out calling POST /payments after 5 s, retries, and the customer is charged twice. What failed and how do you prevent it?</summary>

The timeout was ambiguous: the first request may have completed after the client gave up. A retry of a non-idempotent POST then repeated the effect. Prevention: require an `Idempotency-Key`, store it with a unique constraint along with the request fingerprint and the result, return the stored result for duplicates, and expose `GET /payments/{id}` so clients can reconcile. Also align timeouts so the client waits longer than the server's worst case. See [Idempotency](../07-distributed-systems/idempotency.md) and [Secure Payment API Design](../08-api-security/secure-payment-api.md).
</details>

## What an SDE-2 should know

- Name every hop in a request and what can fail at each.
- Explain stateless design and its dependency on shared stores.
- Know the thread-per-request model, its three queues, and how pool exhaustion cascades.
- Set and reason about nested timeouts, and avoid retry amplification.
- Distinguish L4 from L7 balancing, and 502 from 503 from 504.
- Estimate where latency comes from (RTTs, queueing, dependencies) and use percentiles.

## Quick revision summary

- A request crosses DNS, TCP, TLS, edge, load balancer, gateway, app thread, dependencies, and back.
- Each hop adds latency, a timeout and a failure mode. Reuse connections to avoid repeated setup cost.
- Stateless instances scale and fail over easily. State belongs in shared stores or tokens.
- Thread-per-request: default 200 Tomcat threads in Boot. One slow dependency can exhaust them.
- Timeouts nest: outer greater than inner. Retry at one layer only.
- 502 bad upstream response, 503 unavailable or shedding, 504 upstream timeout.
- Ambiguous timeouts on writes require idempotency.

## Sources

- Spring Boot reference, common application properties (Tomcat defaults): https://docs.spring.io/spring-boot/appendix/application-properties/index.html
- Spring Framework reference, REST clients: https://docs.spring.io/spring-framework/reference/integration/rest-clients.html
- RFC 9110, HTTP Semantics (status codes 502, 503, 504): https://www.rfc-editor.org/rfc/rfc9110
- AWS Elastic Load Balancing, ALB idle timeout: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html
- Google SRE Book, "Addressing Cascading Failures": https://sre.google/sre-book/addressing-cascading-failures/
