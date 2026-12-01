# IoC, Dependency Injection and Bean Lifecycle

**Priority: Must know.** Every Spring question eventually reaches the container: how beans are created, in which order callbacks run, where proxies come from, why circular dependencies fail, and why a prototype bean injected into a singleton isn't "new" each time. This chapter covers the container. Startup and auto-configuration are in [Auto-Configuration](auto-configuration.md), and proxies in depth are in [AOP and Proxies](aop-proxies.md).

Versions: Spring Framework 6.x with Spring Boot 3.x.

## What IoC and DI are

**Inversion of Control (IoC):** your objects don't create or look up their dependencies; a container does, and calls your code. **Dependency Injection (DI)** is the form IoC takes in Spring: the container passes dependencies in through constructors, setters or fields.

Why it exists:

- **Decoupling:** a `PaymentService` depends on a `PspClient` interface, not on how a specific client is built or configured.
- **Testability:** dependencies can be replaced with fakes or mocks.
- **Centralised lifecycle and configuration:** creation, configuration, proxies (transactions, security, metrics) and shutdown are applied uniformly.
- **Cross-cutting behaviour:** because the container creates objects, it can wrap them in proxies. This is how `@Transactional` and `@Cacheable` work.

## Core building blocks

| Concept | Role |
|---|---|
| `BeanDefinition` | Metadata describing how to create a bean: class or factory method, scope, dependencies, init/destroy methods, lazy flag, primary flag |
| `BeanFactory` | The basic container: creates and wires beans on demand |
| `ApplicationContext` | A `BeanFactory` plus events, internationalisation, resource loading, environment and profiles, and **eager instantiation of singletons at startup**. In practice you always use this |
| `BeanFactoryPostProcessor` | Modifies **bean definitions** before any bean is created (for example `PropertySourcesPlaceholderConfigurer` resolves `${...}`, `ConfigurationClassPostProcessor` processes `@Configuration` classes) |
| `BeanPostProcessor` | Modifies **bean instances** during creation (autowiring, `@PostConstruct`, creating AOP proxies) |

Bean definitions come from component scanning (`@Component`, `@Service`, `@Repository`, `@Controller`, `@Configuration`), `@Bean` methods, auto-configuration, `@Import`, and imported XML (rare today).

## Injection styles

```java
@Service
public class PaymentService {
    private final PspClient psp;
    private final PaymentRepository repo;

    // Constructor injection: preferred. With a single constructor, @Autowired is optional.
    public PaymentService(PspClient psp, PaymentRepository repo) {
        this.psp = psp;
        this.repo = repo;
    }
}
```

| Style | Pros | Cons |
|---|---|---|
| **Constructor** (recommended) | Immutable (`final`) fields, required dependencies explicit, works without Spring in tests, circular dependencies fail fast | Long constructors signal a class with too many responsibilities, which is useful feedback |
| Setter | Optional dependencies, reconfiguration | Object can exist half-initialised |
| Field (`@Autowired` on a field) | Concise | Hidden dependencies, needs reflection for tests, can't be `final` |

### Resolving which bean to inject

1. **By type.** If exactly one candidate exists, it is injected.
2. With several candidates: a bean marked **`@Primary`** wins. Otherwise a **`@Qualifier("name")`** on the injection point selects one. As a fallback, the parameter or field name is matched against bean names.
3. `List<PaymentMethodHandler>` injects all candidates (ordered by `@Order` or `Ordered`), and `Map<String, PaymentMethodHandler>` injects them keyed by bean name. This is a clean strategy-pattern implementation:

```java
@Component
class PaymentRouter {
    private final Map<String, PaymentMethodHandler> handlers;   // "card" -> CardHandler, "upi" -> UpiHandler
    PaymentRouter(Map<String, PaymentMethodHandler> handlers) { this.handlers = handlers; }

    PaymentResult route(PaymentRequest r) {
        var h = handlers.get(r.method());
        if (h == null) throw new UnsupportedPaymentMethodException(r.method());
        return h.handle(r);
    }
}
```

4. `Optional<T>` or `ObjectProvider<T>` for optional or lazily resolved dependencies.

`NoSuchBeanDefinitionException` and `NoUniqueBeanDefinitionException` are the failures for zero or multiple candidates.

## Bean scopes

