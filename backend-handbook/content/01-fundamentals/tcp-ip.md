# TCP/IP Essentials

**Priority: Must know.** You do not need to implement TCP. You need to explain how connections open and close, how TCP stays reliable and fair, and how these mechanics show up in production as timeouts, resets, `TIME_WAIT` pile-ups and slow starts.

## What it is

The Internet protocol suite is layered:

| Layer | Examples | Responsibility |
|---|---|---|
| Application | HTTP, DNS, gRPC, Kafka protocol | Meaning of messages |
| Transport | TCP, UDP, QUIC (over UDP) | End-to-end delivery between processes (ports) |
| Internet | IP (IPv4, IPv6), ICMP | Addressing and routing packets across networks, best effort |
| Link | Ethernet, Wi-Fi | Moving frames on one network segment |

**IP** delivers packets on a best-effort basis: they can be lost, duplicated, reordered or delayed. **TCP** builds a reliable, ordered, byte-stream connection on top of that. **UDP** adds only ports and a checksum, with no delivery guarantees. The OSI seven-layer model is a teaching aid. Interviews use the four-layer TCP/IP view above.

## Why TCP exists

Applications want to send a stream of bytes and have it arrive complete, in order, without overwhelming the receiver or the network. TCP provides:

- **Reliability:** lost data is retransmitted.
- **Ordering:** bytes are delivered in the order sent.
- **Flow control:** a sender cannot overwhelm a slow receiver.
- **Congestion control:** senders back off when the network is overloaded.
- **Multiplexing:** ports let many connections share one IP.

A TCP connection is identified by the 4-tuple **(source IP, source port, destination IP, destination port)**. Many connections can share a server port because their client IP or port differ.

## How a connection opens: the three-way handshake

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: SYN (seq = x)
    Note right of S: Server in LISTEN state<br/>SYN queue holds half-open entry
    S->>C: SYN-ACK (seq = y, ack = x+1)
    C->>S: ACK (ack = y+1)
    Note right of S: Moves to accept queue<br/>until app calls accept()
    C->>S: Data
```

1. **SYN:** the client picks an initial sequence number and asks to connect.
2. **SYN-ACK:** the server acknowledges and sends its own initial sequence number.
3. **ACK:** the client acknowledges. Both sides are now `ESTABLISHED`.

Cost: one round trip before the first byte of application data (TLS and HTTP add more, see [DNS and TLS](dns-tls.md)). This is the reason connection reuse is the single most valuable network optimisation for service-to-service calls.

### Server-side queues

On Linux, the kernel keeps two queues per listening socket:

- **SYN queue:** half-open connections that received a SYN but have not completed the handshake.
- **Accept queue:** fully established connections waiting for the application to call `accept()`. Its size is bounded by the smaller of the `backlog` argument given to `listen()` and the kernel limit `net.core.somaxconn`.

If the application is too slow to accept (all threads busy, event loop stalled), the accept queue fills. Further connections are then dropped or reset depending on kernel settings. Clients see timeouts or refused connections even though the process is running. SYN floods try to fill the SYN queue, and **SYN cookies** let the kernel avoid storing state for unverified SYNs.

In Java, the `backlog` for `ServerSocket` is a hint. In Spring Boot's embedded Tomcat, `server.tomcat.accept-count` plays this role (see [Request Path](request-path.md)).

## How a connection closes

```mermaid
sequenceDiagram
    participant A as Active closer
    participant P as Passive closer
    A->>P: FIN
    P->>A: ACK
    Note left of P: P is in CLOSE_WAIT until<br/>the app calls close()
    P->>A: FIN
    A->>P: ACK
    Note right of A: A enters TIME_WAIT<br/>for 2 x MSL
