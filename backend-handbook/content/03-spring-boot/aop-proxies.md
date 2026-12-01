# AOP and Proxies

**Priority: Must know.** `@Transactional`, `@Cacheable`, `@Async`, `@PreAuthorize`, `@Retryable` and method validation all work through proxies. Most "my annotation is ignored" bugs come from not understanding them. You should be able to explain JDK vs CGLIB proxies, why self-invocation bypasses advice, which methods can't be advised, and how advice ordering works.

## What AOP is and why it exists

**Aspect-oriented programming** separates **cross-cutting concerns** (transactions, security, caching, logging, metrics, retries) from business code. Instead of writing transaction begin/commit in every service method, you declare `@Transactional`, and an aspect applies the behaviour around the method.

Vocabulary:

| Term | Meaning |
|---|---|
| **Aspect** | A module of cross-cutting behaviour (a class with `@Aspect`) |
| **Join point** | A point in execution where advice can apply. In Spring AOP: **method execution only** |
| **Pointcut** | An expression selecting join points (`execution(* com.acme..*Service.*(..))`, `@annotation(...)`) |
| **Advice** | The code that runs: `@Before`, `@AfterReturning`, `@AfterThrowing`, `@After` (finally), `@Around` |
| **Advisor** | Pointcut + advice. Infrastructure annotations like `@Transactional` are implemented as advisors |
| **Target** | The original object |
| **Proxy** | The object Spring hands out instead of the target, which runs advice and delegates |
| **Weaving** | Linking aspects to targets. Spring AOP weaves **at runtime with proxies** |

## How Spring AOP works: proxies