| Scope | Instances | Notes |
|---|---|---|
| **singleton** (default) | One per `ApplicationContext` | Shared across all threads, so **it must be thread-safe**. Keep it stateless |
| prototype | New instance per request to the container | Spring doesn't manage its destruction (no `@PreDestroy` callbacks) |
| request | One per HTTP request | Web-aware contexts only |
| session | One per HTTP session | |
| application | One per `ServletContext` | |
| websocket | One per WebSocket session | |

A Spring singleton is "one per container", not a JVM-wide singleton like the GoF pattern. Two contexts mean two instances.

### Scoped dependency problem

A prototype (or request-scoped) bean injected into a singleton is resolved **once**, when the singleton is created, so the singleton keeps the same instance forever. Solutions:

```java
@Component
class ReportService {
    private final ObjectProvider<ReportBuilder> builders;   // ReportBuilder is @Scope("prototype")
    ReportService(ObjectProvider<ReportBuilder> builders) { this.builders = builders; }

    Report build(Request r) {
        ReportBuilder b = builders.getObject();             // a fresh instance each call
        return b.build(r);
    }
}
```

Other options are `@Lookup` method injection, or a **scoped proxy** (`@Scope(value = "request", proxyMode = ScopedProxyMode.TARGET_CLASS)`): the singleton holds a proxy that resolves the current request's instance on every method call, using a ThreadLocal-bound request context.

## The bean lifecycle

```mermaid
flowchart TD
    A[Bean definition registered] --> B[BeanFactoryPostProcessors modify definitions]
    B --> C[Instantiate: constructor / factory method<br/>constructor injection happens here]
    C --> D[Populate properties: field and setter injection]
    D --> E[Aware callbacks:<br/>BeanNameAware, BeanFactoryAware, ApplicationContextAware]
    E --> F[BeanPostProcessor.postProcessBeforeInitialization<br/>@PostConstruct runs here]
    F --> G[InitializingBean.afterPropertiesSet]
    G --> H["Custom init-method (@Bean initMethod)"]
    H --> I[BeanPostProcessor.postProcessAfterInitialization<br/>AOP proxies created here]
    I --> J[Bean ready: the proxy, if any, is what others receive]
    J --> K[Context closing]
    K --> L[@PreDestroy]
    L --> M[DisposableBean.destroy]
    M --> N["Custom destroy-method"]
```

Key points:

- **`@PostConstruct` runs after injection**, so dependencies are available. It runs before AOP proxies are applied, and it's called on the target object, so calling a `@Transactional` method of the same bean from `@PostConstruct` **does not start a transaction**. Use `ApplicationReadyEvent`/`SmartInitializingSingleton` for work that needs proxies or a fully started application.
- **AOP proxies are created in `postProcessAfterInitialization`** (by `AnnotationAwareAspectJAutoProxyCreator`, the "auto-proxy creator"). The bean other beans receive may be a proxy, not your class.
- **Destruction callbacks** run for singletons on context close (on JVM shutdown via the shutdown hook Spring Boot registers). Prototype beans get no destruction callbacks.
- `SmartLifecycle` beans (web server, Kafka listener containers, schedulers) are started after all singletons are created, and stopped in phase order on shutdown. This is how graceful shutdown stops consumers before pools are closed.

## Startup and the container's refresh

At `ApplicationContext.refresh()` (triggered by `SpringApplication.run`):

1. Load bean definitions (component scan, configuration classes, auto-configuration).
2. Invoke `BeanFactoryPostProcessor`s.
3. Register `BeanPostProcessor`s.
4. Initialise message sources and the event multicaster.
5. `onRefresh()`: Spring Boot **creates the embedded web server** here.
6. Register listeners.
7. **Instantiate all non-lazy singletons** (dependency order).
8. Finish refresh: start `Lifecycle` beans, publish `ContextRefreshedEvent`.

Eager singleton creation means **configuration errors fail at startup**, not on the first request. `spring.main.lazy-initialization=true` defers creation, which speeds startup but moves errors into runtime and the first-request latency.

## @Configuration and @Bean

```java
@Configuration   // proxyBeanMethods = true by default ("full" mode)
class PspConfig {
    @Bean
    RestClient pspRestClient(RestClient.Builder builder) {
        return builder.baseUrl("https://psp.example.com").build();
    }

    @Bean
    PspClient pspClient() {
        return new HttpPspClient(pspRestClient());   // returns the SAME singleton, not a new instance
    }
}
```

