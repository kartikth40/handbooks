# HTTP/1.1, HTTP/2 and HTTP/3

**Priority: Should know.** You rarely configure these by hand, but interviewers ask why HTTP/2 exists, what it does not fix, and what HTTP/3 changes. The answer connects directly to TCP behaviour from [TCP/IP Essentials](tcp-ip.md).

## What changed and why

All three versions share the same **semantics** (RFC 9110): methods, status codes, headers, and resource identifiers are the same. What changes is the **wire format and transport**, which decides how efficiently requests share connections.

| | HTTP/1.1 | HTTP/2 | HTTP/3 |
|---|---|---|---|
| Spec | RFC 9112 | RFC 9113 | RFC 9114 |
| Format | Text | Binary frames | Binary frames |
| Transport | TCP | TCP | QUIC over UDP |
| Concurrency on one connection | One request at a time (pipelining exists but is effectively unused) | Many multiplexed streams | Many multiplexed streams, independent loss recovery |
| Header compression | None | HPACK | QPACK |
| Encryption | Optional (HTTPS) | Browsers require TLS. The protocol itself allows cleartext (`h2c`) | Always TLS 1.3 (built into QUIC) |
| Head-of-line blocking | At the request level (and TCP level) | Removed at HTTP level, remains at TCP level | Removed at both levels per stream |

## HTTP/1.1

- **Persistent connections** (keep-alive) are the default: a connection serves multiple requests sequentially.
- A connection handles **one in-flight request at a time**. A slow response blocks the next request on that connection (**head-of-line blocking** at the HTTP level). Pipelining was specified but poorly supported because of this and proxy bugs.
- Browsers and clients work around it by opening several parallel connections per host (commonly six in browsers). Each costs a TCP and TLS handshake and its own congestion window.
- Headers are plain text, repeated in full on each request (cookies, user agent, auth tokens), which is wasteful on small API calls.
- `Transfer-Encoding: chunked` streams a body of unknown length.

## HTTP/2

Goals: reduce latency by using one connection efficiently.

```mermaid
flowchart LR
    subgraph One TCP + TLS connection
      S1[Stream 1: GET /orders]
      S3[Stream 3: GET /profile]
      S5[Stream 5: POST /payments]
    end
    C[Client] --> S1 & S3 & S5
    S1 & S3 & S5 --> Srv[Server]
```

Mechanisms:

