# Connection Pooling

**Priority: Must know.** Pool exhaustion is one of the most common causes of backend outages, and "how big should the pool be?" is a favourite question. Its answer is counter-intuitive: usually smaller than you think. This chapter covers HikariCP (Spring Boot's default), sizing, the timeouts that matter, external poolers such as PgBouncer, and how to diagnose exhaustion.

## What it is and why it exists

A **connection pool** keeps a set of open database connections and lends them to application threads, which return them when done instead of closing them.

Opening a connection is expensive:

1. TCP handshake (and TLS handshake if encrypted). See [TCP/IP](../01-fundamentals/tcp-ip.md) and [DNS and TLS](../01-fundamentals/dns-tls.md).
2. Authentication (for example SCRAM-SHA-256 in PostgreSQL, which deliberately costs CPU).
3. Backend setup: in **PostgreSQL a new OS process is forked per connection**, with its own memory and caches. In MySQL a thread is created or reused.
4. Session initialisation (setting time zone, search path, isolation level).

This costs from a few milliseconds to tens of milliseconds, comparable to or larger than the query itself. A pool removes it from the request path and, just as importantly, **caps the number of concurrent connections** the database must handle.

## How a pool works

```mermaid
sequenceDiagram
    participant T as Request thread
    participant P as HikariCP
    participant DB as Database
    T->>P: getConnection()
    alt idle connection available
        P-->>T: borrowed connection (proxy)
    else pool below max
        P->>DB: open new connection
        P-->>T: new connection
    else pool at max
        T->>T: wait up to connectionTimeout
        P-->>T: connection when one is returned,<br/>or SQLTransientConnectionException
    end
    T->>DB: queries (inside transaction)
    T->>P: close() returns it to the pool
    P->>P: reset state (autocommit, isolation, read-only)
```

- The application receives a **proxy**. Calling `close()` returns the connection to the pool instead of closing the socket.
- On return, the pool restores session state that the borrower changed (auto-commit, transaction isolation, read-only flag, catalog/schema) and rolls back any uncommitted work.
- The pool validates connections (JDBC4 `isValid()`), retires them after `maxLifetime`, and removes idle ones after `idleTimeout`.
- In Spring, you never call `getConnection()` directly. The transaction manager borrows a connection when a transaction starts (or on first use) and returns it when the transaction completes. **The connection is held for the entire transaction.**

## HikariCP settings that matter

Spring Boot uses HikariCP by default (`spring.datasource.hikari.*`).

| Property | Default | Meaning and guidance |
|---|---|---|
| `maximumPoolSize` | 10 | Upper bound on connections (idle + in use). The most important setting |
| `minimumIdle` | Same as `maximumPoolSize` | HikariCP recommends leaving it unset so the pool is fixed-size, which avoids reconnect bursts during spikes |
| `connectionTimeout` | 30,000 ms | How long `getConnection()` waits before throwing `SQLTransientConnectionException: Connection is not available, request timed out after 30000ms`. 30 s is too long for an API whose callers time out at 3 s. Set it to fail fast (for example 1–3 s) so requests get a quick 503 instead of hanging |
| `maxLifetime` | 1,800,000 ms (30 min) | Retire connections after this age. Set it a few seconds to minutes **shorter than any database or network idle or lifetime limit** (DB `wait_timeout`, proxies, NAT and firewall timeouts) |
| `idleTimeout` | 600,000 ms (10 min) | Remove idle connections above `minimumIdle`. Only matters when the pool is not fixed-size |
| `keepaliveTime` | Version-dependent (**verify**: recent HikariCP versions default to 2 minutes, older ones disabled it) | Periodically pings idle connections to stop middleboxes dropping them |
| `leakDetectionThreshold` | 0 (off) | Logs a stack trace if a connection is held longer than this. Useful in staging and when hunting leaks (for example 10–30 s) |
| `validationTimeout` | 5,000 ms | Max time for validity checks |

```yaml
spring:
  datasource:
    url: jdbc:postgresql://db:5432/payments?reWriteBatchedInserts=true
    hikari:
      pool-name: payments-db
      maximum-pool-size: 20
      connection-timeout: 2000      # fail fast, return 503 upstream
      max-lifetime: 1500000         # 25 min, below infra idle limits
      leak-detection-threshold: 20000
```

Defaults for `keepaliveTime` and other properties have changed across HikariCP releases. Check the README for the version your Spring Boot release bundles.

## Sizing the pool

### Why bigger is not better

A database can only execute as many queries in parallel as it has CPU cores and I/O capacity. Beyond that, extra active connections add context switching, lock contention, cache thrashing and memory use. **Throughput flattens and latency rises as you add connections past the sweet spot.** The HikariCP wiki "About Pool Sizing" demonstrates this and quotes a PostgreSQL-community starting formula:

```
connections = (core_count × 2) + effective_spindle_count
```

For a database server with 8 cores and SSD storage, that suggests a total in the order of 16–20 active connections, across **all** application instances. The formula is a starting point from the PostgreSQL wiki, not a law. Measure.

### Little's Law for the application side

```
required connections ≈ queries per second × average connection hold time
```

If a service runs 500 transactions/s and each holds a connection for 10 ms, it needs about 5 connections on average. With a 20 ms tail and bursts, 10–15 suffices. If transactions hold connections for 200 ms (because they call a remote API inside the transaction), the same load needs 100. **The best way to need fewer connections is to hold each one for less time.**

### The multiplication problem

```
total connections = instances × pool size (+ other services, jobs, migrations, admin tools)
```

20 pods × 20 connections = 400 connections, far above PostgreSQL's default `max_connections` of 100 and far past the sweet spot. When the service autoscales during a spike, it can exhaust the database's connection limit at the worst possible time (`FATAL: sorry, too many clients already`, or MySQL `Too many connections`).

Strategies:

- Small per-instance pools (often 5–20), sized from measurements.
- Cap autoscaling, or account for the connection budget in the HPA maximum.
- Put an external pooler between many application instances and the database.

## External poolers: PgBouncer, RDS Proxy, ProxySQL

```mermaid
flowchart LR
    subgraph Pods
      A1[App pod 1<br/>Hikari 10] --> PB
      A2[App pod 2<br/>Hikari 10] --> PB
      A3[App pod N<br/>Hikari 10] --> PB
    end
    PB[PgBouncer<br/>transaction pooling] -->|~20 server connections| DB[(PostgreSQL)]
```

**PgBouncer** pooling modes:

| Mode | Server connection assigned for | Compatibility |
|---|---|---|
| Session | The whole client session | Everything works. Little multiplexing benefit |
| **Transaction** | One transaction | Most common. **Breaks session state**: `SET` without `LOCAL`, session advisory locks, `LISTEN/NOTIFY`, temporary tables across transactions, and historically server-side prepared statements (PgBouncer 1.21+ added prepared statement support in transaction mode via `max_prepared_statements`). With older versions, disable server prepares in PgJDBC (`prepareThreshold=0`) |
| Statement | One statement | No multi-statement transactions. Rarely used |

Managed alternatives: **AWS RDS Proxy** (PostgreSQL and MySQL), **ProxySQL** for MySQL (also does query routing and read/write splitting). With an external pooler you still keep a small Hikari pool in the application to avoid per-request connects to the pooler.

## What exhausts pools in practice

| Cause | Mechanism | Fix |
|---|---|---|
| **Remote calls inside a transaction** | `@Transactional` method calls a PSP or another service, holding a connection for seconds | Do remote calls outside the transaction. Use the outbox pattern for side effects |
| Long transactions | Large batch updates, report queries on the primary | Chunk batches, move reports to replicas |
| Slow queries | Missing indexes, plan regressions | [Query optimization](query-optimization.md), statement timeouts |
| Lock waits | Blocked transactions still hold connections | [Locks](locks-mvcc.md), lock timeouts |
| **Connection leaks** | Code obtaining connections outside Spring's management and never closing them (`DataSource.getConnection()` without try-with-resources, unclosed `ResultSet` streams) | try-with-resources, `leakDetectionThreshold` |
| Open Session in View | `spring.jpa.open-in-view` is **true by default** in Spring Boot (it logs a warning at startup). The persistence context stays open for the entire web request so lazy loading works in views, and a JDBC connection obtained during the request can stay associated with it until the response is rendered | Set `spring.jpa.open-in-view=false` and fetch what you need in the service layer |
| Too many threads competing | 200 Tomcat threads or thousands of virtual threads for a 10-connection pool | Bulkheads, rate limits, fast-failing `connectionTimeout`. See [Virtual Threads](../02-java-jvm/virtual-threads.md) |
| Nested transactions in separate connections | `REQUIRES_NEW` inside a transaction borrows a second connection while holding the first. Under load, every thread holds one and waits for a second: **pool deadlock** | Avoid `REQUIRES_NEW` on hot paths, or size accordingly. See [Transactions](../03-spring-boot/transactions.md) |

## Monitoring

HikariCP publishes Micrometer metrics (exposed through Actuator and Prometheus):

| Metric | Watch for |
|---|---|
| `hikaricp_connections_active` | Near max for sustained periods means saturation |
| `hikaricp_connections_pending` | Threads waiting for a connection. **Any sustained value above 0 is an early warning** |
| `hikaricp_connections_acquire_seconds` | Time to borrow. Rising means contention |
| `hikaricp_connections_usage_seconds` | How long connections are held. The lever for sizing |
| `hikaricp_connections_timeout_total` | Borrow timeouts: user-visible failures |
| `hikaricp_connections_creation_seconds` | Slow connection creation (DNS, TLS, auth, DB load) |

On the database side: PostgreSQL `pg_stat_activity` (counts by state, especially `idle in transaction`), MySQL `SHOW PROCESSLIST` and `Threads_connected`.

## Real-world backend examples

- **Payment API during a PSP slowdown:** `authorize()` ran inside `@Transactional`, so each slow PSP call held a DB connection for 8 s. The 20-connection pool exhausted in seconds, and unrelated endpoints (balance reads) failed too. Fix: split into a short transaction to persist intent, a call to the PSP outside any transaction, and a second short transaction to record the result.
- **Autoscaling storm:** HPA scaled from 10 to 40 pods on a traffic spike. 40 × 20 = 800 connection attempts overwhelmed PostgreSQL (`max_connections=500`). Fix: PgBouncer in transaction mode, per-pod pool reduced to 10, and HPA max aligned to the connection budget.
- **Overnight "connection reset" errors:** a cloud NAT dropped idle connections after 350 s. Setting `keepaliveTime` and a `maxLifetime` below the limit fixed it.

## Failure scenarios and edge cases

| Symptom | Likely cause | Diagnosis |
|---|---|---|
| `Connection is not available, request timed out after Nms` | Pool exhausted | Pending and usage metrics, thread dumps showing threads in `HikariPool.getConnection`, DB activity |
| `FATAL: too many connections` / `Too many connections` | Sum of pools exceeds the DB limit | Count instances × pool size, jobs, admin tools |
| `Connection reset` / `broken pipe` after idle periods | Middlebox or DB closed idle connections | `maxLifetime`, `keepaliveTime` below the limits |
| Connections pinned to an old primary after failover | DNS changed but pooled connections didn't | Short `maxLifetime`, driver failover support, see [DNS and TLS](../01-fundamentals/dns-tls.md) |
| Slow startup, failed health checks | Pool initialisation blocking on an unavailable DB | `initializationFailTimeout`, readiness probes that check DB properly |
| Leak warnings in logs | Code holding connections past the threshold | Stack trace in the warning points at the borrower |

## Trade-offs

| Decision | Option A | Option B |
|---|---|---|
| Pool size | Small: less DB contention, risk of waits | Large: fewer waits, more DB contention and memory |
| `connectionTimeout` | Short: fail fast, shed load | Long: fewer errors, requests pile up and time out upstream anyway |
| Fixed vs elastic pool | Fixed: predictable, no reconnect storms | Elastic: fewer idle connections during quiet periods |
| App pool only vs external pooler | Simple | Needed with many instances. Transaction-mode limitations |

## Common mistakes and misconceptions

- **"More connections = more throughput."**
- **Sizing per instance without multiplying by instance count.**
- **Leaving `connectionTimeout` at 30 s** behind a 5 s API gateway timeout.
- **Remote calls inside transactions.**
- **Ignoring Open Session in View.**
- **`maxLifetime` longer than infrastructure timeouts.**
- **Using session-level features through PgBouncer transaction mode.**
- **Treating pool exhaustion as the root cause.** It is a symptom of slow or long-held connections.

## Interview questions

<details>
<summary>1. Why do we need a connection pool?</summary>

Creating a database connection is expensive: TCP and TLS handshakes, authentication, and backend setup (a forked process in PostgreSQL). Doing that per request adds latency and load. A pool reuses connections and, equally important, caps concurrency against the database so it isn't overwhelmed. It also handles validation, lifetime and state reset.
</details>

<details>
<summary>2. How do you size a connection pool?</summary>

Start from the database's capacity, not the application's thread count: roughly `cores × 2 + effective spindles` total active connections is a common starting point, shared across all instances. On the application side, use Little's Law: QPS times average connection hold time, plus headroom for bursts. Then load test and watch pending threads, acquire time and DB CPU/latency. Reduce hold time (short transactions, no remote calls inside them) before increasing size, and remember total connections = instances × pool size.
</details>

<details>
<summary>3. What causes "Connection is not available, request timed out after 30000ms"?</summary>

Every connection in the pool was borrowed and none returned within `connectionTimeout`. Root causes are connections held too long: slow queries, lock waits, remote calls inside transactions, long batch transactions, Open Session in View, leaks, or simply more concurrency than the pool can serve. Diagnose with pool metrics, thread dumps (threads waiting in `getConnection` vs the threads holding connections), and database activity views.
</details>

<details>
<summary>4. Why should maxLifetime be shorter than database or network timeouts?</summary>

If the database (`wait_timeout`), a proxy, NAT or firewall closes a connection while the pool still thinks it's usable, the next borrower gets a reset or broken-pipe error. Retiring connections proactively before those limits, and keeping idle ones alive with `keepaliveTime`, avoids these errors. Regular rotation also helps connections pick up DNS changes after failover.
</details>

<details>
<summary>5. What is PgBouncer transaction pooling and what breaks with it?</summary>

PgBouncer assigns a server connection to a client only for the duration of a transaction, so many clients share few server connections. Anything relying on session state breaks: session-level `SET`, session advisory locks, `LISTEN/NOTIFY`, temporary tables across transactions, and server-side prepared statements on PgBouncer versions without prepared statement support.
</details>

<details>
<summary>6. How can REQUIRES_NEW cause a pool deadlock?</summary>

A method in an outer transaction holds one connection, then calls a `REQUIRES_NEW` method that suspends the outer transaction and borrows a second connection. Under load, if every pool connection is held by an outer transaction waiting for a second connection, nobody can proceed until `connectionTimeout` expires.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Your service has 30 pods with a pool of 20 each. The DBA reports 600 connections and high CPU from connection churn. What do you change?</summary>

Measure actual concurrency need per pod (active connections p99), then shrink pools to match (often 5–10). Introduce PgBouncer or RDS Proxy if instances must scale further, fix any long-held connections, and align HPA max replicas with the connection budget. Use a fixed-size pool to avoid churn.
</details>

<details>
<summary>Scenario B: During a downstream outage, the whole payment service becomes unavailable, including endpoints that never call the downstream.</summary>

Requests calling the slow downstream hold DB connections (remote call inside a transaction) and Tomcat threads, starving everything else. Move the remote call out of the transaction, add a timeout and circuit breaker, isolate the downstream with a bulkhead, and set a short `connectionTimeout` so other endpoints fail fast instead of piling up.
</details>

## What an SDE-2 should know

- Why pooling exists: setup cost and concurrency control.
- HikariCP's key settings and sensible values, especially `maximumPoolSize`, `connectionTimeout` and `maxLifetime`.
- Sizing from DB capacity and Little's Law, and the instances × pool multiplication.
- What exhausts pools, how to diagnose it with metrics and thread dumps.
- External poolers and transaction-mode caveats.
- Open Session in View and `REQUIRES_NEW` pitfalls.

## Quick revision summary

- Pool = reuse expensive connections + cap DB concurrency.
- HikariCP defaults: max 10, `connectionTimeout` 30 s, `maxLifetime` 30 min, `idleTimeout` 10 min. Fixed-size pool recommended.
- Small pools win. Total = instances × pool. DB sweet spot ≈ cores × 2 + spindles.
- Connections are held for the whole transaction. No remote calls inside transactions.
- Watch `pending`, `acquire`, `usage`, `timeout` metrics.
- PgBouncer transaction mode breaks session state. Disable OSIV.

## Sources

- HikariCP README (configuration properties and defaults): https://github.com/brettwooldridge/HikariCP
- HikariCP wiki, About Pool Sizing: https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing
- HikariCP wiki, Down the Rabbit Hole (design): https://github.com/brettwooldridge/HikariCP/wiki/Down-the-Rabbit-Hole
- Spring Boot reference, SQL databases and connection pools: https://docs.spring.io/spring-boot/reference/data/sql.html
- Spring Boot application properties (`spring.jpa.open-in-view`): https://docs.spring.io/spring-boot/appendix/application-properties/index.html
- PostgreSQL wiki, Number of database connections: https://wiki.postgresql.org/wiki/Number_Of_Database_Connections
- PostgreSQL documentation, `max_connections`: https://www.postgresql.org/docs/current/runtime-config-connection.html
- PgBouncer documentation, pooling modes and feature compatibility: https://www.pgbouncer.org/features.html
- PgBouncer configuration (`max_prepared_statements`): https://www.pgbouncer.org/config.html
- AWS RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html
- MySQL 8.0 reference, `max_connections`: https://dev.mysql.com/doc/refman/8.0/en/server-system-variables.html#sysvar_max_connections
