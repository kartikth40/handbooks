# Contract Testing

**Priority: Should know.** In microservices, the most expensive bugs are breaking changes between services owned by different teams: a renamed field, a changed enum, a new required header. End-to-end tests catch these late and slowly. Contract tests catch them in each team's build. You should explain consumer-driven contracts, Pact vs Spring Cloud Contract, schema-based approaches for events, and how contracts gate deployments.

## The problem

```mermaid
flowchart LR
    C1[Checkout service<br/>consumer] -->|GET /v1/merchants/{id}| P[Merchant service<br/>provider]
    C2[Payouts service<br/>consumer] -->|GET /v1/merchants/{id}| P
    C3[Reporting<br/>consumer] -->|merchant-events topic| P
```

The merchant team renames `settlementCurrency` to `payoutCurrency`. Their unit and integration tests pass. Checkout and payouts break in production.

Options to catch it:

| Approach | Problem |
|---|---|
| End-to-end tests across all services | Slow, flaky, need a full environment, failures are hard to attribute, late feedback |
| Provider tests its own API only | Doesn't know which fields consumers actually use |
| Consumer mocks the provider (WireMock) | Mocks drift from reality |
| **Contract tests** | Consumers' expectations are captured as contracts and **verified against the real provider** in the provider's build |

## Consumer-driven contracts (CDC)

1. Each **consumer** writes tests describing the requests it makes and the parts of the responses it relies on. Running them produces a **contract** (pact file) and tests the consumer against a mock provider generated from it.
2. Contracts are shared (via a **broker**).
3. The **provider** runs **verification**: replays each consumer's requests against the real provider (with test data set up via **provider states**) and checks the responses satisfy the contract.
4. Deployment is gated: a version can be deployed only if it's compatible with the versions of its consumers and providers in the target environment.

```mermaid
sequenceDiagram
    participant CT as Consumer tests (checkout)
    participant B as Pact Broker
    participant PV as Provider verification (merchant service CI)
    participant D as Deploy pipeline
    CT->>CT: test against Pact mock provider → pact file
    CT->>B: publish pact (consumer version, branch)
    B-->>PV: webhook: contract changed
    PV->>PV: start real provider, set provider states, replay interactions
    PV->>B: publish verification results
    D->>B: can-i-deploy merchant-service v1.42 to production?
    B-->>D: yes / no (based on verified matrix)
```

Key benefit: **consumers only specify what they use**, so providers can freely change other parts of the response, and provider teams learn exactly which consumers a change would break.

## Pact (consumer-driven)

```java
@ExtendWith(PactConsumerTestExt.class)
@PactTestFor(providerName = "merchant-service")
class MerchantClientPactTest {

    @Pact(consumer = "checkout-service")
    V4Pact merchantExists(PactDslWithProvider builder) {
        return builder
            .given("merchant m_42 exists and is active")                 // provider state
            .uponReceiving("a request for merchant m_42")
                .path("/v1/merchants/m_42")
                .method("GET")
                .headers("Authorization", "Bearer token")
            .willRespondWith()
                .status(200)
                .headers(Map.of("Content-Type", "application/json"))
                .body(new PactDslJsonBody()
                    .stringValue("id", "m_42")
                    .stringMatcher("status", "ACTIVE|SUSPENDED", "ACTIVE")
                    .stringMatcher("settlementCurrency", "[A-Z]{3}", "INR"))     // only fields checkout uses
            .toPact(V4Pact.class);
    }

    @Test
    @PactTestFor(pactMethod = "merchantExists")
    void fetchesMerchant(MockServer mockServer) {
        MerchantClient client = new MerchantClient(mockServer.getUrl());
        Merchant m = client.get("m_42");
        assertThat(m.settlementCurrency()).isEqualTo("INR");
    }
}
```

Provider side:

```java
@Provider("merchant-service")
@PactBroker                                     // fetch pacts from the broker
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class MerchantProviderPactTest {

    @LocalServerPort int port;

    @BeforeEach
    void target(PactVerificationContext ctx) { ctx.setTarget(new HttpTestTarget("localhost", port)); }

    @TestTemplate
    @ExtendWith(PactVerificationInvocationContextProvider.class)
    void verify(PactVerificationContext ctx) { ctx.verifyInteraction(); }

    @State("merchant m_42 exists and is active")
    void merchantExists() { testData.createMerchant("m_42", ACTIVE, "INR"); }
}
```

Pact essentials:

