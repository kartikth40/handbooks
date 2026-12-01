# Testing in Spring Boot

**Priority: Must know.** Interviewers ask how you test a Spring Boot service at each level, what `@SpringBootTest` vs `@WebMvcTest` vs `@DataJpaTest` loads, why test suites become slow (context caching), and the pitfalls of `@Transactional` tests and H2. General strategy, Mockito, Testcontainers and contract testing are in [Module 09](../09-testing-performance/test-strategy-junit-mockito.md). This chapter is the Spring-specific part.

## The layers you test

| Layer | Spring support | Loads | Speed |
|---|---|---|---|
| Pure domain and service logic | None. Plain JUnit + Mockito | Nothing | Milliseconds |
| Web layer (controllers, validation, serialization, security, error handling) | `@WebMvcTest` | MVC infrastructure + selected controllers | Fast (seconds) |
| Persistence (repositories, mappings, queries) | `@DataJpaTest`, `@DataMongoTest`, `@JdbcTest` | JPA/Mongo infrastructure + repositories | Medium |
| JSON mapping | `@JsonTest` | Jackson config | Fast |
| HTTP clients | `@RestClientTest` | Client + mock server | Fast |
| Full application | `@SpringBootTest` | Entire context | Slowest |

The goal is a pyramid: many plain unit tests, a solid layer of slice tests, a smaller number of full integration tests against real infrastructure (Testcontainers).

## Test slices

Slices load only the auto-configurations and beans relevant to one layer, so tests start faster and failures are focused.

### @WebMvcTest

```java
@WebMvcTest(PaymentController.class)
@Import({SecurityConfig.class, ApiExceptionHandler.class})
class PaymentControllerTest {

    @Autowired MockMvc mvc;
    @MockitoBean PaymentService paymentService;        // Spring Framework 6.2+/Boot 3.4+; earlier: @MockBean

    @Test
    void createsPayment() throws Exception {
        given(paymentService.create(any(), any())).willReturn(new PaymentResponse("pay_1", "AUTHORIZED"));

        mvc.perform(post("/v1/payments")
                .with(jwt().authorities(new SimpleGrantedAuthority("SCOPE_payments:write")))
                .header("Idempotency-Key", "k1")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {"orderId":"o1","amount":"19.99","currency":"INR","card":{"token":"tok_1"}}
                    """))
           .andExpect(status().isCreated())
           .andExpect(header().string("Location", "/v1/payments/pay_1"))
           .andExpect(jsonPath("$.status").value("AUTHORIZED"));
    }

    @Test
    void rejectsInvalidAmount() throws Exception {
        mvc.perform(post("/v1/payments")
                .with(jwt().authorities(new SimpleGrantedAuthority("SCOPE_payments:write")))
                .header("Idempotency-Key", "k2")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"orderId\":\"o1\",\"amount\":\"-1\",\"currency\":\"INR\"}"))
           .andExpect(status().isBadRequest())
           .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
    }
}
```

- Loads `@Controller`, `@ControllerAdvice`, `@JsonComponent`, converters, filters, `WebMvcConfigurer`s and **Spring Security** auto-configuration. Doesn't load `@Service`/`@Repository` beans, so mock them.
- **`MockMvc` doesn't start a server.** Requests go through the `DispatcherServlet` and filter chain in memory.
- Your custom `SecurityFilterChain` configuration class must be imported explicitly if it isn't picked up by the slice.
- Since Spring Framework 6.2, **`@MockitoBean` and `@MockitoSpyBean`** replace Boot's `@MockBean`/`@SpyBean`, which are deprecated in Boot 3.4.
- Spring Framework 6.2 also adds `MockMvcTester` with AssertJ-style assertions.

### @DataJpaTest

```java
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)   // keep the real datasource
@Testcontainers
class PaymentRepositoryTest {

    @Container
    @ServiceConnection                                    // Boot 3.1+: wires spring.datasource.* automatically
    static PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:16-alpine");

    @Autowired PaymentRepository repo;
    @Autowired TestEntityManager em;

    @Test
    void findsRecentCapturedPaymentsForMerchant() {
        em.persist(Payment.captured("m1", 1999));
        em.persist(Payment.captured("m2", 500));
        em.flush();                                        // force SQL so constraint errors surface now
        em.clear();                                        // ensure we read from the DB, not the persistence context

        var page = repo.findByMerchantIdAndStatusOrderByCreatedAtDesc("m1", CAPTURED, PageRequest.of(0, 10));
        assertThat(page).hasSize(1);
    }
}
```

