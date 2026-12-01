# DNS and TLS

**Priority: Must know.** Both are invisible when they work and are the cause of some of the most confusing production incidents when they do not: stale records after a failover, certificates that expired at 3 a.m., mutual TLS misconfigurations between services.

## Part 1: DNS

## What it is and why it exists

The **Domain Name System** maps human-readable names (`api.example.com`) to data, most commonly IP addresses. Hard-coded IPs would make failover, migration and load distribution impossible, so DNS adds a level of indirection that operators can change without touching clients.

## How resolution works

```mermaid
sequenceDiagram
    participant App as Application / OS stub resolver
    participant R as Recursive resolver (ISP, VPC, 8.8.8.8)
    participant Root as Root servers
    participant TLD as .com TLD servers
    participant Auth as Authoritative server for example.com

    App->>R: A record for api.example.com?
    Note over R: Cache miss
    R->>Root: api.example.com?
    Root-->>R: Ask the .com TLD servers
    R->>TLD: api.example.com?
    TLD-->>R: Ask example.com's nameservers
    R->>Auth: api.example.com?
    Auth-->>R: 203.0.113.10, TTL 60
    R-->>App: 203.0.113.10 (cached for up to TTL)
```

Roles:

- **Stub resolver:** the small client in your OS or runtime. It asks a configured recursive resolver (`/etc/resolv.conf`).
- **Recursive resolver:** does the legwork and caches results.
- **Authoritative server:** holds the actual records for a zone and is the source of truth.
- **Root and TLD servers:** delegate downwards ("for `.com`, ask these servers").

## Record types you must know

| Type | Meaning | Example use |
|---|---|---|
| A / AAAA | Name to IPv4 / IPv6 address | `api.example.com -> 203.0.113.10` |
| CNAME | Alias to another name | `www -> lb-123.elb.amazonaws.com` |
| NS | Delegates a zone to nameservers | |
| MX | Mail servers | |
| TXT | Arbitrary text | Domain ownership, SPF, verification |
| SRV | Host and port for a service | Service discovery (for example in Kubernetes headless services) |
| PTR | Reverse lookup, IP to name | |

A CNAME cannot coexist with other records at the same name, which is why a zone apex (`example.com`) cannot be a plain CNAME. Providers offer "ALIAS" or "ANAME" features to work around this.

## TTL and caching

Each record carries a **TTL**: how long resolvers may cache it. There are several caches in a typical path: the application runtime, the OS, the recursive resolver, sometimes a local DNS agent. Each can hold a record for up to the TTL (or longer if misconfigured). **Negative responses** (name does not exist) are also cached.

Implications:

- **DNS failover is not instant.** If you move traffic by changing a record with TTL 300, some clients keep the old IP for up to five minutes, and misbehaving resolvers longer. Lower the TTL *before* a planned migration, not during.
- **Short TTLs raise resolver load and add lookup latency** for cache misses.
- **DNS-based load balancing** (multiple A records, round robin, geo or latency-based answers) is coarse. It cannot react to a backend failure faster than TTL and clients, and does not know about load. Health-checked managed DNS helps.

## DNS in the JVM and in Kubernetes

- **JVM caching.** Java caches successful lookups. The behaviour is controlled by the security properties `networkaddress.cache.ttl` and `networkaddress.cache.negative.ttl`. Per the Java networking documentation, the default is **-1 (cache forever) if a security manager is installed**, and **implementation-specific** otherwise (OpenJDK commonly uses a short period such as 30 seconds, so **verify** for your JDK and distribution). If a runtime caches indefinitely, a DNS-based failover never reaches your service. Set the property explicitly for services that depend on DNS for failover, such as managed database endpoints.
- **Connection pools hide DNS.** An established pooled connection keeps talking to the old IP regardless of DNS changes. Rotate connections with a maximum lifetime so they re-resolve.
- **Kubernetes.** Pods resolve `service-name.namespace.svc.cluster.local` via the cluster DNS (CoreDNS). The default pod `ndots:5` setting makes the resolver try several search-domain suffixes before an absolute name, so a lookup for an external name such as `api.stripe.com` can trigger multiple failed queries first, adding latency. Use fully qualified names with a trailing dot, or tune `ndots`, for latency-sensitive external calls.