- In **full mode**, Spring subclasses the `@Configuration` class with CGLIB, and calls between `@Bean` methods are intercepted to return the container's singleton.
- In **lite mode** (`@Configuration(proxyBeanMethods = false)`, or `@Bean` methods in a `@Component`), inter-method calls are plain Java calls that **create new instances**. Spring Boot's own auto-configurations use `proxyBeanMethods = false` for faster startup and declare dependencies as method parameters instead.
- `@Bean` methods returning `BeanFactoryPostProcessor`s should be `static`, so they don't force early creation of their configuration class.

## Circular dependencies

`A` needs `B`, and `B` needs `A`.

- With **constructor injection**, Spring cannot create either first, so it fails with `BeanCurrentlyInCreationException` ("The dependencies of some of the beans in the application context form a cycle").
- With field or setter injection, Spring historically resolved cycles between singletons using **early references**: a three-level cache (`singletonObjects`, `earlySingletonObjects`, `singletonFactories`) exposes a partially constructed bean (or an early proxy) to break the cycle.
- **Since Spring Boot 2.6, circular references are prohibited by default** (`spring.main.allow-circular-references=false`), so even field-injection cycles fail at startup.

Fix the design rather than re-enabling cycles: extract the shared logic into a third bean, use events, or invert one dependency. `@Lazy` on one injection point (which injects a lazy-resolution proxy) is a last-resort workaround.

## Application events

```java
public record PaymentCaptured(String paymentId, long amountMinor) {}

@Service
class CaptureService {
    private final ApplicationEventPublisher events;
    CaptureService(ApplicationEventPublisher events) { this.events = events; }

    @Transactional
    public void capture(String id) {
        // ... update payment
        events.publishEvent(new PaymentCaptured(id, 1999));
    }
}

@Component
class ReceiptListener {
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)   // default phase
    void onCaptured(PaymentCaptured e) { /* send receipt only if the transaction committed */ }
}
```

- `@EventListener` handlers run **synchronously in the publisher's thread** (and in its transaction) unless combined with `@Async`.
- `@TransactionalEventListener` defers handling until the transaction phase (`AFTER_COMMIT` by default). If there is no transaction, the event is **dropped** unless `fallbackExecution = true`.
- These are in-process events. They are lost on a crash after commit, so they're not a substitute for the [outbox pattern](../07-distributed-systems/outbox-cdc.md) when delivery must be guaranteed.

## Configuration properties

```java
@ConfigurationProperties(prefix = "psp")
@Validated
public record PspProperties(
        @NotBlank String baseUrl,
        @NotNull Duration connectTimeout,
        @NotNull Duration readTimeout,
        @Min(1) int maxConcurrentCalls) {}
```

Enable with `@EnableConfigurationProperties(PspProperties.class)` or `@ConfigurationPropertiesScan`. Prefer `@ConfigurationProperties` over scattered `@Value`: they're type-safe, validated at startup, support relaxed binding (`PSP_READ_TIMEOUT` → `psp.read-timeout`), and document themselves through metadata. Property source precedence is covered in [Auto-Configuration](auto-configuration.md).

## Real-world backend examples

- **Payment method strategy** with `Map<String, Handler>` injection, adding a new method by adding a bean.
- **Per-merchant PSP clients** created by a factory bean from configuration, each with its own timeouts and credentials.
- **Thread-safety bug:** a singleton `@Service` holding a `SimpleDateFormat` or a mutable "current merchant" field shared across requests, causing corrupted data under load.
- **Startup warm-up** in an `ApplicationReadyEvent` listener (load caches, prime connections) after proxies exist and the context is fully started.
- **Receipt emails** triggered by `@TransactionalEventListener(AFTER_COMMIT)` so they're never sent for rolled-back payments.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| `NoUniqueBeanDefinitionException` | Two beans of the same type | `@Primary`, `@Qualifier`, or inject a collection |
| `NoSuchBeanDefinitionException` | Not scanned (package outside the scan base), condition not met, wrong profile | Check the package of `@SpringBootApplication`, the conditions report |
| Startup fails with "form a cycle" | Circular dependency | Redesign. Avoid re-enabling cycles |
| `@Transactional` ignored in `@PostConstruct` | Called on the target before proxying | Use `ApplicationReadyEvent` |
| Prototype bean behaves like a singleton | Injected once into a singleton | `ObjectProvider`, `@Lookup`, scoped proxy |
| Data from one request appears in another | Mutable state in a singleton | Stateless beans, request-scoped objects, local variables |
| `@Bean` call returns a new instance unexpectedly | Lite mode | Inject as a method parameter, or full mode |
| `@PreDestroy` not called | Prototype scope, or JVM killed with SIGKILL | Manage resources explicitly, graceful shutdown |
| Event listener never fires | `@TransactionalEventListener` without a transaction | `fallbackExecution = true` or publish inside a transaction |

