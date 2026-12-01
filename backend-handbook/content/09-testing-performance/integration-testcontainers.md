# Integration Testing and Testcontainers

**Priority: Must know.** For backend services, most production bugs live at the boundaries: SQL, transactions, serialization, message handling, HTTP clients and configuration. Testcontainers lets you test against **real** PostgreSQL, MySQL, MongoDB, Kafka and Redis in Docker, replacing in-memory fakes like H2. This chapter covers how Testcontainers works, lifecycle and speed strategies, WireMock for third-party APIs, data management, and CI concerns. Spring slices and `@ServiceConnection` basics are in [Testing in Spring Boot](../03-spring-boot/spring-testing.md).

## Why real dependencies

| Fake | What it hides |
|---|---|
| H2 instead of PostgreSQL/MySQL | Different SQL dialect, functions, JSON types, locking (`FOR UPDATE SKIP LOCKED`), isolation behaviour, constraint timing, query plans |
| Embedded Mongo or mocks | Index behaviour, transactions (need replica sets), aggregation differences |
| Mocked Kafka | Partitioning, serialization, offsets, rebalances, consumer group behaviour, transactions |
| Mocked HTTP client | Timeouts, connection errors, status mapping, headers, retries |

A test that passes against a fake proves little about production behaviour.

## How Testcontainers works

```mermaid
sequenceDiagram
    participant T as Test JVM
    participant TC as Testcontainers library
    participant D as Docker daemon
    participant R as Ryuk (resource reaper container)
    participant PG as postgres:16-alpine container
    T->>TC: start PostgreSQLContainer
    TC->>D: pull image (cached), create + start container, random host port
    TC->>R: register container for cleanup
    TC->>PG: wait strategy: until "ready to accept connections" / port open
    TC-->>T: JDBC URL, username, password (mapped port)
    T->>PG: run tests
    Note over T,R: JVM exits (even if killed): Ryuk removes the containers
```

- Containers are started through the Docker API (local Docker, Docker Desktop, Podman with Docker API compatibility, or a remote Docker host, or Testcontainers Cloud).
- **Random host ports** avoid collisions. Your code reads the mapped port from the container object.
- **Wait strategies** ensure the service is ready (log message, port listening, HTTP health endpoint).
- **Ryuk** (the resource reaper) removes containers, networks and volumes when the test JVM ends, even after crashes.
- Modules exist for most infrastructure: `postgresql`, `mysql`, `mongodb` (started as a single-node replica set, so transactions work), `kafka` (including the `apache/kafka` KRaft image), `redis` via `GenericContainer` or community modules, `localstack` (AWS), `rabbitmq`, `elasticsearch`, and WireMock via its own module.

## Wiring containers into Spring Boot

### With @ServiceConnection (Spring Boot 3.1+)

```java
@SpringBootTest
@Testcontainers
class LedgerIntegrationTest {

    @Container @ServiceConnection
    static PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:16-alpine");

    @Container @ServiceConnection
    static KafkaContainer kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:3.8.0"));

    @Container @ServiceConnection(name = "redis")
    static GenericContainer<?> redis = new GenericContainer<>("redis:7-alpine").withExposedPorts(6379);
    ...
}
```

`@ServiceConnection` creates `ConnectionDetails` beans so Spring Boot's auto-configuration connects to the containers, with no property wiring needed. Use exact image tags matching production versions.

### With @DynamicPropertySource

For anything without a service connection (WireMock base URLs, custom properties):

```java
@DynamicPropertySource
static void properties(DynamicPropertyRegistry registry) {
    registry.add("psp.base-url", wireMock::baseUrl);
}
```

### Using containers during local development

Spring Boot 3.1+ can also start containers for `bootRun` / `spring-boot:test-run` via a test-scoped `main` that declares container beans (`SpringApplication.from(App::main).with(DevContainersConfig.class)`), giving developers the same infrastructure locally.

## Lifecycle strategies and speed

Starting containers takes seconds (PostgreSQL around 1–3 s, Kafka somewhat longer). Strategy matters:

| Strategy | How | Trade-off |
|---|---|---|
| Per test method (`@Container` on an instance field) | New container each test | Maximum isolation, very slow. Rarely used |
| **Per test class** (`@Container` on a static field) | One container per class | Common default. Combined with Spring context caching, a new context per class may be created if properties differ |
| **Singleton containers** | Start once per JVM in a static initializer of an abstract base class, never stop explicitly (Ryuk cleans up) | Fastest for large suites. Tests must clean up their data |
| Reusable containers | `.withReuse(true)` plus `testcontainers.reuse.enable=true` in the developer's `~/.testcontainers.properties` | Container survives between runs locally. **Not for CI** |

```java
public abstract class AbstractIntegrationTest {
    static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:16-alpine");
    static final KafkaContainer KAFKA = new KafkaContainer(DockerImageName.parse("apache/kafka:3.8.0"));

    static {
        Startables.deepStart(POSTGRES, KAFKA).join();      // start in parallel, once per JVM
    }

    @DynamicPropertySource
    static void props(DynamicPropertyRegistry r) {
        r.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        r.add("spring.datasource.username", POSTGRES::getUsername);
        r.add("spring.datasource.password", POSTGRES::getPassword);
        r.add("spring.kafka.bootstrap-servers", KAFKA::getBootstrapServers);
    }
}
```

Combined with a **single shared Spring configuration** in the base class, all integration tests reuse one application context and one set of containers, which keeps suites fast (see context caching in [Testing in Spring Boot](../03-spring-boot/spring-testing.md)).

Other speed tips: use small images (`-alpine`), run migrations once, parallelise test JVMs (each with its own containers), and keep the number of distinct Spring contexts low.

## Test data management

Shared containers mean shared state. Options:

| Approach | How | Notes |
|---|---|---|
| Transaction rollback per test | `@Transactional` on tests | Doesn't work for code that commits on other threads (HTTP server, Kafka listeners), and hides flush and after-commit behaviour |
| **Truncate tables after each test** | `TRUNCATE ... CASCADE` via a JUnit extension or `@Sql` | Simple and reliable. Keep reference data separate |
| **Unique data per test** | Random merchant ids, unique keys per test | Allows parallel tests without cleanup conflicts |
| Fresh schema or database per class | Create a schema per test class | Strong isolation, more setup |
| Migrations | Run Flyway/Liquibase in tests | Tests also validate migrations |

For Kafka: use unique topic names per test class, or unique keys, and consumer groups per test. Messages from earlier tests don't disappear.

## WireMock for third-party HTTP APIs

PSPs, KYC providers and fraud APIs can't be called in tests. **WireMock** runs a real HTTP server that returns stubbed responses, letting you test your client's real HTTP stack (timeouts, retries, headers, error mapping).

```java
@WireMockTest(httpPort = 0)
class PspClientTest {

    @Test
    void mapsDeclineToBusinessResult(WireMockRuntimeInfo wm) {
        stubFor(post("/v1/charges")
            .withHeader("Idempotency-Key", equalTo("pay:m_42:k1"))
            .willReturn(aResponse().withStatus(402)
                .withHeader("Content-Type", "application/json")
                .withBody("""{"error":{"code":"card_declined","decline_code":"insufficient_funds"}}""")));

        PspClient client = new PspClient(RestClient.builder().baseUrl(wm.getHttpBaseUrl()).build());
        assertThat(client.charge(request(), "pay:m_42:k1")).isEqualTo(PspResult.declined("insufficient_funds"));
    }

    @Test
    void treatsSlowResponseAsTimeout(WireMockRuntimeInfo wm) {
        stubFor(post("/v1/charges").willReturn(ok().withFixedDelay(5_000)));     // longer than read timeout
        PspClient client = PspClient.withReadTimeout(wm.getHttpBaseUrl(), Duration.ofMillis(500));
        assertThatThrownBy(() -> client.charge(request(), "k2")).isInstanceOf(PspTimeoutException.class);
    }

    @Test
    void handlesConnectionReset(WireMockRuntimeInfo wm) {
        stubFor(post("/v1/charges").willReturn(aResponse().withFault(Fault.CONNECTION_RESET_BY_PEER)));
        ...
    }
}
```