```

Each direction closes independently (a **half-close** is possible). A **RST** instead aborts the connection immediately, discarding unsent data. RSTs happen when a packet arrives for a connection that does not exist, when an application closes with unread data, or when a middlebox drops state.

### TIME_WAIT

The side that closes first enters `TIME_WAIT` after the final ACK. It keeps the 4-tuple reserved for twice the maximum segment lifetime (on Linux a fixed 60 seconds) so that delayed packets from the old connection cannot be mistaken for a new one, and so that the final ACK can be retransmitted if lost.

Why it matters:

- A service that opens a **new short-lived connection per request** to the same destination accumulates thousands of `TIME_WAIT` sockets on the closing side.
- The client's ephemeral port range is finite (default Linux range is roughly 28,000 ports, `net.ipv4.ip_local_port_range`). With a single destination IP and port, the 4-tuple only varies by source port, so you can run out: `Cannot assign requested address`.
- Fixes: reuse connections (pooling, keep-alive), widen the port range, spread across destination IPs. Avoid "fixing" it by disabling protections blindly.

### CLOSE_WAIT

Seen on the side that *received* a FIN but whose application has not yet closed the socket. A growing pile of `CLOSE_WAIT` sockets is almost always an **application bug**: connections not closed (leaked HTTP responses, missing `close()` in a finally block or try-with-resources). The kernel cannot fix it.

| State | Typical cause of a large count | Where to look |
|---|---|---|
| `TIME_WAIT` | Many short-lived connections closed by this host | Connection reuse, pooling config |
| `CLOSE_WAIT` | Application not closing sockets | Code leak, unconsumed responses |
| `SYN_RECV` | SYN flood, or slow handshake completion | Network, SYN cookies |
| `ESTABLISHED` high | Legitimate load, or idle connections never closed | Pool sizes, idle timeouts |

Inspect with `ss -tan state time-wait | wc -l` or `ss -s`.

## Reliability: sequence numbers, ACKs, retransmission

Every byte has a sequence number. The receiver acknowledges the next byte it expects (cumulative ACK). If the sender does not see an ACK within the **retransmission timeout (RTO)**, which is computed from measured round-trip time, it retransmits. Duplicate ACKs from the receiver (it keeps asking for the same missing byte) trigger **fast retransmit** before the timer fires. **Selective acknowledgments (SACK)** let the receiver say exactly which ranges arrived, so only the missing segments are resent.

Consequences:

- Packet loss shows up as **latency**, not errors. A lost segment stalls the stream until retransmission.
- Retransmissions and RTO backoff explain long tail latency on lossy networks.
- A dead peer may not be noticed for a long time unless application timeouts or keep-alives are used (below).

## Flow control

The receiver advertises a **receive window (rwnd)**: how many bytes it can buffer. The sender never has more unacknowledged data in flight than the window allows. If the application reads slowly, the window shrinks to zero and the sender pauses. This is the mechanism behind backpressure over a plain TCP connection.

## Congestion control

The network is shared, and flow control only protects the receiver. TCP also limits sending to a **congestion window (cwnd)**, and the sender may have at most `min(cwnd, rwnd)` bytes in flight.

```mermaid
flowchart LR
    A[Slow start<br/>cwnd grows exponentially] -->|cwnd reaches ssthresh| B[Congestion avoidance<br/>cwnd grows linearly]
    B -->|loss detected| C[Reduce cwnd]
    C --> A