## Performance considerations

- Startup time grows with the number of beans, classpath scanning and auto-configurations. Narrow scanning, avoid heavy work in constructors and `@PostConstruct`, consider CDS or AOT (see [JVM Architecture](../02-java-jvm/jvm-architecture.md)).
- Singletons cost nothing per request. Prototype beans and request-scoped proxies add allocation and lookup cost.
- Proxies add a small per-call overhead. Irrelevant compared with I/O, but deep proxy chains complicate stack traces.

## Trade-offs

| Choice | Pros | Cons |
|---|---|---|
| Component scanning | Little configuration | Implicit. Harder to see what's registered |
| Explicit `@Bean` configuration | Clear, configurable third-party objects | More code |
| `@ConfigurationProperties` | Type-safe, validated, grouped | Slightly more setup than `@Value` |
| Lazy initialisation | Faster startup | Errors at runtime, slower first requests |

## Common mistakes and misconceptions

- **"Spring singleton = thread-safe."** It's shared, so you must make it thread-safe.
- **Field injection everywhere.**
- **Doing I/O or heavy work in constructors.**
- **Calling proxied methods from `@PostConstruct` or from the same class.**
- **Re-enabling circular references instead of fixing the design.**
- **Assuming `@EventListener` is asynchronous or survives crashes.**
- **Confusing `BeanFactoryPostProcessor` (definitions) and `BeanPostProcessor` (instances).**

## Interview questions

<details>
<summary>1. What is IoC and how does Spring implement it?</summary>

Inversion of control means the framework creates objects and supplies their dependencies instead of objects constructing them. Spring reads bean definitions from scanning, `@Bean` methods and auto-configuration, then the `ApplicationContext` instantiates beans in dependency order, injects dependencies via constructors, setters or fields, runs lifecycle callbacks, applies post-processors (including proxy creation), and manages destruction on shutdown.
</details>

<details>
<summary>2. Walk through the bean lifecycle.</summary>

The definition is registered and possibly modified by `BeanFactoryPostProcessor`s. The bean is instantiated (constructor injection), properties are populated (field and setter injection), Aware callbacks run, then `BeanPostProcessor.postProcessBeforeInitialization` (which triggers `@PostConstruct`), `afterPropertiesSet`, and a custom init method. Then `postProcessAfterInitialization`, where AOP proxies are created. The bean, or its proxy, is ready. On shutdown: `@PreDestroy`, `DisposableBean.destroy`, then the custom destroy method. Prototype beans skip the destruction phase.
</details>

<details>
<summary>3. Why is constructor injection preferred?</summary>

Dependencies become explicit and `final`, the object can't exist partially initialised, it's trivial to construct in unit tests without a container, circular dependencies fail fast, and long constructors reveal classes doing too much.
</details>

<details>
<summary>4. How does Spring handle circular dependencies?</summary>

Constructor-injection cycles can't be resolved and fail at startup. For field or setter injection between singletons, Spring could expose an early reference to a bean still being created through its three-level singleton cache. Since Boot 2.6 circular references are disallowed by default. The right fix is to restructure: extract a shared component, use events, or invert a dependency.
</details>

<details>
<summary>5. What happens when you inject a prototype bean into a singleton?</summary>

The prototype is resolved once when the singleton is created, so the singleton always uses the same instance. To get a new instance per use, inject `ObjectProvider<T>` and call `getObject()`, use `@Lookup` method injection, or use a scoped proxy.
</details>