WireMock features worth knowing: request matching (headers, body JSON paths), fault injection (delays, resets, malformed responses), stateful scenarios (first call fails, second succeeds, to test retries), request verification, and recording real traffic into stubs. Keep stubs aligned with the provider's real API (or use contract tests, see [Contract Testing](contract-testing.md)).

**Toxiproxy** (also available as a Testcontainers module) sits between your service and a real container to inject latency, bandwidth limits and connection cuts, which is useful for testing database or Kafka resilience.

## Example: end-to-end flow test

```java
class CapturePaymentFlowIT extends AbstractIntegrationTest {

    @Autowired TestRestTemplate http;
    @Autowired JdbcTemplate jdbc;
    @Autowired KafkaTestConsumer events;      // small helper subscribing to payment-events

    @Test
    void captureUpdatesDbWritesOutboxAndPublishesEvent() {
        String paymentId = seedAuthorizedPayment("m_" + UUID.randomUUID());

        ResponseEntity<String> resp = http.exchange(
            RequestEntity.post("/v1/payments/{id}/capture", paymentId)
                .header("Idempotency-Key", UUID.randomUUID().toString())
                .header("Authorization", "Bearer " + testToken())
                .build(), String.class);

        assertThat(resp.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(jdbc.queryForObject("select status from payments where id = ?", String.class, paymentId))
            .isEqualTo("CAPTURED");
        await().atMost(Duration.ofSeconds(10)).untilAsserted(() ->
            assertThat(events.received()).anyMatch(e -> e.paymentId().equals(paymentId)
                                                      && e.type().equals("PaymentCaptured")));
    }
}
```

## CI considerations

- The CI runner needs Docker (or a compatible runtime). Options: Docker-in-Docker, mounting the host Docker socket (security implications), rootless setups, or Testcontainers Cloud.
- Pre-pull images or use a registry mirror to avoid rate limits and slow pulls.
- Pin image versions to match production (and update them together).
- Run integration tests in a separate build phase (Maven Failsafe `*IT` classes, or Gradle source sets) so unit tests give fast feedback.
- Collect container logs on failure (`container.getLogs()`, or follow output with a log consumer).

## Real-world backend examples

- **Repository tests** on PostgreSQL 16 with Flyway migrations: keyset pagination queries, the `SKIP LOCKED` outbox query, unique constraint handling for idempotency keys.
- **Kafka consumer tests:** duplicate delivery, poison message to DLT, retry with a transient DB failure via Toxiproxy.
- **MongoDB tests:** multi-document transactions (the Testcontainers MongoDB module runs a replica set), index behaviour with `explain`.
- **PSP client tests:** WireMock for declines, 5xx, timeouts, connection resets, and idempotency header propagation.

## Failure scenarios and edge cases

| Problem | Cause | Fix |
|---|---|---|
| Slow suite | Containers per class, many Spring contexts | Singleton containers, shared base configuration |
| "Could not find a valid Docker environment" | No Docker in CI or locally | Configure the Docker runtime, Testcontainers Cloud |
| Tests pass locally, fail in CI | Different image versions, resource limits, timing | Pin images, Awaitility, increase startup timeouts |
| Data leaking between tests | Shared containers without cleanup | Truncation or unique data |
| Flaky Kafka tests | Consumer group offsets, topic reuse, timing | Unique topics and groups, `auto.offset.reset=earliest`, Awaitility |
| Ports hard-coded | Collisions | Use mapped ports from containers |

## Common mistakes and misconceptions

- **Using H2 "because it's faster".**
- **Starting containers per test method.**
- **Wrapping end-to-end tests in `@Transactional`.**
- **Calling real third-party sandboxes in CI** (slow, flaky, rate-limited). Use WireMock, and run occasional separate sandbox checks.
- **Different database versions in tests and production.**

## Interview questions

<details>
<summary>1. Why use Testcontainers instead of H2 or mocks?</summary>