- Loads JPA, `DataSource`, Flyway/Liquibase migrations, repositories and `TestEntityManager`.
- **Each test runs in a transaction that is rolled back** at the end (the annotation is meta-annotated with `@Transactional`).
- **By default it replaces your data source with an embedded database** (H2, HSQLDB or Derby, if one is on the classpath). Use `@AutoConfigureTestDatabase(replace = NONE)` with Testcontainers to test against the **real engine**. H2 differs from PostgreSQL and MySQL in SQL dialect, locking, isolation behaviour, JSON types and constraint semantics, so tests passing on H2 prove little about production queries.

Similar slices: `@DataMongoTest` (with a MongoDB Testcontainer), `@JdbcTest`, `@DataRedisTest`.

### @JsonTest and @RestClientTest

- `@JsonTest` with `JacksonTester` checks that DTOs serialize as the API contract requires (field names, date formats, money as strings).
- `@RestClientTest` with `MockRestServiceServer` tests your outbound HTTP client code: request shape, headers, error mapping and timeout handling. WireMock (or its Testcontainers module) is an alternative for realistic HTTP behaviour, including delays and faults.

## @SpringBootTest

```java
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@Testcontainers
class PaymentFlowIT {
    @Container @ServiceConnection
    static PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:16-alpine");
    @Container @ServiceConnection
    static KafkaContainer kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:3.8.0"));

    @Autowired TestRestTemplate rest;   // or WebTestClient / RestClient against the random port

    @Test
    void paymentIsCreatedAndEventPublished() { ... }
}
```

| `webEnvironment` | Behaviour |
|---|---|
| `MOCK` (default) | Mock servlet environment, use `MockMvc` (`@AutoConfigureMockMvc`) |
| `RANDOM_PORT` | Starts the real embedded server on a random port. Use `TestRestTemplate`, `WebTestClient` or a `RestClient` |
| `DEFINED_PORT` | Real server on the configured port |
| `NONE` | No web environment |

Use `@SpringBootTest` for end-to-end flows across layers with real infrastructure: request → DB → outbox → Kafka, security integration, configuration correctness.

### Configuring properties for tests

- **`@ServiceConnection`** (Boot 3.1+) on Testcontainers fields replaces most manual wiring.
- **`@DynamicPropertySource`** for anything else:

```java
@DynamicPropertySource
static void props(DynamicPropertyRegistry r) {
    r.add("psp.base-url", wiremock::baseUrl);
}
```

- `@TestPropertySource`, `properties = "..."` on `@SpringBootTest`, `@ActiveProfiles("test")`.

## Context caching: why test suites get slow

The Spring TestContext Framework **caches application contexts** across test classes in the same JVM, keyed by the full configuration: the configuration classes, active profiles, properties, **mocked beans**, context customizers, and so on. A test class with a different key creates a new context, which is the slow part (seconds each).

Things that create new contexts:

- Different `@MockitoBean`/`@MockBean` sets per test class.
- Different `@ActiveProfiles`, `@TestPropertySource` or `properties`.
- `@DirtiesContext` (forces rebuilding).
- Different slice annotations (each slice is its own context, which is expected).

Mitigations:

- Standardise integration test configuration in **an abstract base class** (shared containers, mocks, properties) so many classes reuse one context.
- Avoid `@DirtiesContext`. Clean up data instead.
- Keep `@SpringBootTest` classes few and slices many.
- Use **singleton containers** (started once per JVM in a static initializer) or Testcontainers' reuse to avoid starting a database per class.
- The cache has a maximum size (`spring.test.context.cache.maxSize`, default 32). Logging `org.springframework.test.context.cache` at debug shows hits and misses.

## @Transactional in tests: helpful and dangerous

