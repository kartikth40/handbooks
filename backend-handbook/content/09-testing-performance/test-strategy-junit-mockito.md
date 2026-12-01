# Test Strategy, JUnit 5 and Mockito

**Priority: Must know.** Interviewers ask how you decide what to test at which level, how you keep a suite fast and reliable, when to mock and when not to, and practical JUnit 5 and Mockito usage. Spring-specific slices and context caching are in [Testing in Spring Boot](../03-spring-boot/spring-testing.md), and real infrastructure in tests in [Integration Testing and Testcontainers](integration-testcontainers.md).

## Why test, and what makes a good test

Tests exist to let you **change code with confidence**: catch regressions, document behaviour, and enable refactoring. A good test is:

| Property | Meaning |
|---|---|
| **Fast** | Runs in milliseconds (unit) or seconds (integration), so developers run it often |
| **Deterministic** | Same result every run. No dependence on time, ordering, network or shared state |
| **Isolated** | Doesn't depend on other tests' side effects |
| **Behaviour-focused** | Asserts observable outcomes, not implementation details, so refactoring doesn't break it |
| **Readable** | The name and body explain the scenario (arrange, act, assert) |
| **Trustworthy** | Fails when the behaviour breaks (a test that never fails proves nothing) |

## Test levels and the pyramid

```mermaid
flowchart TB
    E2E[End-to-end / UI tests<br/>few, slow, brittle, high confidence per test]
    INT[Integration tests<br/>real DB, broker, HTTP; Spring slices; contract tests]
    UNIT[Unit tests<br/>many, fast, isolated logic]
    E2E --- INT --- UNIT
```

| Level | Scope | Speed | Catches |
|---|---|---|---|
| **Unit** | One class or small group, collaborators replaced or real if simple | ms | Logic errors, edge cases, state machines |
| **Integration** | Code plus real infrastructure (DB, Kafka, HTTP), or several components wired by Spring | seconds | Mapping, queries, transactions, serialization, configuration, framework behaviour |
| **Contract** | Agreements between services (requests and responses, events) | seconds | Breaking API changes between teams (see [Contract Testing](contract-testing.md)) |
| **End-to-end** | Whole system deployed | minutes | Wiring across services, critical user journeys |

The **pyramid** (Mike Cohn) recommends many unit tests, fewer integration tests and few end-to-end tests. For **microservices whose logic is mostly I/O and integration**, many teams follow a **"testing trophy" or "honeycomb"** emphasis: more integration tests against real dependencies (Testcontainers), because mocking everything tests little. The useful principle: **test each behaviour at the lowest level that can catch its bugs**.

## What to test in a backend service

| Area | Level |
|---|---|
| Domain rules: fee calculation, state transitions, limits, currency rounding | Unit (exhaustively, including edge cases) |
| Validation and error mapping (status codes, problem details) | Web slice (`@WebMvcTest`) |
| Repository queries, constraints, locking, migrations | Integration with the real database |
| Transactions, outbox, idempotency under concurrency | Integration (`@SpringBootTest` + Testcontainers) |
| Kafka consumer behaviour: dedupe, retries, DLT | Integration with a real broker |
| External API clients: timeouts, retries, error handling | Integration with WireMock |
| Security: authentication, roles, tenant isolation | Web slice + integration |
| Cross-service compatibility | Contract tests |
| Critical journeys (checkout end to end) | A small number of E2E or staging smoke tests |

## JUnit 5 essentials

JUnit 5 = **JUnit Platform** (launches test engines) + **JUnit Jupiter** (the programming model) + JUnit Vintage (runs JUnit 3/4 tests).

### Lifecycle and structure