## DNS failure scenarios

| Scenario | Effect | Mitigation |
|---|---|---|
| Resolver or authoritative outage | Name lookups fail for uncached names | Multiple resolvers, multiple DNS providers, sensible TTLs |
| Stale record after failover | Traffic goes to a dead or old host | Low TTL ahead of change, rotate pooled connections |
| JVM caches forever | Failover never takes effect | Set `networkaddress.cache.ttl` |
| Slow lookups in containers | Extra search-domain queries | Reduce `ndots`, FQDNs, node-local DNS cache |
| DNS used as service discovery with long TTL | Clients keep dead instances | Use a registry or load balancer with health checks. See [Service Discovery](../07-distributed-systems/discovery-load-balancing.md) |
| DNS spoofing or cache poisoning | Clients directed to attacker | DNSSEC, TLS certificate validation (the real protection for your traffic) |

DNS traditionally uses UDP port 53, falling back to TCP for large responses. DNS over HTTPS and over TLS encrypt lookups between client and resolver.

## Part 2: TLS

## What it is and why it exists

**Transport Layer Security** provides three properties for a connection:

1. **Confidentiality:** an eavesdropper cannot read the data (symmetric encryption).
2. **Integrity:** tampering is detected (authenticated encryption, MACs).
3. **Authentication:** the client verifies it is talking to the genuine server, using certificates. Optionally the server also verifies the client (**mutual TLS, mTLS**).

HTTPS is HTTP over TLS. Plain TCP gives none of this. On the open internet, TLS also defeats on-path modification and downgrade attacks, which matters for payment traffic and is mandatory for PCI DSS cardholder data in transit.

## Building blocks

| Concept | Role |
|---|---|
| Asymmetric cryptography (RSA, ECDSA, key exchange such as ECDHE) | Authenticate the server and agree on a shared secret without sending it |
| Symmetric cryptography (AES-GCM, ChaCha20-Poly1305) | Fast bulk encryption of application data after the handshake |
| Certificate | Binds a public key to a name, signed by a certificate authority (CA) |
| CA chain | Server cert, intermediate CA(s), root CA. Roots are trusted via the client's trust store |
| Forward secrecy | Using ephemeral key exchange (ECDHE) so that stealing the server's long-term private key later does not decrypt recorded past traffic |
| SNI | Client sends the hostname in the handshake so one IP can serve many certificates |
| ALPN | Negotiates the application protocol (`h2`, `http/1.1`) during the handshake |

## TLS 1.3 handshake

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: ClientHello (versions, ciphers, key share, SNI, ALPN)
    S->>C: ServerHello (chosen cipher, key share)
    S->>C: Certificate, CertificateVerify, Finished (encrypted)
    C->>S: Finished
    Note over C,S: 1 round trip, then application data
    C->>S: HTTP request (encrypted)