`@Transactional` on a test method (or `@DataJpaTest`'s built-in transaction) rolls back after each test, which gives isolation without cleanup. But:

| Problem | Why |
|---|---|
| **Constraint and flush errors never happen** | Without a flush, Hibernate never sends the SQL, so unique and FK violations aren't detected |
| **Lazy loading works in the test but fails in production** | The test's transaction keeps the persistence context open across the whole test |
| **After-commit logic never runs** | `@TransactionalEventListener(AFTER_COMMIT)`, outbox relays, `afterCommit` callbacks aren't triggered on rollback |
| **Doesn't apply to the server in `RANDOM_PORT` tests** | HTTP requests are handled on server threads with their own transactions, so they commit and aren't rolled back by the test's transaction |
| **Propagation behaviour differs** | Code under test joins the test's transaction instead of starting its own |

Rules of thumb: in repository tests, call `flush()`/`clear()` explicitly. In integration tests of business flows, **don't wrap tests in transactions**: let the code commit for real, and clean up with truncation scripts or fresh schemas per test class.

## Testing asynchronous behaviour

Kafka consumers, `@Async`, schedulers and outbox relays complete after the triggering call returns. Don't `Thread.sleep`. Poll with **Awaitility**:

```java
await().atMost(Duration.ofSeconds(10)).untilAsserted(() ->
    assertThat(ledgerRepo.findByPaymentId("pay_1")).isPresent());
```

For Kafka, use a real broker via Testcontainers (or `@EmbeddedKafka` from `spring-kafka-test` for lighter tests). Test duplicate delivery explicitly by publishing the same event twice and asserting idempotent outcome.

## What to test in a Spring service

| Concern | Test |
|---|---|
| Business rules and state transitions | Plain unit tests of domain objects and services |
| HTTP contract: status codes, validation, error format, headers | `@WebMvcTest` |
| Security: unauthenticated, wrong scope, cross-tenant access | `@WebMvcTest` with security, plus integration |
| Queries, mappings, migrations, constraints, locking | `@DataJpaTest` on the real engine |
| Query counts (N+1 regressions) | Repository or service tests with Hibernate statistics or datasource-proxy assertions |
| Transaction boundaries, outbox, events | `@SpringBootTest` without test transactions |
| Kafka consumer idempotency, retries, DLT | `@SpringBootTest` with Kafka Testcontainer |
| Outbound client error handling and timeouts | `@RestClientTest` or WireMock |
| Configuration binding | `ApplicationContextRunner` / `@ConfigurationProperties` tests |

## Real-world backend examples

- **Payment API contract tests** in `@WebMvcTest` asserting each error code and status, so frontend and partner integrations don't break.
- **Repository test on PostgreSQL** verifying the `FOR UPDATE SKIP LOCKED` outbox query works (impossible to verify on H2).
- **End-to-end test**: `POST /payments` → assert DB row → assert outbox row → assert Kafka message with Awaitility, without `@Transactional` on the test.
- **Idempotency test:** fire two concurrent `POST /payments` with the same key using an executor and assert exactly one payment row.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| Suite takes 20 minutes | Many unique contexts | Shared base config, fewer `@MockitoBean` variations, no `@DirtiesContext` |
| Tests pass on H2, fail in production | Dialect or behaviour differences | Testcontainers with the real engine |
| Flaky async tests | `Thread.sleep`, race conditions | Awaitility, deterministic setup |
| Data leaks between integration tests | Committed data, no cleanup | Truncate per test, unique ids per test |
| Unique violation not caught by a test | No flush | `flush()` in the test |
| Security not applied in `@WebMvcTest` | Custom `SecurityFilterChain` not imported | `@Import(SecurityConfig.class)` |
| Mocking everything in `@SpringBootTest` | Test proves wiring only | Use real components and infrastructure, mock only external third parties |

## Common mistakes and misconceptions

- **Using `@SpringBootTest` for every test.**
- **Relying on H2 for repository tests.**
- **`@Transactional` integration tests that never commit.**
- **Mocking the class under test's collaborators so heavily that the test only restates the implementation.**
- **Ignoring security in controller tests** (or disabling it with `addFilters = false` everywhere).
- **`Thread.sleep` for async assertions.**

## Interview questions

<details>
<summary>1. @SpringBootTest vs @WebMvcTest vs @DataJpaTest?</summary>

`@SpringBootTest` loads the whole application context (optionally with a real server) for end-to-end integration tests. `@WebMvcTest` loads only the MVC layer (controllers, advice, converters, filters, security) with `MockMvc`, mocking services, which suits HTTP contract tests. `@DataJpaTest` loads JPA infrastructure and repositories, runs each test in a rolled-back transaction, and by default swaps in an embedded database unless you keep the real one, which suits query and mapping tests.
</details>

<details>
<summary>2. Why are Spring integration test suites slow, and how do you speed them up?</summary>

Each unique test configuration requires a new application context, and contexts take seconds to start. Variations in mocked beans, profiles and properties, or `@DirtiesContext`, defeat the context cache. Standardise configuration in base classes, minimise mock variations, avoid `@DirtiesContext`, prefer slice tests and plain unit tests, and share Testcontainers instances across classes.
</details>

<details>
<summary>3. What are the risks of @Transactional on tests?</summary>

The test transaction rolls back, so flush-time errors may never occur, after-commit logic never runs, lazy loading may succeed only because the transaction is still open, and code joins the test's transaction instead of using its real boundaries. With `RANDOM_PORT`, the server handles requests in separate transactions that commit anyway. Use explicit flushes in repository tests, and avoid test transactions in end-to-end flow tests.
</details>

<details>
<summary>4. Why use Testcontainers instead of H2?</summary>

H2 emulates other databases incompletely: SQL syntax, functions, JSON types, locking (`FOR UPDATE SKIP LOCKED`), isolation behaviour, constraint timing and query plans differ. Tests on H2 can pass while production SQL fails. Testcontainers runs the real PostgreSQL, MySQL, MongoDB or Kafka in Docker, and Boot 3.1's `@ServiceConnection` wires them in with almost no configuration.
</details>

<details>
<summary>5. How do you test a Kafka consumer?</summary>

An integration test with a real broker (Testcontainers) and the real listener: publish a message, then poll with Awaitility for the expected side effect in the database. Also test redelivery (publish the same message twice and assert one effect), poison messages going to the dead-letter topic, and retry behaviour for transient failures. Unit-test the handler logic separately as plain code.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A repository method using a PostgreSQL-specific query passes in tests but fails at startup in staging.</summary>

The tests run against H2 (default `@DataJpaTest` replacement) and H2 accepted or ignored the syntax, or the query was never executed in tests. Switch repository tests to Testcontainers with the production engine and version, run Flyway migrations in tests, and include tests that execute every custom query.
</details>

<details>
<summary>Scenario B: The test suite's runtime doubled after a team added @MockitoBean to many integration tests.</summary>

Each distinct set of mocked beans creates a new cached context, so contexts are rebuilt repeatedly. Consolidate mocks into a shared base class or test configuration, mock only true external boundaries, and convert tests that need many mocks into slice or unit tests.
</details>

## What an SDE-2 should know

- Which slice to use for which concern, and what each loads.
- `MockMvc` vs real-server tests, and security testing helpers.
- Testcontainers with `@ServiceConnection` and `@DynamicPropertySource`.
- Context caching and how to keep suites fast.
- The hazards of transactional tests and how to test async behaviour.

## Quick revision summary

- Plain unit tests for logic. Slices for layers. `@SpringBootTest` for flows.
- `@WebMvcTest`: controllers + security + advice, mock services. `MockMvc` (no server).
- `@DataJpaTest`: repositories, rolled-back transaction, embedded DB by default → use `replace = NONE` + Testcontainers.
- `@MockitoBean` replaces `@MockBean` (Spring 6.2 / Boot 3.4).
- Context cache key includes mocks, profiles, properties. Avoid `@DirtiesContext`.
- Transactional tests hide flush errors and after-commit logic. Flush or don't wrap.
- Async: Awaitility, never `sleep`.

## Sources

- Spring Boot reference, Testing: https://docs.spring.io/spring-boot/reference/testing/index.html
- Spring Boot reference, Testing Spring Boot applications (slices): https://docs.spring.io/spring-boot/reference/testing/spring-boot-applications.html
- Spring Boot reference, Testcontainers and service connections: https://docs.spring.io/spring-boot/reference/testing/testcontainers.html
- Spring Framework reference, TestContext framework and context caching: https://docs.spring.io/spring-framework/reference/testing/testcontext-framework/ctx-management/caching.html
- Spring Framework reference, Transaction management in tests: https://docs.spring.io/spring-framework/reference/testing/testcontext-framework/tx.html
- Spring Framework reference, `@MockitoBean` and `@MockitoSpyBean`: https://docs.spring.io/spring-framework/reference/testing/annotations/integration-spring/annotation-mockitobean.html
- Spring Framework reference, MockMvc: https://docs.spring.io/spring-framework/reference/testing/mockmvc.html
- Testcontainers for Java: https://java.testcontainers.org/
- Awaitility: http://www.awaitility.org/