```java
@DisplayName("Fee calculation")
class FeeCalculatorTest {

    private FeeCalculator calculator;

    @BeforeEach
    void setUp() {
        calculator = new FeeCalculator(new FeeSchedule(Percent.of("2.0"), Money.inr(300), Money.inr(500)));   // 2% + ₹3, minimum ₹5
    }

    @Test
    void appliesPercentagePlusFixedFee() {
        Money fee = calculator.feeFor(Money.inr(100_000));                 // ₹1,000.00
        assertThat(fee).isEqualTo(Money.inr(2_300));                       // ₹23.00
    }

    @Nested
    class WhenAmountIsBelowMinimum {
        @Test
        void chargesMinimumFee() {
            assertThat(calculator.feeFor(Money.inr(1_000))).isEqualTo(Money.inr(500));
        }
    }

    @ParameterizedTest(name = "{0} minor units → fee {1}")
    @CsvSource({
        "100000, 2300",
        "250000, 5300",
        "99999,  2300"            // rounding: 2% of 999.99 = 19.9998 → 20.00 (half-up) + 3.00
    })
    void computesFees(long amount, long expectedFee) {
        assertThat(calculator.feeFor(Money.inr(amount))).isEqualTo(Money.inr(expectedFee));
    }

    @Test
    void rejectsNegativeAmounts() {
        assertThatThrownBy(() -> calculator.feeFor(Money.inr(-1)))
            .isInstanceOf(IllegalArgumentException.class)
            .hasMessageContaining("negative");
    }
}
```

| Feature | Use |
|---|---|
| `@BeforeEach` / `@AfterEach` | Per-test setup. A **new test class instance per test method** by default |
| `@BeforeAll` / `@AfterAll` | Once per class (static, or with `@TestInstance(PER_CLASS)`) |
| `@Nested` | Group scenarios hierarchically with their own setup |
| `@ParameterizedTest` + `@ValueSource`, `@CsvSource`, `@MethodSource`, `@EnumSource` | Table-driven tests for edge cases |
| `@DisplayName` | Readable reports |
| `@Disabled`, `@EnabledIf...`, `@Tag("slow")` | Control execution and filtering in builds |
| `@Timeout` | Fail tests that hang |
| `@TempDir` | Temporary directories |
| `@RepeatedTest` | Hunting flakiness |
| Extensions (`@ExtendWith`) | Integrations: `MockitoExtension`, `SpringExtension`, Testcontainers |
| `assertAll` | Report multiple failures together |
| Parallel execution | `junit.jupiter.execution.parallel.enabled=true` (tests must be independent) |

**AssertJ** (`assertThat(...)`) gives fluent, readable assertions and better failure messages than JUnit's built-ins. It's included in `spring-boot-starter-test`.

## Test doubles

Gerard Meszaros's terminology:

| Double | What it does | Example |
|---|---|---|
| Dummy | Passed but never used | A placeholder argument |
| **Stub** | Returns canned answers | Fraud client stub returning "approve" |
| **Spy** | Records calls (and may delegate to the real object) | Wraps a real notifier to count calls |
| **Mock** | Pre-programmed with expectations, verified for interactions | Verify `ledger.post(...)` was called once |
| **Fake** | A working lightweight implementation | In-memory repository, `FakeClock` |

### When to mock, and when not to

| Mock | Don't mock |
|---|---|
| Slow or non-deterministic boundaries (remote services, clock, randomness) in unit tests | **Value objects**, simple collaborators, your own domain logic |
| Hard-to-trigger failures (timeouts, specific error responses) | **Types you don't own** with complex behaviour (JPA, Kafka clients, HTTP clients): use real infrastructure or fakes in integration tests |
| Side effects you need to verify (an event published, an email sent) | The class under test |
| Collaborators owned by another team, behind an interface you own | Anything where the mock just restates the implementation |

Rule of thumb: **"don't mock what you don't own"**. Wrap third-party APIs in your own interface (an adapter), mock the adapter in unit tests, and test the adapter itself against the real thing (or WireMock).

Over-mocking produces tests that verify every internal call, break on every refactor, and still pass when the real integration is broken.

## Mockito