- **Binary framing:** messages are split into frames (HEADERS, DATA, SETTINGS, ...), each tagged with a stream id.
- **Multiplexing:** frames of different streams interleave on one connection, so many requests proceed concurrently without opening more connections.
- **Stream prioritisation:** original scheme was complex and poorly implemented, later replaced by a simpler extensible one (RFC 9218). Treat as a detail.
- **HPACK header compression:** headers are indexed in a table shared across the connection, so repeated headers cost a few bytes.
- **Flow control per stream and per connection** at the HTTP level (in addition to TCP's).
- **Server push:** the server could send resources unprompted. It saw little adoption and major browsers removed it. Do not rely on it.

### What HTTP/2 does not fix

TCP still delivers a single ordered byte stream. If one packet is lost, **every** stream on that connection waits for the retransmission (TCP-level head-of-line blocking). On lossy networks, a few HTTP/1.1 connections can outperform one HTTP/2 connection.

### HTTP/2 and backend systems

- **gRPC is built on HTTP/2.** It uses streams for unary and streaming calls with Protobuf payloads.
- **Load balancing changes:** because one connection carries many requests for long periods, L4 balancers pin all traffic from a client to a single backend. Use L7 balancers or client-side balancing (see [Request Path](request-path.md)).
- **Connection counts drop**, which helps with port exhaustion and handshake cost.
- **Concurrency limit:** the server advertises `SETTINGS_MAX_CONCURRENT_STREAMS`. Excess requests queue on the client.
- **Spring Boot:** enable with `server.http2.enabled=true`. Browsers require TLS, so you need `server.ssl` as well. Behind a TLS-terminating proxy you may use `h2c` between proxy and service. Support depends on the embedded server (Tomcat, Jetty, Undertow, Netty), and Tomcat additionally depends on its connector configuration, so verify for your setup.

## HTTP/3 and QUIC

HTTP/3 maps HTTP semantics onto **QUIC** (RFC 9000), a transport built on UDP.

- **Streams are independent at the transport layer.** Loss on one stream stalls only that stream.
- **Faster setup:** QUIC combines transport and TLS 1.3 handshakes, giving 1 RTT for new connections and 0-RTT for resumed ones (with the same replay caveats as TLS 0-RTT).
- **Connection migration:** connections are identified by a connection ID, not the 4-tuple, so a phone switching from Wi-Fi to cellular can keep the connection.
- **Always encrypted;** even much of the transport metadata is protected.
- **Deployment realities:** some networks block or throttle UDP, so clients fall back to HTTP/2 or HTTP/1.1. QUIC runs in user space, so it can cost more CPU than kernel TCP. Discovery is typically through the `Alt-Svc` header advertising h3.

For internal service-to-service traffic inside a datacenter, packet loss is low and HTTP/2 is usually enough. HTTP/3 pays off most for mobile and lossy last-mile networks, which is why CDNs and edge proxies adopt it first.

## Version negotiation

- HTTPS: the client and server choose via **ALPN** in the TLS handshake (`h2` or `http/1.1`).
- HTTP/3: advertised by the server using `Alt-Svc`, then the client tries QUIC.
- Cleartext HTTP/2 (`h2c`): via prior knowledge or an upgrade mechanism. Browsers do not use it.

## Real-world backend examples

- **API gateway to services:** HTTP/2 between gateway and services reduces connection count and handshake cost.
- **Mobile payment app:** HTTP/3 at the CDN edge improves tail latency on poor networks while the origin still uses HTTP/2 or 1.1.
- **Service mesh sidecars:** Envoy speaks HTTP/2 between proxies and can translate to HTTP/1.1 for legacy upstreams.
- **Webhook delivery to partners:** often HTTP/1.1 for compatibility.

## Failure scenarios and edge cases

| Scenario | Cause | Mitigation |
|---|---|---|
| All requests from one client land on a single pod | L4 balancing with multiplexed connections | L7 balancing, or periodic connection recycling (`max connection age`) |
| One slow large response delays others | Shared connection-level flow control or bandwidth | Tune flow-control windows, separate heavy transfers |
| Many streams stall at once after one lost packet | TCP head-of-line blocking | HTTP/3, or fewer lossy hops |
| Connection closes with GOAWAY | Server draining or hitting limits | Clients must retry idempotent requests on a new connection |
| HTTP/3 not used | UDP blocked, `Alt-Svc` missing | Fallback is automatic, verify with browser or curl |
| Request smuggling between proxy and backend | Disagreement on HTTP/1.1 message boundaries or downgrade from HTTP/2 | Consistent parsing, patched proxies, avoid ambiguous headers |

## Performance considerations

- Fewer connections means fewer handshakes and a more mature congestion window per connection.
- HPACK and QPACK shrink repeated headers. This matters for small API calls with large auth cookies or JWTs.
- Domain sharding (spreading assets over hostnames to get more HTTP/1.1 connections) is counterproductive under HTTP/2.
- Concatenating many small resources into bundles was an HTTP/1.1 optimisation and is less necessary under HTTP/2.

## Trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| HTTP/1.1 | Universal, simple to debug (plain text), trivially load-balanced | Connection per concurrent request, header overhead |
| HTTP/2 | Efficient multiplexing, fewer connections, gRPC | TCP HOL blocking, long-lived connections complicate balancing |
| HTTP/3 | Best on lossy and mobile networks, faster setup | UDP blocking, CPU cost, less mature tooling inside data centres |

## Common mistakes and misconceptions

- **"HTTP/2 is always faster."** Not on lossy links, and not for single-request flows where nothing is multiplexed.
- **"HTTP/2 requires TLS."** The protocol does not. Browsers only implement it over TLS.
- **"HTTP/2 removes head-of-line blocking."** Only at the HTTP layer.
- **"Server push speeds everything up."** It was removed from major browsers.
- **"HTTP/3 is HTTP/2 over UDP."** It is HTTP semantics over QUIC, with a different framing and its own transport.
- **Assuming the REST semantics change by version.** They do not.

## Interview questions

<details>
<summary>1. Why was HTTP/2 introduced, and what problem does multiplexing solve?</summary>

HTTP/1.1 processes one request at a time per connection, so clients opened multiple connections to get concurrency, paying extra handshakes, congestion-window warm-up and repeated text headers. HTTP/2 splits messages into binary frames tagged by stream so many requests share one connection concurrently, with header compression to cut overhead.
</details>

<details>
<summary>2. If HTTP/2 multiplexes, why does HTTP/3 exist?</summary>

Because multiplexing happens above a transport that is itself a single ordered stream. A lost TCP segment blocks all multiplexed streams. QUIC provides independent streams with per-stream loss recovery, integrates TLS 1.3 for faster setup, and supports connection migration, while HTTP/3 maps HTTP onto it.
</details>

<details>
<summary>3. How can HTTP/2 or gRPC cause uneven load across backend pods?</summary>

A client opens one long-lived connection and sends all requests over it. An L4 balancer chooses a backend per connection, so all that client's requests go to one pod. Fixes: L7 balancing aware of HTTP/2 streams, client-side load balancing with multiple subchannels, headless services with DNS-based discovery, or limiting connection lifetime so connections rebalance.
</details>

<details>
<summary>4. What is head-of-line blocking at each layer?</summary>

HTTP/1.1: a pending response blocks later requests on that connection. HTTP/2: removed at the HTTP layer through multiplexing but remains at TCP, where one lost packet stalls all streams. HTTP/3: removed at both, because loss recovery is per stream.
</details>

<details>
<summary>5. How does a client know to use HTTP/2 or HTTP/3?</summary>

For HTTP/2 over TLS, the ALPN extension in the TLS handshake selects `h2`. For HTTP/3, the server advertises it with `Alt-Svc` (or via DNS records), and the client attempts QUIC, falling back if UDP is blocked.
</details>

<details>
<summary>6. Is it worth enabling HTTP/2 between internal services?</summary>

Often yes: fewer connections, less handshake overhead, and it is required for gRPC. Check that your load balancer and observability stack handle it and that connection-level balancing does not skew load. The gain is smaller where services already use pooled keep-alive connections with modest concurrency.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After enabling gRPC between two services, one pod of the callee runs at 90% CPU while others idle. What happened and what do you change?</summary>

The caller multiplexes all calls on one HTTP/2 connection through a Kubernetes ClusterIP (L4). The connection was pinned to one pod. Options: use a headless service with client-side round-robin across resolved pod IPs, an L7 proxy or mesh that balances per request, or set a maximum connection age so clients reconnect and spread over time.
</details>

<details>
<summary>Scenario B: Mobile users on poor networks complain about slow checkout while office users are fine. What protocol-level levers exist?</summary>

Enable HTTP/3 at the CDN/edge so packet loss on one stream does not stall others and connections survive network switching. Reduce round trips (connection reuse, resumption), shrink payloads and headers, and keep payment calls idempotent so retries after connection migration are safe. Measure with real-user monitoring segmented by network type before and after.
</details>

## What an SDE-2 should know

- Semantics are shared. Versions differ in framing and transport.
- Multiplexing, HPACK, and why TCP head-of-line blocking remains in HTTP/2.
- What QUIC changes and when HTTP/3 helps.
- The load-balancing implications of long-lived multiplexed connections.
- ALPN, `Alt-Svc`, and how Spring Boot enables HTTP/2.

## Quick revision summary

- HTTP/1.1: sequential per connection, text headers, many connections for concurrency.
- HTTP/2: binary, multiplexed streams, HPACK, still TCP, so TCP HOL blocking.
- HTTP/3: HTTP over QUIC/UDP, independent streams, TLS 1.3 built in, connection migration.
- gRPC uses HTTP/2. L4 balancing of multiplexed connections skews load.
- Negotiation: ALPN for h2, `Alt-Svc` for h3.

## Sources

- RFC 9110, HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110
- RFC 9112, HTTP/1.1: https://www.rfc-editor.org/rfc/rfc9112
- RFC 9113, HTTP/2: https://www.rfc-editor.org/rfc/rfc9113
- RFC 9114, HTTP/3: https://www.rfc-editor.org/rfc/rfc9114
- RFC 9000, QUIC: https://www.rfc-editor.org/rfc/rfc9000
- RFC 7541, HPACK: https://www.rfc-editor.org/rfc/rfc7541
- gRPC load balancing: https://grpc.io/blog/grpc-load-balancing/
- Spring Boot, HTTP/2 support: https://docs.spring.io/spring-boot/how-to/webserver.html#howto.webserver.configure-http2