- **Matchers** (type, regex, `eachLike`) instead of exact values make contracts robust to data differences.
- **Provider states** set up data for each interaction.
- **Pact Broker** (or PactFlow) stores contracts and verification results, and provides **`can-i-deploy`** and environment tracking.
- Supports **message pacts** for asynchronous events (the consumer specifies the message it expects, and the provider verifies it can produce it).
- Language-agnostic: consumers and providers can use different stacks.

## Spring Cloud Contract (producer-driven)

The **provider** writes contracts (Groovy, YAML, Java or Kotlin DSL) in its repository, often with consumer input via pull requests:

```yaml
# contracts/merchant/shouldReturnActiveMerchant.yml
request:
  method: GET
  url: /v1/merchants/m_42
response:
  status: 200
  headers:
    Content-Type: application/json
  body:
    id: m_42
    status: ACTIVE
    settlementCurrency: INR
  matchers:
    body:
      - path: $.settlementCurrency
        type: by_regex
        value: "[A-Z]{3}"
```

- The plugin **generates provider tests** from contracts (verifying the real controller) and **WireMock stubs** published as a stub JAR.
- Consumers use the stubs (`@AutoConfigureStubRunner`) in their tests, so stubs are guaranteed to match verified provider behaviour.
- JVM- and Spring-centric. Fits organisations where providers own the contract and coordinate changes.

| | Pact | Spring Cloud Contract |
|---|---|---|
| Who writes contracts | Consumers | Providers (with consumer input) |
| Languages | Many | JVM-centric (stubs usable via Docker by others) |
| Broker / can-i-deploy | Yes (Pact Broker, PactFlow) | No built-in broker. Stubs via artifact repositories |
| Messaging | Message pacts | Messaging contracts |
| Strength | Consumers drive, precise usage tracking | Tight Spring integration, generated tests and stubs |

## Schema-based and provider-driven approaches

- **OpenAPI-driven:** the provider publishes an OpenAPI spec. CI checks **backward compatibility** between versions (tools like openapi-diff or oasdiff flag removed fields or tightened requirements), and both sides validate against the spec (request and response validation in tests). It's less precise than CDC (it doesn't know which fields consumers use) but cheap and widely applicable, especially for public APIs with unknown consumers.
- **Bi-directional contract testing** (PactFlow): consumers publish pacts, providers publish their OpenAPI spec plus evidence it's tested, and the broker checks compatibility without provider verification runs.
- **Events and Schema Registry:** for Kafka, a **schema registry** (Avro, Protobuf or JSON Schema) with **compatibility rules** enforced at publish time is the main contract mechanism (see [KRaft, Compaction and Streams](../06-kafka/kraft-compaction-streams.md)):

| Compatibility mode | Guarantees | Allowed changes (Avro, roughly) |
|---|---|---|
| `BACKWARD` (Confluent default) | Consumers using the new schema can read data written with the previous schema | Delete fields, add fields with defaults |
| `FORWARD` | Consumers using the old schema can read data written with the new one | Add fields, delete fields with defaults |
| `FULL` | Both | Add or delete only fields with defaults |
| `*_TRANSITIVE` | Against all previous versions, not just the last | |

Choose based on deployment order: with `BACKWARD`, upgrade consumers first. With `FORWARD`, producers first.

## Compatibility rules for API evolution

Whatever the tooling, these rules prevent most breaks (see [API Design](../01-fundamentals/api-design.md)):

- Additive changes only within a version: new optional fields, new endpoints.
- Consumers ignore unknown fields (tolerant reader) and handle unknown enum values.
- Never rename, remove or change the meaning or type of a field without a new version and deprecation period.
- Don't make optional request fields required.

## Where contract tests fit

| Test type | Answers |
|---|---|
| Unit | Does my logic work? |
| Integration | Does my service work with its real infrastructure? |
| **Contract** | Do my service and its neighbours agree on the interface? |
| End-to-end | Does the whole system work together for critical journeys? |

Contract tests **reduce** but don't eliminate end-to-end tests: keep a few smoke tests for critical flows in staging.

## Real-world backend examples

- **Checkout ↔ merchant service:** Pact consumer tests in checkout, provider verification in the merchant service's CI, `can-i-deploy` gating both pipelines.
- **Public payments API:** OpenAPI as the contract, breaking-change detection in CI (oasdiff), SDKs generated from the spec, and response validation in integration tests.
- **`payment-events` topic:** Avro schemas in a schema registry with `BACKWARD_TRANSITIVE` compatibility, and producer builds failing if they introduce incompatible changes.
- **PSP integration:** consumer-side contract tests aren't possible with an external provider, so validate responses against the provider's published schema and run sandbox smoke tests.