```java
@ExtendWith(MockitoExtension.class)            // strict stubs by default: unused stubbings fail the test
class RefundServiceTest {

    @Mock PaymentRepository payments;
    @Mock PspClient psp;
    @Mock EventPublisher events;
    @InjectMocks RefundService service;        // constructor injection of the mocks

    @Captor ArgumentCaptor<RefundIssued> eventCaptor;

    @Test
    void refundsCapturedPaymentAndPublishesEvent() {
        Payment payment = Payment.captured("pay_1", "m_42", 10_000);
        when(payments.findByIdAndMerchantId("pay_1", "m_42")).thenReturn(Optional.of(payment));
        when(psp.refund(any(PspRefundRequest.class))).thenReturn(PspRefundResult.success("re_9"));

        service.refund("m_42", "pay_1", 4_000, "idem-1");

        verify(events).publish(eventCaptor.capture());
        assertThat(eventCaptor.getValue().amountMinor()).isEqualTo(4_000);
        assertThat(payment.refundedMinor()).isEqualTo(4_000);
    }

    @Test
    void doesNotCallPspWhenRefundExceedsCapturedAmount() {
        when(payments.findByIdAndMerchantId("pay_1", "m_42"))
            .thenReturn(Optional.of(Payment.captured("pay_1", "m_42", 10_000)));

        assertThatThrownBy(() -> service.refund("m_42", "pay_1", 20_000, "idem-2"))
            .isInstanceOf(RefundExceedsCapturedException.class);
        verifyNoInteractions(psp, events);
    }

    @Test
    void surfacesPspTimeoutAsRetryableError() {
        when(payments.findByIdAndMerchantId(any(), any()))
            .thenReturn(Optional.of(Payment.captured("pay_1", "m_42", 10_000)));
        when(psp.refund(any())).thenThrow(new PspTimeoutException());

        assertThatThrownBy(() -> service.refund("m_42", "pay_1", 1_000, "idem-3"))
            .isInstanceOf(RefundPendingException.class);     // unknown outcome, not "failed"
    }
}
```

| Feature | Notes |
|---|---|
| `when(...).thenReturn/thenThrow/thenAnswer` | Stubbing. Use `doReturn(...).when(spy).method()` for spies and void methods |
| `verify(mock, times(n) / never() / atLeastOnce())` | Interaction checks. Verify what matters (side effects), not every call |
| `ArgumentCaptor` | Assert on arguments passed to collaborators |
| Argument matchers (`any()`, `eq()`, `argThat(...)`) | If one argument uses a matcher, all must |
| `@Spy` / `spy(real)` | Partial mocks. Use sparingly |
| Strict stubs (`MockitoExtension` default) | Fails on unused or mismatched stubbings, which catches stale tests |
| `mockStatic`, `mockConstruction` | Possible with the inline mock maker, but needing them usually signals a design problem (inject a `Clock` instead of mocking `Instant.now()`) |
| Final classes and methods | Mockable since **Mockito 5**, whose default mock maker is the inline one. **Verify** for your version |
| BDD style | `given(...).willReturn(...)`, `then(mock).should()...` |

### Time, randomness and ids

Inject `java.time.Clock` (and id or random generators) rather than calling `Instant.now()` or `UUID.randomUUID()` directly, so tests can use `Clock.fixed(...)` and deterministic ids. That's a core technique for testing expiry, TTL, authorisation windows and scheduling.

## Testing concurrency and idempotency

Unit tests rarely catch concurrency bugs. For critical paths:

```java
@Test
void concurrentDuplicateRequestsCreateExactlyOnePayment() throws Exception {
    int threads = 20;
    ExecutorService pool = Executors.newFixedThreadPool(threads);
    CountDownLatch start = new CountDownLatch(1);
    List<Future<Integer>> results = new ArrayList<>();
    for (int i = 0; i < threads; i++) {
        results.add(pool.submit(() -> {
            start.await();                                   // release all threads at once
            return api.createPayment("m_42", "same-key", request).getStatusCode().value();
        }));
    }
    start.countDown();
    for (Future<Integer> f : results) f.get(10, TimeUnit.SECONDS);
    assertThat(paymentRepository.countByIdempotencyKey("same-key")).isEqualTo(1);
    pool.shutdown();
}
```