When a bean matches any advisor, the auto-proxy creator (a `BeanPostProcessor`) replaces it in `postProcessAfterInitialization` with a proxy (see the [bean lifecycle](ioc-di-beans.md#the-bean-lifecycle)). Every other bean is injected with the **proxy**.

```mermaid
sequenceDiagram
    participant C as Caller (OrderController)
    participant P as Proxy (PaymentService$$SpringCGLIB)
    participant I as Interceptor chain<br/>(security, transaction, retry...)
    participant T as Target PaymentService
    C->>P: pay(cmd)
    P->>I: invoke advice chain
    I->>I: before advice (e.g. begin transaction)
    I->>T: pay(cmd)
    T-->>I: result / exception
    I->>I: after advice (commit / rollback)
    I-->>P: result
    P-->>C: result
```

### JDK dynamic proxies vs CGLIB

| | JDK dynamic proxy | CGLIB (class-based) proxy |
|---|---|---|
| Mechanism | `java.lang.reflect.Proxy` implements the target's **interfaces** | Generates a **subclass** of the target at runtime |
| Requires | The bean implements at least one interface | A non-final class with an accessible constructor |
| Injectable as | Interface type only. Injecting the concrete class fails | Interface or concrete class |
| Cannot intercept | Methods not on the interface | **`final` methods**, **`private` methods**, `static` methods. `final` classes can't be proxied at all |

**Spring Boot defaults to CGLIB** (`spring.aop.proxy-target-class=true`), even when interfaces exist, which avoids "bean is of type `$Proxy123`, not `PaymentServiceImpl`" injection errors. Spring repackages CGLIB internally and uses Objenesis to instantiate proxies without calling the constructor twice.

**Kotlin note:** classes and methods are `final` by default, so Spring's Kotlin plugin (`kotlin-spring`, all-open) opens annotated classes.

### Which methods can be advised

- **Public** methods: always (for both proxy types).
- **Protected and package-private** methods: only with class-based (CGLIB) proxies. Since **Spring Framework 6.0**, `@Transactional` on protected or package-visible methods is honoured for class-based proxies. Interface-based proxies only see interface (public) methods.
- **Private, final and static** methods: never with proxies.

Annotating such a method gives **no error**. The annotation is silently ignored.

## Self-invocation: the most important pitfall

```java
@Service
public class PaymentService {

    public void processBatch(List<PaymentCmd> cmds) {
        for (PaymentCmd c : cmds) {
            pay(c);               // this.pay(): plain call on the target, the proxy is bypassed
        }
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void pay(PaymentCmd c) { ... }   // the REQUIRES_NEW transaction is NOT created here
}
```

The proxy wraps the object from the outside. Once execution is inside the target, `this` refers to the target, not the proxy, so internal calls never pass through the interceptor chain. The same applies to `@Async`, `@Cacheable`, `@Retryable`, `@PreAuthorize` and method validation.

Fixes, best first:

1. **Move the method to another bean** and inject it. Usually also a better design (the batch orchestrator vs the single-payment processor).
2. **Use programmatic APIs** where appropriate: `TransactionTemplate` for transactions.

   ```java
   private final TransactionTemplate requiresNew;   // configured with PROPAGATION_REQUIRES_NEW

   public void processBatch(List<PaymentCmd> cmds) {
       for (PaymentCmd c : cmds) {
           requiresNew.executeWithoutResult(status -> doPay(c));
       }
   }
   ```

3. **Self-injection** of the proxy (`@Lazy` self-reference or `ObjectProvider<PaymentService>`). Works but is a smell.
4. `AopContext.currentProxy()` with `@EnableAspectJAutoProxy(exposeProxy = true)`. Couples code to Spring AOP. Avoid.
5. **AspectJ weaving** (compile-time or load-time) advises the bytecode itself, so self-calls, private methods and even non-Spring objects are advised. More build complexity, rarely needed.

## Writing an aspect

```java
@Aspect
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
class TimedExternalCallAspect {
    private final MeterRegistry registry;
    TimedExternalCallAspect(MeterRegistry registry) { this.registry = registry; }

    @Around("@annotation(timed)")
    Object time(ProceedingJoinPoint pjp, TimedExternalCall timed) throws Throwable {
        Timer.Sample sample = Timer.start(registry);
        String outcome = "success";
        try {
            return pjp.proceed();                       // call the next advice or the target
        } catch (Throwable t) {
            outcome = t.getClass().getSimpleName();
            throw t;                                    // never swallow
        } finally {
            sample.stop(registry.timer("external.call", "name", timed.value(), "outcome", outcome));
        }
    }
}
```

Spring AOP uses AspectJ's annotations and pointcut language (`spring-boot-starter-aop` brings `aspectjweaver`), but **weaving is still proxy-based**. Prefer annotation-based pointcuts (`@annotation(...)`) over broad `execution(...)` patterns that might advise far more than intended.

For observability, prefer Micrometer's `@Observed`/`@Timed` (which also work through aspects) over custom aspects.

## Advice ordering

When multiple advisors apply to one method, they form a chain. Order is controlled by `@Order` or `Ordered` on aspects (lower value = higher precedence = **outermost**). The highest-precedence advice runs first on the way in and last on the way out.

Order matters for combinations:

| Combination | Desired order | Why |
|---|---|---|
| `@Retryable` + `@Transactional` | Retry **outside** transaction | Each attempt needs a fresh transaction. A retry inside a failed (rollback-only) transaction can't succeed |
| Security + transaction | Security outside | Don't open a transaction (and borrow a connection) for unauthorised calls |
| Caching + transaction | Cache outside | A cache hit shouldn't start a transaction |
| Metrics or logging | Outermost | Measure everything including other advice |

`@EnableTransactionManagement(order = ...)`, `@EnableRetry(order = ...)` and `@EnableCaching(order = ...)` set those advisors' order. Check the effective order in a stack trace or test it. Defaults vary per module, so **verify** rather than assume.

## Proxies and other surprises

| Surprise | Explanation |
|---|---|
| `getClass()` returns `PaymentService$$SpringCGLIB$$0` | CGLIB subclass. Use `AopUtils.getTargetClass()` / `ClassUtils.getUserClass()` |
| Fields of the proxy are `null` when inspected | Methods are delegated to the target. The proxy's own fields aren't initialised (Objenesis skips the constructor) |
| `equals`/`hashCode` comparisons across proxy and target | The proxy isn't the target. Avoid identity comparisons |
| Annotation on an interface method not detected | Spring's transaction and caching annotations are detected on interfaces for interface-based proxies. With CGLIB, behaviour has varied across versions. **Annotate the concrete class or method** |
| `@Transactional` in a `@PostConstruct` call | The proxy doesn't exist yet when `@PostConstruct` runs on the target |
| Objects created with `new` | Not Spring beans, so no proxy and no advice |

## Real-world backend examples

- **Batch refunds:** an orchestrator loops over refunds and calls a separate `RefundProcessor` bean whose `@Transactional(REQUIRES_NEW)` method commits each refund independently, so one failure doesn't roll back the batch.
- **PSP call metrics and tracing** through an `@Around` aspect or `@Observed`, tagged by PSP and outcome.
- **Audit logging** of administrative actions via an aspect on `@Audited` methods, writing an audit record after successful execution.
- **A `@Cacheable` lookup that never cached** because it was called from the same class.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| `@Transactional`, `@Async`, `@Cacheable` have no effect | Self-invocation, private/final method, object not a bean | Separate bean, public method, Spring-managed object |
| `BeanNotOfRequiredTypeException` (proxy is `$Proxy...`) | JDK proxy injected where the class type is required | CGLIB proxies (Boot default), or inject the interface |
| Can't proxy class | `final` class (records, Kotlin classes) | Make it non-final or use interfaces |
| Retry never succeeds | Retry inside a rollback-only transaction | Order retry outside the transaction |
| Advice runs too broadly | Overly generic pointcut | Annotation-based pointcuts |
| Exception swallowed by an aspect | `@Around` catching without rethrowing | Always rethrow or translate deliberately |

## Performance considerations

- Proxy invocation overhead is small (an interceptor chain and reflective or generated dispatch), negligible against I/O.
- CGLIB proxy generation costs startup time. AOT processing for native images precomputes proxies.
- Broad pointcuts advise many methods and add overhead everywhere. Keep them narrow.

## Trade-offs

| Approach | Strengths | Weaknesses |
|---|---|---|
| Spring AOP (proxies) | Zero build changes, works with beans | Method execution only, no self-invocation, no private/final |
| AspectJ weaving | Advises anything, including self-calls and fields | Build or agent setup, harder debugging |
| Explicit code (templates, decorators) | Obvious behaviour, no magic | Boilerplate in many places |

## Common mistakes and misconceptions

- **Expecting self-invocation to trigger advice.**
- **Annotating private methods** and assuming it works.
- **Assuming Spring AOP is "AspectJ".** It uses AspectJ's syntax, not its weaving.
- **Swallowing exceptions in around advice.**
- **Ignoring advice order** for retry + transaction.
- **Making service classes `final`** (or using Kotlin without the Spring plugin).

## Interview questions

<details>
<summary>1. How does @Transactional work under the hood?</summary>

During bean creation, an auto-proxy creator sees that the bean has methods matched by the transaction advisor and wraps it in a proxy (CGLIB by default in Boot). Callers receive the proxy. When a transactional method is called through it, `TransactionInterceptor` asks the `PlatformTransactionManager` to begin or join a transaction according to the attributes, binds resources such as the connection to the thread, invokes the target method, then commits or rolls back based on the outcome and rollback rules. Details in [Transaction Management](transactions.md).
</details>

<details>
<summary>2. JDK dynamic proxy vs CGLIB proxy?</summary>

JDK proxies implement the target's interfaces using `java.lang.reflect.Proxy`, so only interface methods are intercepted and the bean can be injected only by interface type. CGLIB generates a runtime subclass, so it can proxy classes without interfaces and be injected by class type, but it can't intercept final, private or static methods or proxy final classes. Spring Boot uses CGLIB by default.
</details>

<details>
<summary>3. Why doesn't a @Transactional method called from the same class start a transaction?</summary>

Advice lives in the proxy that wraps the bean. An internal call uses `this`, the target object, so it never passes through the proxy's interceptor chain. Fix by moving the method to another bean, using `TransactionTemplate`, injecting the proxy into itself, or switching to AspectJ weaving.
</details>

<details>
<summary>4. Which methods can't be advised by Spring AOP?</summary>

Private, final and static methods, any method on a final class, methods called internally (self-invocation), and methods of objects not managed by Spring. With interface-based proxies, also any method not declared on an interface. Since Spring 6, protected and package-private methods can be transactional with class-based proxies.
</details>

<details>
<summary>5. How is advice ordering controlled and why does it matter?</summary>

Via `@Order` or `Ordered` on aspects, or the `order` attribute on `@Enable...` annotations. Lower values have higher precedence and wrap outermost. It matters when combining concerns: retries must wrap transactions so each attempt gets a fresh transaction, and security checks should run before opening transactions or hitting caches.
</details>

<details>
<summary>6. What is the difference between Spring AOP and AspectJ?</summary>

Spring AOP creates runtime proxies and supports only method-execution join points on Spring beans. AspectJ is a full AOP framework that weaves aspects into bytecode at compile time or load time, supporting field access, constructors, self-invocation, private methods and non-Spring objects. Spring AOP uses AspectJ's annotation and pointcut syntax but not its weaver.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A batch job should commit each payment separately using REQUIRES_NEW, but one failure rolls back the whole batch.</summary>

The batch method calls the `REQUIRES_NEW` method on `this`, so no new transaction is created and everything runs in the outer transaction (or none). Move per-payment processing into a separate bean, or use a `TransactionTemplate` with `PROPAGATION_REQUIRES_NEW` inside the loop. Also catch failures per item so one bad payment doesn't abort the loop, and keep the outer method non-transactional to avoid a long transaction.
</details>

<details>
<summary>Scenario B: A @Cacheable merchant lookup shows no cache hits in metrics.</summary>

Likely self-invocation (called from within the same service), a private or final method, or a key that differs on every call (mutable or non-`equals` objects as keys). Call it through another bean, make it public, and define explicit keys. Verify with cache metrics.
</details>

## What an SDE-2 should know

- AOP vocabulary and that Spring AOP is proxy-based with method execution join points only.
- JDK vs CGLIB proxies, Boot's CGLIB default, and which methods can be advised.
- Self-invocation: why it fails and the fixes.
- How to write a safe `@Around` advice, and advice ordering for retry, security, caching and transactions.

## Quick revision summary

- Proxy created in `postProcessAfterInitialization`. Callers get the proxy.
- JDK = interfaces. CGLIB = subclass (Boot default). No final, private, static.
- Self-invocation bypasses advice: separate bean or `TransactionTemplate`.
- `@Around`: always `proceed()` and rethrow. Narrow pointcuts.
- Order: lower = outer. Retry outside transaction. Security outside transaction.
- Spring 6: protected and package-private methods advisable with CGLIB.

## Sources

- Spring Framework reference, AOP with Spring: https://docs.spring.io/spring-framework/reference/core/aop.html
- Spring Framework reference, Proxying mechanisms (self-invocation): https://docs.spring.io/spring-framework/reference/core/aop/proxying.html
- Spring Framework reference, Advice ordering: https://docs.spring.io/spring-framework/reference/core/aop/ataspectj/advice.html#aop-ataspectj-advice-ordering
- Spring Framework reference, Using `@Transactional` (method visibility, proxy mode): https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/annotations.html
- Spring Boot reference, AOP auto-configuration (`spring.aop.proxy-target-class`): https://docs.spring.io/spring-boot/reference/features/aop.html
- Eclipse AspectJ documentation: https://eclipse.dev/aspectj/docs.php