## Common mistakes and misconceptions

- **"Contract tests replace functional tests of the provider."** They verify the interface shape and key behaviours, not all business logic.
- **Overly specific contracts** (exact values, every field), which make providers unable to change anything.
- **Publishing contracts without a broker and deployment gate**, so nobody acts on failures.
- **Ignoring event contracts**, where most silent breaks in event-driven systems happen.
- **No provider states**, causing verifications to depend on whatever data exists.

## Interview questions

<details>
<summary>1. What is consumer-driven contract testing?</summary>

Consumers write tests describing the requests they send and the response parts they depend on, generating contracts. Those are shared through a broker and verified against the real provider in the provider's pipeline, with provider states for test data. Breaking changes are detected in the provider's build before deployment, and deployment can be gated on compatibility with consumers in the target environment (`can-i-deploy`).
</details>

<details>
<summary>2. Pact vs Spring Cloud Contract?</summary>

Pact is consumer-driven and language-agnostic, with a broker that tracks which versions are verified against each other and supports deployment gating. Spring Cloud Contract is provider-driven and JVM-centric: providers write contracts that generate both provider tests and WireMock stubs for consumers. Choose Pact for many teams and languages with consumer-led change, and Spring Cloud Contract for Spring-heavy organisations where providers own the interface.
</details>

<details>
<summary>3. How do you contract-test asynchronous events?</summary>

Use a schema registry with compatibility rules enforced when producers register schemas, so incompatible changes fail at build or publish time. Optionally add message contracts (Pact message pacts or Spring Cloud Contract messaging) for semantics beyond the schema. Pick the compatibility mode according to whether consumers or producers upgrade first.
</details>

<details>
<summary>4. Why not rely on end-to-end tests to catch integration breaks?</summary>

They need a full environment with all services, are slow and flaky, fail late, make it hard to pinpoint which change broke what, and grow combinatorially with the number of services. Contract tests run in each service's own pipeline in seconds and tell the provider exactly which consumer expectation broke.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A provider team wants to remove a field they believe nobody uses.</summary>

With consumer-driven contracts, check the broker: if no consumer contract references the field, removal is safe for known consumers. If some do, coordinate with them. For public APIs with unknown consumers, follow the deprecation process (announce, monitor usage, sunset in a new version) rather than removing it in place.
</details>

<details>
<summary>Scenario B: A Kafka producer added a required field to an event schema and consumers crashed.</summary>

The change wasn't backward compatible, and nothing enforced compatibility. Introduce a schema registry with `BACKWARD` (or `FULL`) transitive compatibility and register schemas in CI, so incompatible changes fail the producer's build. Add the field with a default, deploy consumers that understand it, then rely on it.
</details>

## What an SDE-2 should know

- Why contract tests exist, and their place between integration and end-to-end tests.
- The consumer-driven flow: consumer tests, broker, provider verification with provider states, `can-i-deploy`.
- Pact vs Spring Cloud Contract.
- OpenAPI compatibility checks and schema-registry compatibility modes for events.
- API evolution rules that keep contracts stable.

## Quick revision summary

- Contracts capture consumer expectations and are verified against real providers in their CI.
- Pact: consumer-driven, broker, provider states, `can-i-deploy`, message pacts, multi-language.
- Spring Cloud Contract: provider-written DSL generates provider tests + WireMock stubs.
- OpenAPI: breaking-change diffs for public APIs. Schema registry: BACKWARD/FORWARD/FULL(_TRANSITIVE) for events.
- Contracts reduce, not replace, end-to-end smoke tests.

## Sources

- Pact documentation: https://docs.pact.io/
- Pact, Consumer-driven contracts introduction: https://docs.pact.io/getting_started/how_pact_works
- Pact Broker, can-i-deploy: https://docs.pact.io/pact_broker/can_i_deploy
- Pact JVM (JUnit 5 consumer and provider): https://docs.pact.io/implementation_guides/jvm
- Spring Cloud Contract reference: https://docs.spring.io/spring-cloud-contract/reference/
- Martin Fowler, "Consumer-Driven Contracts: A Service Evolution Pattern" (Ian Robinson): https://martinfowler.com/articles/consumerDrivenContracts.html
- Confluent documentation, Schema evolution and compatibility: https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html
- oasdiff (OpenAPI breaking-change detection): https://github.com/oasdiff/oasdiff
- PactFlow, Bi-directional contract testing: https://docs.pactflow.io/docs/bi-directional-contract-testing