Run this against the **real database** (integration test), because the guarantee comes from the unique constraint. For JVM-level concurrency primitives, use **jcstress**. For async flows, use **Awaitility** rather than `Thread.sleep`.

## Coverage and mutation testing

- **Line and branch coverage** (JaCoCo) show what's *executed*, not what's *verified*. A test without assertions gives 100% coverage. Use coverage to find untested areas, not as a quality target to game.
- **Mutation testing** (PIT/Pitest) changes your code (flips conditions, removes calls) and checks whether tests fail. Surviving mutants reveal weak assertions. It's slower, so run it on critical modules (fee calculation, state machines).

## Flaky tests

Common causes: time dependence, order dependence and shared state (static fields, shared database rows), async timing with sleeps, random ports or data collisions, real network calls, and parallel execution with shared resources.

Fixes: inject clocks, isolate data per test (unique ids), poll with Awaitility, avoid real external services (WireMock), quarantine and fix flaky tests promptly (they erode trust in the whole suite), and run suspected tests repeatedly (`@RepeatedTest`) to reproduce.

## Test naming and structure

- Names describe behaviour: `rejectsRefundExceedingCapturedAmount`, or `givenCapturedPayment_whenRefundExceedsAmount_thenRejected`.
- **Arrange-act-assert** (given-when-then) with blank lines between sections.
- One behaviour per test. Multiple assertions are fine if they describe the same outcome.
- **Test data builders** (`aPayment().captured().withAmount(10_000).build()`) keep tests readable as models grow.

## Real-world backend examples

- **Fee engine:** hundreds of parameterised unit tests covering currencies, rounding modes, minimums and caps, plus mutation testing in CI for that module.
- **Payment state machine:** a unit test per allowed and disallowed transition, generated from a transition table.
- **Refund service:** Mockito unit tests for orchestration logic, plus an integration test with PostgreSQL and WireMock for the PSP, including a timeout scenario.
- **Idempotency:** concurrent integration test (above) in CI.

## Common mistakes and misconceptions

- **Mocking everything**, including the database and JPA.
- **Verifying every interaction**, making tests brittle.
- **Chasing a coverage percentage** instead of meaningful assertions.
- **`Thread.sleep` in tests.**
- **Tests depending on execution order** or shared data.
- **Calling `Instant.now()` in production code** that needs time-based tests.
- **No tests for error paths** (timeouts, declines, duplicates), where most production incidents live.

## Interview questions

<details>
<summary>1. How do you decide what to unit test vs integration test?</summary>

Unit test pure logic with many cases (calculations, state machines, validation rules, mapping) because it's fast and precise. Integration test anything whose correctness depends on infrastructure or framework behaviour: queries and constraints, transactions, serialization, security configuration, Kafka processing, HTTP client behaviour, using real dependencies via Testcontainers and WireMock. Test each behaviour at the lowest level that can catch its bugs, and keep a few end-to-end tests for critical journeys.
</details>

<details>
<summary>2. Mock vs stub vs spy vs fake?</summary>

A stub returns canned responses. A mock additionally has expectations about how it's called, which you verify. A spy records calls and usually delegates to a real object (a partial mock). A fake is a working simplified implementation, such as an in-memory repository or a fixed clock. Stubs and fakes support state-based testing, mocks support interaction-based testing.
</details>

<details>
<summary>3. When should you not use mocks?</summary>

Don't mock value objects, simple collaborators or your own domain logic. Don't mock complex types you don't own (JPA, Kafka, HTTP clients), since a mock only encodes your assumptions about them: test those against real infrastructure. Don't verify every interaction either, or the tests will just restate the implementation. Wrap third-party APIs in your own adapters, mock the adapters in unit tests, and test the adapters for real.
</details>