<details>
<summary>6. BeanFactoryPostProcessor vs BeanPostProcessor?</summary>

A `BeanFactoryPostProcessor` runs before any regular beans are created and modifies bean definitions (placeholders, configuration class processing). A `BeanPostProcessor` runs for each bean instance during creation and can modify or wrap it, for example injecting `@Autowired` fields, invoking `@PostConstruct`, or returning an AOP proxy.
</details>

<details>
<summary>7. What does proxyBeanMethods control on @Configuration?</summary>

With `true` (the default), the configuration class is CGLIB-proxied so calls between `@Bean` methods return the singleton from the container. With `false` (lite mode), those calls are ordinary method calls that create new objects. Lite mode avoids the CGLIB subclass and speeds startup, so inter-bean dependencies should be passed as method parameters.
</details>

<details>
<summary>8. How do @EventListener and @TransactionalEventListener differ?</summary>

`@EventListener` runs synchronously when the event is published, in the same thread and transaction. `@TransactionalEventListener` defers execution to a transaction phase, by default after commit, so side effects happen only for committed changes. Without an active transaction it is skipped unless `fallbackExecution` is set. Both are in-memory and lost on a crash.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Under load, merchant A occasionally sees merchant B's data in responses.</summary>

Shared mutable state in a singleton: a field storing the "current merchant", a reused non-thread-safe object, or a ThreadLocal not cleared on a pooled thread. Find mutable fields in singletons and remove them: pass context as method parameters, use request-scoped beans or properly scoped ThreadLocals cleared in `finally`. Add a concurrency test that interleaves merchants.
</details>

<details>
<summary>Scenario B: After a refactor, the app fails to start: "The dependencies of some of the beans in the application context form a cycle: paymentService → ledgerService → paymentService".</summary>

Find why each needs the other. Typically the ledger needs a small piece of payment logic. Extract that into a third component both depend on, or have the payment service publish an event the ledger handles. Avoid `spring.main.allow-circular-references=true`, which hides the design problem.
</details>

## What an SDE-2 should know

- IoC/DI concepts, `ApplicationContext` vs `BeanFactory`, and bean definitions.
- Injection styles and resolution by type, `@Primary`, `@Qualifier`, collections.
- Scopes and the scoped-dependency problem.
- The full lifecycle order, where proxies are created, and the `@PostConstruct` pitfall.
- Full vs lite configuration mode.
- Circular dependency behaviour and Boot's default.
- Application events and transactional listeners.

## Quick revision summary

- Container builds beans from definitions. `ApplicationContext` eagerly creates singletons at startup.
- Prefer constructor injection. Resolve by type, then `@Primary`/`@Qualifier`.
- Singleton per context, shared by threads: keep it stateless. Prototype into singleton = same instance unless `ObjectProvider`.
- Lifecycle: instantiate → inject → Aware → before-init (`@PostConstruct`) → init → after-init (**proxies**) → ready → `@PreDestroy`.
- BFPP edits definitions, BPP edits instances.
- Circular references disabled by default since Boot 2.6.
- `@TransactionalEventListener` = after commit, in memory.

## Sources

- Spring Framework reference, The IoC container: https://docs.spring.io/spring-framework/reference/core/beans.html
- Spring Framework reference, Dependency injection: https://docs.spring.io/spring-framework/reference/core/beans/dependencies/factory-collaborators.html
- Spring Framework reference, Bean scopes: https://docs.spring.io/spring-framework/reference/core/beans/factory-scopes.html
- Spring Framework reference, Customizing the nature of a bean (lifecycle callbacks): https://docs.spring.io/spring-framework/reference/core/beans/factory-nature.html
- Spring Framework reference, Container extension points: https://docs.spring.io/spring-framework/reference/core/beans/factory-extension.html
- Spring Framework reference, Full vs lite `@Bean` mode: https://docs.spring.io/spring-framework/reference/core/beans/java/basic-concepts.html
- Spring Framework reference, Transaction-bound events: https://docs.spring.io/spring-framework/reference/data-access/transaction/event.html
- Spring Boot 2.6 release notes (circular references prohibited by default): https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-2.6-Release-Notes
- Spring Boot reference, Type-safe configuration properties: https://docs.spring.io/spring-boot/reference/features/external-config.html#features.external-config.typesafe-configuration-properties