```

Steps in plain words:

1. The client proposes parameters and already sends its half of an ephemeral key exchange.
2. The server picks parameters, sends its half, then proves its identity: it presents a certificate and signs the handshake transcript with the matching private key.
3. Both sides derive the same session keys from the key exchange. Everything after ServerHello is encrypted.
4. The client validates the certificate chain (signature chain up to a trusted root, validity dates, hostname match, revocation policy) and the signature.

**TLS 1.2** needs two round trips and supports legacy cipher suites, including some without forward secrecy. TLS 1.3 removed weak algorithms, mandates forward secrecy and encrypts more of the handshake. Prefer 1.3, allow 1.2 for compatibility, disable 1.0 and 1.1.

### Session resumption and 0-RTT

A returning client can **resume** with a previously issued ticket to skip full authentication and shorten the handshake. TLS 1.3 also allows **0-RTT early data**, sending application data in the first flight. It can be **replayed** by an attacker, so it must only carry idempotent, safe requests. For payments, do not accept 0-RTT for state-changing endpoints.

## Certificate validation: what the client checks

1. The chain builds to a root in the client's trust store.
2. Each certificate is within its validity period and correctly signed.
3. The hostname matches the certificate's Subject Alternative Names.
4. The certificate is not revoked (via OCSP or CRLs, with practical caveats; OCSP stapling lets the server provide a fresh signed status).
5. Key usage and constraints are appropriate.

Disabling validation (a "trust all" `TrustManager` or `verify=false`) turns TLS into encryption with no authentication, which is vulnerable to man-in-the-middle attacks. It must never appear in production code.

## TLS termination and mTLS

```mermaid
flowchart LR
    C[Client] -- TLS --> LB[Load balancer / ingress<br/>TLS terminated]
    LB -- "plain HTTP or re-encrypted TLS" --> S[Service]
    S -- mTLS --> D[Downstream service]
```

- **Termination at the edge** offloads crypto and centralises certificates, but traffic behind the edge is clear text unless re-encrypted. Many compliance regimes expect encryption inside the network too.
- **Passthrough** forwards encrypted bytes untouched. The backend terminates TLS, so the balancer cannot inspect HTTP.
- **mTLS** makes both sides present certificates. Service meshes (Istio, Linkerd) automate it between services, giving workload identity and encryption without application code. APIs for banks and payment networks commonly require client certificates.

## Java and Spring Boot specifics

- **Trust store** (certificates you trust) vs **key store** (your own private key and certificate). Confusing these is a classic mistake.
- Standard properties: `javax.net.ssl.trustStore`, `javax.net.ssl.keyStore`. Spring Boot also supports **SSL bundles** (Boot 3.1+) configured under `spring.ssl.bundle`, which can be shared across the server and clients and reloaded.
- Enabling HTTPS on the embedded server:

```yaml
server:
  ssl:
    enabled: true
    bundle: web
spring:
  ssl:
    bundle:
      jks:
        web:
          keystore:
            location: classpath:keystore.p12
            password: ${KEYSTORE_PASSWORD}
            type: PKCS12