```

- **Slow start:** begins with a small window (commonly 10 segments, RFC 6928) and roughly doubles each round trip until a threshold or loss.
- **Congestion avoidance:** grows more cautiously.
- **On loss:** the window is cut (the exact reduction depends on the algorithm).
- Linux defaults to **CUBIC**. **BBR** estimates bandwidth and RTT rather than reacting to loss, and is used by some large operators.

Consequences you can explain:

- **New connections start slow.** A fresh connection cannot send a large response at full speed immediately. Long-lived, warmed connections are faster. Another reason to reuse connections.
- **Idle connections may lose their window.** Some stacks reset cwnd after idle periods (slow-start-after-idle on Linux is a tunable).
- **Throughput is bounded by window / RTT.** A high-latency link needs a large window to fill the pipe (the bandwidth-delay product).

## Nagle's algorithm and delayed ACK

**Nagle's algorithm** buffers small writes while unacknowledged data is outstanding, to avoid many tiny packets. **Delayed ACK** makes the receiver wait briefly to piggyback an ACK on a response. Combined, a write-write-read pattern with small writes can stall for tens of milliseconds waiting for the delayed ACK. Latency-sensitive clients usually set `TCP_NODELAY` (in Java, `socket.setTcpNoDelay(true)`). Many modern HTTP and RPC libraries already do, but check your client rather than assuming.

## Keep-alive

Two different things share the name.

| | HTTP keep-alive (persistent connection) | TCP keep-alive |
|---|---|---|
| Layer | Application | Transport |
| Purpose | Reuse the connection for multiple requests | Probe an idle connection to detect a dead peer |
| Controlled by | HTTP client and server settings, `Connection` header in HTTP/1.1 | Socket option `SO_KEEPALIVE` and OS timers |
| Default timing | Server-specific idle timeout | On Linux, first probe after 7200 s (`tcp_keepalive_time`), which is far too long to be useful |

The Linux defaults mean TCP keep-alive alone will not keep a connection alive through a load balancer that drops idle flows after 60 seconds. You either shorten keep-alive timers or send application-level heartbeats (Kafka and database drivers do this). Always align idle timeouts across client, server, load balancers and NATs.

## Half-open and silent failures

If a peer machine crashes or a cable is cut, no FIN or RST is sent. A sender keeps waiting, retransmitting with backoff until the OS gives up (possibly many minutes). Without timeouts a thread can block for a long time on a dead peer. This is why **every** socket needs a connect timeout and a read timeout (`SO_TIMEOUT`), and why health checks and heartbeats exist.

## UDP and QUIC in one paragraph

UDP is connectionless, message-oriented and unreliable: no handshake, no retransmission, no ordering. It suits DNS queries, real-time media and as a base for QUIC. **QUIC** (RFC 9000) implements reliability, congestion control and TLS 1.3 itself over UDP, with independent streams, which avoids TCP's head-of-line blocking. HTTP/3 runs on QUIC. See [HTTP versions](http-versions.md).

## TCP head-of-line blocking

TCP delivers one ordered byte stream. If one segment is lost, all later bytes, even ones that arrived, wait until the gap is filled. HTTP/2 multiplexes many requests on one TCP connection, so a single lost packet stalls all of them. This is the main motivation for HTTP/3.

## Real-world backend examples

- **Database and Redis connection pools** exist partly because TCP (and TLS and authentication) setup per query is too expensive. See [Connection Pooling](../04-databases/connection-pooling.md).
- **Kafka clients** keep long-lived connections to brokers and rely on request timeouts and heartbeats, not on TCP to detect failures.
- **Microservice calls with a client created per request** (a common bug) cause port exhaustion and `TIME_WAIT` growth under load.
- **Idle connection drops** between a service and a database behind a NAT or firewall cause "connection reset" on the first query after quiet periods. Pool settings such as `maxLifetime` and keep-alive queries mitigate this.

Java socket options you should recognise:

```java
try (Socket socket = new Socket()) {
    socket.setTcpNoDelay(true);        // disable Nagle's algorithm
    socket.setKeepAlive(true);         // enable TCP keep-alive probes
    socket.setSoTimeout(3_000);        // read timeout (blocks at most 3 s)
    socket.connect(new InetSocketAddress("psp.example.com", 443), 500); // connect timeout
}
```

In practice you configure these through your HTTP client or driver, not by hand.

## Failure scenarios and edge cases

| Scenario | Mechanism | Mitigation |
|---|---|---|
| `Cannot assign requested address` under load | Ephemeral port exhaustion from many `TIME_WAIT` sockets | Reuse connections, widen range, add destination IPs |
| Thousands of `CLOSE_WAIT` | Application never closes sockets | Fix leaks, use try-with-resources, consume response bodies |
| First request after idle fails with reset | Middlebox dropped the idle flow | Idle eviction shorter than middlebox timeout, validate on borrow |
| Requests hang for minutes | Dead peer, no timeout set | Connect and read timeouts, heartbeats |
| New deployment slow for first requests | Cold connections and slow start, JIT warmup | Warm-up traffic, connection pre-warming, readiness gating |
| Burst of connection refused at peak | Accept queue full | Raise capacity, fix slow accept, shed load |
| Latency stalls of about 40 ms on small writes | Nagle plus delayed ACK interaction | `TCP_NODELAY`, batch writes |

## Performance and scalability considerations

- **Fewer, longer-lived connections** beat many short ones (pooling, HTTP/2).
- **RTT dominates small requests.** Co-locate chatty services, batch calls, reduce sequential round trips.
- **Buffer and window sizes** govern throughput on high-latency links. Rarely tuned at the application level.
- **File descriptor limits** cap open connections per process (`ulimit -n`). Raise for high-fan-in servers.
- **Large numbers of idle connections** are cheap in the kernel but each costs memory and, in thread-per-connection servers, a thread.

## Trade-offs and alternatives

| Choice | Benefit | Cost |
|---|---|---|
| TCP | Reliable, ordered, universal, firewall-friendly | Setup RTT, head-of-line blocking, ossified in middleboxes |
| UDP | No setup, low latency, application controls reliability | You build reliability yourself |
| QUIC | Fast setup, no cross-stream HOL blocking, connection migration | UDP may be blocked or rate limited, more CPU, newer tooling |
| Long-lived connections | Amortised setup, warm congestion window | Harder load balancing, idle-timeout management |

## Common mistakes and misconceptions

- **"TCP guarantees delivery."** It guarantees delivery *or an error* while the connection lives. A write that returned success has only reached the local kernel buffer. Application-level acknowledgments are still needed for business guarantees.
- **"A successful `send` means the peer processed it."** No. It means data was handed to the OS.
- **Confusing HTTP keep-alive with TCP keep-alive.**
- **"`TIME_WAIT` is a bug to eliminate."** It is a protocol safety feature. Reduce *causes* (short-lived connections), not the state itself.
- **"Port 443 on the server limits connections to 65,535."** Limits apply per 4-tuple. A server can hold many more connections than 65,535 in total because clients differ. The limit hits a *client* connecting to a single destination IP and port.
- **Treating timeouts as optional.**

## Interview questions

<details>
<summary>1. Explain the TCP three-way handshake and why it is three steps.</summary>

The client sends SYN with its initial sequence number. The server replies SYN-ACK, acknowledging the client's number and supplying its own. The client sends ACK. Each side must both announce its own initial sequence number and have it acknowledged; the server's SYN and ACK are combined in one segment, so four logical messages take three packets. The sequence numbers matter because they identify bytes for reliable, ordered delivery and make it hard for an off-path attacker or an old duplicate packet to hijack or confuse a connection.
</details>

<details>
<summary>2. What is TIME_WAIT, and why can it cause outages?</summary>

It is the state the active closer holds for 2×MSL (60 s on Linux) after closing, so late packets from the old connection don't corrupt a new one and the final ACK can be retransmitted. A client that makes many short connections to the same destination accumulates `TIME_WAIT` entries, and because the 4-tuple differs only by source port it can exhaust the ephemeral port range, causing `Cannot assign requested address`. Fix by reusing connections via pooling and keep-alive, not by disabling the protection.
</details>

<details>
<summary>3. A service shows thousands of CLOSE_WAIT sockets. What is wrong?</summary>

The remote side closed (sent FIN), but the local application never called `close()`. It is an application-level resource leak, such as not closing HTTP responses or streams, or a pool that never returns connections. Take a thread dump and heap dump to find who holds the sockets, review try-with-resources usage, and ensure response bodies are fully consumed or closed.
</details>

<details>
<summary>4. Flow control vs congestion control?</summary>

Flow control protects the *receiver*: it advertises a window of free buffer space and the sender stays within it. Congestion control protects the *network*: the sender maintains a congestion window that grows while ACKs return and shrinks on loss signals. Actual in-flight data is bounded by the minimum of the two.
</details>

<details>
<summary>5. Why do new connections feel slow, and what does that imply for service design?</summary>

A new connection pays the handshake RTT (plus TLS) and starts with a small congestion window (slow start), so early transfers run below link capacity. Warm, reused connections avoid both. In design: pool and reuse connections, keep clients as singletons, prefer HTTP/2 or gRPC between services, and warm up instances before routing traffic.
</details>

<details>
<summary>6. HTTP keep-alive vs TCP keep-alive?</summary>

HTTP keep-alive (persistent connections) keeps a connection open for multiple requests and is an application-layer behaviour with idle timeouts configured in client and server. TCP keep-alive is an OS feature that sends probes on idle connections to detect dead peers, and by default on Linux starts after two hours. They solve different problems and need to be configured so that no layer closes a connection that another layer still considers usable.
</details>

<details>
<summary>7. Does TCP guarantee that the other side processed my data?</summary>

No. TCP guarantees ordered, reliable byte delivery to the peer's TCP stack while the connection survives. It says nothing about whether the application read, parsed, or committed the data. If the connection breaks after you send, you cannot tell whether the peer processed it. That is why business protocols need acknowledgments, idempotency keys and reconciliation.
</details>

<details>
<summary>8. Why does HTTP/2 over TCP still suffer from head-of-line blocking?</summary>

HTTP/2 multiplexes streams at the application layer, but TCP sees a single ordered byte stream. A lost segment blocks delivery of everything after it, including data for unrelated streams. HTTP/3 over QUIC moves reliability to per-stream, so a loss only stalls the affected stream.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Under load test, your payment service starts failing with "Cannot assign requested address" when calling a fraud-check service. Diagnose.</summary>

Likely ephemeral port exhaustion. The service opens a new TCP connection per call (maybe a new HTTP client per request), the connections close from its side, and each leaves a `TIME_WAIT` socket for 60 s. With one destination IP and port, the only varying part of the 4-tuple is the source port, which runs out. Confirm with `ss -s` and counting `TIME_WAIT`. Fix: share a single pooled HTTP client with keep-alive, size the pool, and only then consider widening `ip_local_port_range`.
</details>

<details>
<summary>Scenario B: The first DB query after a quiet night fails with "connection reset", then subsequent queries succeed. Why, and how do you fix it?</summary>

An idle connection in the pool was dropped by a firewall, NAT or load balancer in between, but the pool still lists it as open. The first use sends data on a dead flow and receives RST. Set the pool's `maxLifetime` and idle timeout below the network device's idle timeout, enable keep-alive or connection test queries where the pool supports it, and consider TCP keep-alive tuned shorter than the device timeout. See [Connection Pooling](../04-databases/connection-pooling.md).
</details>

<details>
<summary>Scenario C: A call to a downstream service hangs for minutes after that service's host crashed. What was missing?</summary>

A read timeout. When a host dies abruptly, no FIN or RST arrives. TCP keeps retransmitting until it gives up, which can take many minutes. Set connect and read timeouts on every client, and use health checks, heartbeats and circuit breakers so repeated hangs fail fast. See [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).
</details>

## What an SDE-2 should know

- Handshake and teardown, and what `TIME_WAIT` and `CLOSE_WAIT` signal.
- Flow control vs congestion control, slow start, and why connection reuse matters.
- That success from `send`/`write` does not prove delivery or processing.
- Nagle and `TCP_NODELAY` awareness, HTTP vs TCP keep-alive.
- How to inspect connections (`ss`, `netstat`) and recognise port exhaustion and leaks.
- Why timeouts are mandatory and what happens without them.

## Quick revision summary

- IP is best effort. TCP adds reliable, ordered, flow- and congestion-controlled streams.
- Handshake costs one RTT. Connections are identified by the 4-tuple.
- Active closer holds `TIME_WAIT` (2×MSL). `CLOSE_WAIT` piles mean unclosed sockets in your code.
- Window sizes: rwnd protects the receiver, cwnd protects the network. New connections start slow.
- Packet loss appears as latency. Head-of-line blocking is a TCP property.
- Keep-alive appears at two layers. Align idle timeouts across all layers.
- Dead peers are silent. Always set connect and read timeouts.

## Sources

- RFC 9293, Transmission Control Protocol: https://www.rfc-editor.org/rfc/rfc9293
- RFC 5681, TCP Congestion Control: https://www.rfc-editor.org/rfc/rfc5681
- RFC 6928, Increasing TCP's Initial Window: https://www.rfc-editor.org/rfc/rfc6928
- RFC 9000, QUIC: https://www.rfc-editor.org/rfc/rfc9000
- Linux `tcp(7)` manual page: https://man7.org/linux/man-pages/man7/tcp.7.html
- Linux `listen(2)` manual page (backlog and `somaxconn`): https://man7.org/linux/man-pages/man2/listen.2.html
- Java `Socket` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/net/Socket.html