Because correctness often depends on the real engine's behaviour: SQL dialect, functions, JSON types, locking, isolation, constraints and query plans for databases, and partitioning, offsets and serialization for Kafka. Fakes and mocks only encode assumptions. Testcontainers runs the same images as production in Docker with random ports and automatic cleanup, and Spring Boot 3.1's `@ServiceConnection` wires them in with almost no configuration.
</details>

<details>
<summary>2. How do you keep Testcontainers-based suites fast?</summary>

Start containers once per JVM (singleton containers in an abstract base class, started in parallel), share one Spring test configuration so the application context is cached and reused, isolate data with truncation or unique ids instead of new containers, use small pinned images, run migrations once, separate unit and integration phases, and parallelise test JVMs. Reusable containers help locally but aren't for CI.
</details>

<details>
<summary>3. How do you test integration with a third-party payment provider?</summary>

Wrap it in your own client adapter and test that adapter against WireMock: stub success, declines, 4xx and 5xx errors, malformed responses, delays beyond the read timeout and connection resets, verify headers like idempotency keys, and use stateful scenarios to test retries. Keep stubs aligned with the provider's documentation or contracts, and run occasional smoke tests against the provider's sandbox outside the main pipeline.
</details>

<details>
<summary>4. How do you manage test data with shared containers?</summary>

Make tests independent of each other: truncate tables after each test (or class), or generate unique identifiers per test so data never collides (which also allows parallel tests). Use unique Kafka topics or keys and consumer groups. Avoid relying on `@Transactional` rollback for tests involving other threads or after-commit behaviour.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Integration tests take 25 minutes in CI.</summary>

Profile the suite: likely containers started per class, many distinct Spring contexts (different `@MockitoBean` sets, properties, profiles), `@DirtiesContext`, and serial execution. Move to singleton containers started in parallel, a shared base test configuration, data cleanup instead of context recreation, pre-pulled images, and parallel test JVMs. Move pure logic tests out of the integration phase.
</details>

<details>
<summary>Scenario B: A PSP changed an error response format and production broke, although tests were green.</summary>

The WireMock stubs encoded the old format and nothing verified them against the real provider. Add contract checks (provider-published OpenAPI schema validation, or periodic sandbox tests in a separate pipeline), make the client tolerant of unknown fields, and add monitoring for unexpected response shapes.
</details>

## What an SDE-2 should know

- Why fakes mislead and what Testcontainers provides (real images, random ports, wait strategies, Ryuk).
- Wiring with `@ServiceConnection` and `@DynamicPropertySource`.
- Lifecycle choices and the singleton container pattern with a shared Spring context.
- Data isolation strategies and their trade-offs.
- WireMock for third-party APIs, including fault injection. Toxiproxy for network faults.
- CI requirements and suite organisation.

## Quick revision summary

- Test against real infrastructure: same images and versions as production.
- Testcontainers: Docker API, random ports, wait strategies, Ryuk cleanup.
- `@ServiceConnection` (Boot 3.1+) wires containers automatically.
- Singleton containers + one shared Spring context = fast suites.
- Isolate data by truncation or unique ids. Unique Kafka topics and groups.
- WireMock for PSPs: declines, 5xx, delays, resets, stateful retries.
- Separate unit and integration phases. Pin images. Docker in CI.

## Sources

- Testcontainers for Java documentation: https://java.testcontainers.org/
- Testcontainers, Singleton containers pattern: https://java.testcontainers.org/test_framework_integration/manual_lifecycle_control/
- Testcontainers, Reusable containers: https://java.testcontainers.org/features/reuse/
- Testcontainers modules (PostgreSQL, Kafka, MongoDB, Toxiproxy): https://java.testcontainers.org/modules/databases/postgres/
- Spring Boot reference, Testcontainers support and service connections: https://docs.spring.io/spring-boot/reference/testing/testcontainers.html
- Spring Boot reference, Testcontainers at development time: https://docs.spring.io/spring-boot/reference/features/dev-services.html
- WireMock documentation: https://wiremock.org/docs/
- WireMock, Simulating faults: https://wiremock.org/docs/simulating-faults/
- Toxiproxy: https://github.com/Shopify/toxiproxy
- Maven Failsafe plugin: https://maven.apache.org/surefire/maven-failsafe-plugin/