```

- Typical errors and meaning:

| Exception message | Usual cause |
|---|---|
| `PKIX path building failed` | Server certificate chain not trusted by the JVM's trust store (private CA, missing intermediate) |
| `No subject alternative names matching` | Hostname does not match the certificate |
| `Received fatal alert: handshake_failure` | No common protocol or cipher, or client certificate problem |
| `certificate_expired` | Expired certificate |

## Failure scenarios and edge cases

| Scenario | Why it happens | Mitigation |
|---|---|---|
| Outage at certificate expiry | Manual renewal forgotten | Automated issuance and renewal (ACME), expiry alerts at 30, 14 and 7 days, certificate inventory |
| Old clients fail after disabling TLS 1.0/1.1 | Protocol removal | Measure client versions before changing |
| Intermediate certificate missing | Server sends only its leaf certificate | Serve the full chain |
| Clock skew | Certificate seems "not yet valid" or expired | NTP everywhere |
| Private CA not trusted in a container | Truststore lacks the CA | Add CA to the image truststore or SSL bundle |
| mTLS rotation breaks calls | Client and server certificates rotated out of sync | Overlap validity, automate, monitor handshake errors |
| Private key leaked | Compromise | Revoke, rotate, keep keys in a KMS/HSM, short lifetimes |

## Performance considerations

- The handshake is the cost, not bulk encryption. AES-GCM runs at very high throughput with hardware support. Reuse connections, support session resumption and enable HTTP/2.
- ECDSA certificates are smaller and faster to use than RSA at equivalent strength.
- Terminating TLS at specialised proxies (or hardware) offloads CPU from application servers.

## Trade-offs

| Choice | Pros | Cons |
|---|---|---|
| Terminate at edge only | Simple, central cert management, L7 visibility | Plain text internally unless re-encrypted |
| End-to-end TLS / mTLS | Strong zero-trust posture, workload identity | Cert lifecycle complexity, extra CPU, harder debugging |
| Short-lived certificates | Limits damage from key theft | Needs automation |
| Allow TLS 1.2 alongside 1.3 | Compatibility | Wider attack surface, weaker suites unless pinned |

## Common mistakes and misconceptions

- **"HTTPS makes the API secure."** It protects the channel. It does not authenticate users, authorise actions or stop injection.
- **"Encryption equals authentication."** Without certificate validation, you may be encrypting traffic *to the attacker*.
- **"DNS changes take effect immediately."** They take effect as caches expire.
- **Using a trust-all `TrustManager` to make an error go away.** Fix the trust chain instead.
- **Confusing key store and trust store.**
- **"CNAME at the apex is fine."** Not valid DNS for a zone apex.
- **Assuming HTTPS hides the hostname.** SNI usually reveals it unless Encrypted Client Hello is in use.

## Interview questions

<details>
<summary>1. Walk through DNS resolution for api.example.com, and where caching happens.</summary>

The application or OS stub resolver checks its cache, then asks a recursive resolver. If that has no cached answer, it queries a root server, which refers it to the TLD servers for `.com`, which refer it to the authoritative servers for `example.com`, which return the record with a TTL. Results are cached at the runtime (JVM), the OS, and the recursive resolver, each for up to the TTL. Negative answers are also cached. This is why DNS failover takes at least TTL to propagate and why long-lived pooled connections ignore DNS changes entirely.
</details>

<details>
<summary>2. You failed over a database by repointing a DNS record, but some app instances still talk to the old primary. Why?</summary>

Possible causes: JVM-level caching of the resolved IP (`networkaddress.cache.ttl`), the resolver or OS honouring the old TTL, and most commonly **existing pooled connections** that never re-resolve. Mitigate with a low TTL set in advance, a bounded JVM cache, connection `maxLifetime` so connections cycle, and driver-level failover awareness (for example the MongoDB driver discovers replica set topology itself and does not rely on DNS for primaries).
</details>

<details>
<summary>3. Describe the TLS 1.3 handshake and what it achieves.</summary>

The client sends a ClientHello containing supported versions and ciphers, an ephemeral key share, SNI and ALPN. The server answers with its chosen parameters and key share, then sends its certificate and a signature over the handshake transcript, proving it owns the private key. Both derive the same symmetric keys from the ephemeral key exchange. The client validates the chain, hostname and signature, and finishes. One round trip later, application data flows encrypted with authenticated encryption. Ephemeral keys give forward secrecy.
</details>

<details>
<summary>4. What is forward secrecy and why does it matter?</summary>

Session keys come from an ephemeral key exchange, not encrypted under the server's long-term private key. If the long-term key is stolen later, previously recorded traffic still cannot be decrypted. It limits the blast radius of key compromise. TLS 1.3 mandates it.
</details>

<details>
<summary>5. TLS 1.2 vs 1.3: main differences?</summary>

1.3 completes in one round trip (1.2 needs two), removes legacy and weak algorithms (RSA key exchange, CBC modes, SHA-1 usage, compression, renegotiation), mandates forward secrecy and encrypts more of the handshake including the certificate. It adds optional 0-RTT early data, which is replayable.
</details>

<details>
<summary>6. What is mTLS and when would you use it?</summary>

Both client and server authenticate with certificates. Use it for service-to-service authentication inside a cluster (often via a service mesh), for B2B and bank integrations that require client certificates, and as a layer in zero-trust networks. It authenticates the *workload* or partner, not the end user, so it complements user-level tokens (see [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)).
</details>

<details>
<summary>7. What does "PKIX path building failed" mean and how do you fix it properly?</summary>

The JVM could not build a chain from the server's certificate to a root in its trust store. Typical reasons are a private or corporate CA not in the truststore, or a server that omits the intermediate certificate. Fix by importing the correct CA into the truststore (or an SSL bundle), or by fixing the server to send the full chain. Do not disable verification.
</details>

<details>
<summary>8. Why is 0-RTT dangerous for payment APIs?</summary>

Early data is not protected against replay: an attacker who captures the first flight can resend it. A replayed `POST /payments` could be processed twice. Servers should accept 0-RTT only for idempotent, safe requests (or disable it), and payment endpoints should be idempotent regardless, using idempotency keys.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: At 02:10 on a Sunday every call from your service to a partner bank fails with handshake errors. Nothing was deployed. What do you suspect and how do you prevent it?</summary>

Certificate expiry (theirs or yours, including a client certificate for mTLS) or a CA or intermediate change. Confirm with `openssl s_client -connect host:443 -servername host` and read the validity dates and chain, and the JVM's exception message. Prevention: certificate inventory with owners, automated renewal where possible, expiry monitoring and alerting with long lead times, a runbook for emergency rotation, and a staged rollout for CA changes.
</details>

<details>
<summary>Scenario B: Security asks you to encrypt all east-west traffic. What options exist and what are the trade-offs?</summary>

Application-level TLS per service (Spring SSL bundles) gives control but means certificate management in each service. A service mesh (Istio, Linkerd) provides automatic mTLS through sidecars or ambient mode with identity and rotation handled by the platform, at the cost of operational complexity and resource overhead. Terminating at the ingress and re-encrypting to pods is a partial option. Pick based on team maturity, number of services and compliance needs.
</details>

<details>
<summary>Scenario C: Latency to an external API is 150 ms higher from your Kubernetes pods than from your laptop. DNS is suspected.</summary>

Check `ndots:5` behaviour, which causes several failed search-domain lookups before the real one, and CoreDNS load or throttling. Measure with `dig` and `time` inside the pod, compare with a trailing-dot FQDN, and look at CoreDNS metrics. Mitigate with FQDN calls, a lower `ndots` in the pod `dnsConfig`, NodeLocal DNSCache, and a connection pool so lookups are rare.
</details>

## What an SDE-2 should know

- The resolution chain, record types, TTL and why DNS changes are not instant.
- JVM and connection pool interplay with DNS changes.
- What TLS gives you, the 1.3 handshake, certificates and chain validation, forward secrecy.
- Termination vs passthrough vs mTLS, and when each is appropriate.
- How to read common Java TLS errors and diagnose with `openssl s_client`.
- Certificate lifecycle as an operational risk.

## Quick revision summary

- DNS maps names to records. Layers of cache obey TTL. Failover via DNS is slow and ignored by pooled connections.
- TTL strategy: lower in advance, raise later. JVM caching can override intent.
- TLS = confidentiality, integrity, authentication. Certificates bind keys to names via CA chains.
- TLS 1.3: 1 RTT, forward secrecy mandatory, weak crypto removed. 0-RTT is replayable.
- Never disable certificate validation. Distinguish key store from trust store.
- mTLS authenticates workloads. Automate certificate rotation and alert on expiry.

## Sources

- RFC 1034 and RFC 1035, Domain Names: https://www.rfc-editor.org/rfc/rfc1034 and https://www.rfc-editor.org/rfc/rfc1035
- RFC 8446, TLS 1.3: https://www.rfc-editor.org/rfc/rfc8446
- RFC 5246, TLS 1.2: https://www.rfc-editor.org/rfc/rfc5246
- Spring Boot reference, SSL (SSL bundles): https://docs.spring.io/spring-boot/reference/features/ssl.html
- Java networking properties (`networkaddress.cache.ttl`): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/net/doc-files/net-properties.html
- Kubernetes, DNS for Services and Pods: https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/
- Mozilla server-side TLS guidance: https://wiki.mozilla.org/Security/Server_Side_TLS