<details>
<summary>4. Is 90% code coverage a good goal?</summary>

Coverage shows what code ran, not whether behaviour was verified. High coverage with weak assertions gives false confidence, and chasing a number encourages trivial tests. Use coverage to find untested areas, focus on critical paths and error handling, and use mutation testing to measure whether tests actually detect faults.
</details>

<details>
<summary>5. How do you test time-dependent logic?</summary>

Inject a `java.time.Clock` (or a time provider) into production code instead of calling `Instant.now()` directly. In tests, use `Clock.fixed` or an adjustable fake clock to simulate expiry, authorisation windows, retries and scheduling deterministically.
</details>

<details>
<summary>6. How do you deal with flaky tests?</summary>

Find the cause: time, ordering or shared state, async waits with sleeps, port or data collisions, real network calls, or parallelism. Fix it with injected clocks, per-test data isolation, Awaitility polling, stubbed external services, and independence between tests. Quarantine flaky tests quickly with an owner and deadline, because flakiness teaches teams to ignore failures.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The team's 3,000 unit tests all pass, but production keeps breaking on SQL and serialization issues.</summary>

The unit tests mock repositories and HTTP clients, so they never exercise real SQL, constraints, Jackson configuration or Spring wiring. Add integration tests with Testcontainers for repositories and critical flows, `@WebMvcTest` and `@JsonTest` for API contracts, and contract tests with consumers. Reduce redundant mock-heavy tests that only restate implementations.
</details>

<details>
<summary>Scenario B: How would you test that duplicate Kafka events don't double-credit a merchant?</summary>

An integration test with a real Kafka broker and database (Testcontainers): publish the same event twice (and also simulate a consumer restart before committing), wait with Awaitility, and assert exactly one ledger entry and the correct balance. Unit-test the dedupe logic separately, and add a test for a concurrent duplicate scenario.
</details>

## What an SDE-2 should know

- Properties of good tests and the pyramid vs trophy trade-off for services.
- What to test at each level in a backend service.
- JUnit 5 lifecycle, nested and parameterised tests, tags, extensions, AssertJ.
- Test double types and when (not) to mock. Mockito stubbing, verification, captors, strict stubs.
- Testing time, concurrency and idempotency. Coverage vs mutation testing. Flaky test handling.

## Quick revision summary

- Good tests: fast, deterministic, isolated, behaviour-focused, readable.
- Test each behaviour at the lowest level that catches its bugs. Services need real-infrastructure integration tests.
- JUnit 5: new instance per test, `@Nested`, `@ParameterizedTest`, `@Tag`, extensions. AssertJ for assertions.
- Doubles: stub, mock, spy, fake. Don't mock what you don't own. Don't over-verify.
- Mockito: `when/thenReturn`, `verify`, `ArgumentCaptor`, strict stubs, `doReturn` for spies.
- Inject `Clock`. Concurrency tests on the real DB. Awaitility, not sleep.
- Coverage ≠ quality. Mutation testing for critical code.

## Sources

- JUnit 5 User Guide: https://junit.org/junit5/docs/current/user-guide/
- AssertJ documentation: https://assertj.github.io/doc/
- Mockito documentation and Javadoc: https://javadoc.io/doc/org.mockito/mockito-core/latest/org/mockito/Mockito.html
- Mockito 5 release notes (inline mock maker default): https://github.com/mockito/mockito/releases/tag/v5.0.0
- Martin Fowler, "Mocks Aren't Stubs": https://martinfowler.com/articles/mocksArentStubs.html
- Martin Fowler, "The Practical Test Pyramid" (Ham Vocke): https://martinfowler.com/articles/practical-test-pyramid.html
- Spotify Engineering, "Testing of Microservices" (honeycomb): https://engineering.atspotify.com/2018/01/testing-of-microservices/
- Gerard Meszaros, *xUnit Test Patterns* (test doubles) (book).
- PIT mutation testing: https://pitest.org/
- JaCoCo: https://www.jacoco.org/jacoco/
