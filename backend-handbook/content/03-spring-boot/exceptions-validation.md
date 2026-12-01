# Exception Handling and Validation

**Priority: Must know.** A production API needs consistent error responses, correct status codes, no leaked internals, and validation at the boundary. This chapter covers `@RestControllerAdvice`, RFC 9457 problem details (native in Spring 6), Bean Validation for bodies, parameters and services, and the edge cases (filter exceptions, method validation changes in Spring 6.1). Java exception fundamentals are in [Exception Handling (Java)](../02-java-jvm/exceptions.md), status-code semantics in [REST, HTTP Methods and Status Codes](../01-fundamentals/rest-http.md), and where exception resolvers sit in [MVC Request Lifecycle](mvc-lifecycle.md).

## Goals of API error handling

1. **Correct status codes**, so clients, gateways, retries and monitoring behave correctly.
2. **A consistent, machine-readable body**, with a stable error code clients can branch on.
3. **No leakage** of stack traces, SQL, class names, internal hosts or sensitive data.
4. **Traceability**: a correlation or trace id in the body or headers, and the full detail in logs.
5. **Logging once**, at the right level: 4xx are usually `warn`/`info` (client problems), 5xx are `error`.

## Problem details (RFC 9457) in Spring 6

Spring Framework 6 has first-class support for `application/problem+json`:

| Type | Role |
|---|---|
| `ProblemDetail` | The body: `type`, `title`, `status`, `detail`, `instance`, plus custom properties |
| `ErrorResponse` | Interface for exceptions that expose a status, headers and a `ProblemDetail` |
| `ErrorResponseException` | Base exception implementing `ErrorResponse` |
| `ResponseEntityExceptionHandler` | Base `@ControllerAdvice` that handles all Spring MVC framework exceptions and renders them as problem details |

Spring Boot can register a problem-details handler for framework exceptions with `spring.mvc.problemdetails.enabled=true`. Most teams extend `ResponseEntityExceptionHandler` in their own advice for full control.

## A global exception handler

```java
@RestControllerAdvice
public class ApiExceptionHandler extends ResponseEntityExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(ApiExceptionHandler.class);
    private static final URI TYPE_BASE = URI.create("https://api.example.com/problems/");

    // Domain exception: expected business outcome -> 422 with a stable code
    @ExceptionHandler(InsufficientFundsException.class)
    ProblemDetail insufficientFunds(InsufficientFundsException ex) {
        ProblemDetail pd = ProblemDetail.forStatusAndDetail(HttpStatus.UNPROCESSABLE_ENTITY,
                "Account balance is insufficient for this payment.");
        pd.setType(TYPE_BASE.resolve("insufficient-funds"));
        pd.setTitle("Insufficient funds");
        pd.setProperty("code", "INSUFFICIENT_FUNDS");
        return pd;
    }

    // State conflict -> 409
    @ExceptionHandler(IllegalPaymentStateException.class)
    ProblemDetail illegalState(IllegalPaymentStateException ex) {
        ProblemDetail pd = ProblemDetail.forStatusAndDetail(HttpStatus.CONFLICT, ex.getMessage());
        pd.setProperty("code", "ILLEGAL_STATE_TRANSITION");
        return pd;
    }

    // Optimistic locking conflict -> 409
    @ExceptionHandler(ObjectOptimisticLockingFailureException.class)
    ProblemDetail concurrentUpdate(ObjectOptimisticLockingFailureException ex) {
        ProblemDetail pd = ProblemDetail.forStatusAndDetail(HttpStatus.CONFLICT,
                "The resource was modified concurrently. Reload and retry.");
        pd.setProperty("code", "CONCURRENT_MODIFICATION");
        return pd;
    }

    // Validation of @RequestBody: override the framework handler to add field errors
    @Override
    protected ResponseEntity<Object> handleMethodArgumentNotValid(
            MethodArgumentNotValidException ex, HttpHeaders headers, HttpStatusCode status, WebRequest request) {
        ProblemDetail pd = ex.getBody();                         // already a 400 ProblemDetail
        pd.setTitle("Validation failed");
        pd.setProperty("code", "VALIDATION_FAILED");
        pd.setProperty("errors", ex.getBindingResult().getFieldErrors().stream()
                .map(fe -> Map.of("field", fe.getField(), "message", fe.getDefaultMessage()))
                .toList());                                       // never echo rejected values for sensitive fields
        return ResponseEntity.status(status).headers(headers).body(pd);
    }

    // Catch-all: 500 without internals; log full detail once
    @ExceptionHandler(Exception.class)
    ProblemDetail unexpected(Exception ex, HttpServletRequest req) {
        log.error("Unhandled error on {} {}", req.getMethod(), req.getRequestURI(), ex);
        ProblemDetail pd = ProblemDetail.forStatusAndDetail(HttpStatus.INTERNAL_SERVER_ERROR,
                "An unexpected error occurred.");
        pd.setProperty("code", "INTERNAL_ERROR");
        pd.setProperty("traceId", MDC.get("traceId"));
        return pd;
    }
}
```

Response for a validation failure:

```json
{
  "type": "about:blank",
  "title": "Validation failed",
  "status": 400,
  "detail": "Invalid request content.",
  "instance": "/v1/payments",
  "code": "VALIDATION_FAILED",
  "errors": [
    { "field": "amount", "message": "must be greater than 0" },
    { "field": "currency", "message": "must match \"[A-Z]{3}\"" }
  ]
}
```

### How handlers are selected

- `@ExceptionHandler` methods in the **controller** take precedence over those in `@ControllerAdvice`.
- Among advices, order by `@Order`. The first advice with a matching handler wins.
- Within an advice, the **closest matching exception type** in the hierarchy wins (by inheritance depth). The root cause is also matched if no handler matches the top-level exception.
- `@ControllerAdvice(basePackages = ..., assignableTypes = ...)` limits scope, for example different error formats for public and internal APIs.

### Exception design

- Define a small hierarchy of domain exceptions (`PaymentException` → `InsufficientFundsException`, `PaymentNotFoundException`, `IllegalPaymentStateException`). Map each type to one status and code.
- Exceptions can implement `ErrorResponse` (or extend `ErrorResponseException`) to carry their own status and problem detail, which keeps the advice smaller.
- Use **result types instead of exceptions for expected outcomes** in the domain (card declined is not exceptional), and translate to HTTP in the controller or advice.
- Map external failures deliberately: PSP timeout → 502/503/504 with a retryable code, not a generic 500 (see [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)).

## Default error handling and what not to leak

When no resolver handles an exception, Boot's `BasicErrorController` renders `/error`. Relevant properties (defaults in parentheses):

| Property | Production recommendation |
|---|---|
| `server.error.include-stacktrace` (`never`) | Keep `never` |
| `server.error.include-message` (`never`) | Keep `never`. Messages often contain internals |
| `server.error.include-binding-errors` (`never`) | Keep `never` or handle explicitly |
| `server.error.whitelabel.enabled` | Irrelevant for JSON APIs |

### Exceptions outside the DispatcherServlet

Exceptions thrown in servlet filters never reach `@ControllerAdvice`. Spring Security handles its own: `AuthenticationException` → `AuthenticationEntryPoint` (401), `AccessDeniedException` → `AccessDeniedHandler` (403), both of which you can customise to write problem details. For your own filters, write the error response in the filter, or inject the `HandlerExceptionResolver` bean (`handlerExceptionResolver`) and delegate to it so the same advice formats the error.

## Bean Validation

Spring Boot's `spring-boot-starter-validation` brings Hibernate Validator, the reference implementation of **Jakarta Validation 3.x** (`jakarta.validation.*` packages since Boot 3).

### Validating request bodies

```java
public record CreatePaymentRequest(
        @NotBlank @Size(max = 64) String orderId,
        @NotNull @Positive @Digits(integer = 12, fraction = 2) BigDecimal amount,
        @NotNull @Pattern(regexp = "[A-Z]{3}") String currency,
        @NotNull @Valid CardDetails card) {}          // @Valid cascades into nested objects

@PostMapping("/v1/payments")
ResponseEntity<PaymentResponse> create(@Valid @RequestBody CreatePaymentRequest req) { ... }
```

Failure → **`MethodArgumentNotValidException`** → 400 (handled by `ResponseEntityExceptionHandler`).

### Validating parameters (@PathVariable, @RequestParam): Spring 6.1 change

```java
@GetMapping("/v1/payments")
List<PaymentResponse> list(@RequestParam @Min(1) @Max(200) int limit) { ... }
```

- **Spring Framework 6.1+ (Boot 3.2+)** applies **built-in method validation** to controller methods when parameters have constraint annotations. Failures raise **`HandlerMethodValidationException`** (400), handled by `ResponseEntityExceptionHandler`. Class-level `@Validated` is not needed for this.
- **Before 6.1**, you needed `@Validated` on the controller class, and violations threw `ConstraintViolationException` through the AOP-based `MethodValidationPostProcessor`, which by default became a **500** unless you mapped it yourself.
- If a controller still has class-level `@Validated`, the AOP-based validation runs as well. Avoid mixing both mechanisms. **Verify** behaviour on your Spring version, and test that invalid parameters return 400.

### Validating in the service layer

```java
@Service
@Validated                                       // enables AOP method validation (proxy-based)
class PayoutService {
    public Payout schedule(@Valid PayoutCommand cmd, @NotBlank String merchantId) { ... }
}
```

Violations throw `ConstraintViolationException`. Map it to 400 in the advice if it can originate from client input, or treat it as a programming error (500) if it indicates internal misuse. Because this is proxy-based, **self-invocation bypasses it** (see [AOP and Proxies](aop-proxies.md)).

### Groups, cross-field and custom constraints

```java
// Cross-field rule as a class-level constraint
@Target(ElementType.TYPE) @Retention(RetentionPolicy.RUNTIME)
@Constraint(validatedBy = RefundAmountValidator.class)
public @interface ValidRefund {
    String message() default "refund amount must not exceed captured amount";
    Class<?>[] groups() default {};
    Class<? extends Payload>[] payload() default {};
}

public class RefundAmountValidator implements ConstraintValidator<ValidRefund, RefundRequest> {
    @Override
    public boolean isValid(RefundRequest r, ConstraintValidatorContext ctx) {
        if (r == null || r.amount() == null || r.capturedAmount() == null) return true;  // leave nulls to @NotNull
        return r.amount().compareTo(r.capturedAmount()) <= 0;
    }
}
```

- **Validation groups** (`@Validated(OnCreate.class)`) let one DTO have different rules for create and update. Separate DTOs per operation are often clearer.
- Custom `ConstraintValidator`s can be Spring beans with injected dependencies, but avoid database lookups in validators on hot paths: that's business validation, which belongs in the service.

### What belongs where

| Kind of check | Where | Example |
|---|---|---|
| Syntax and format | DTO constraints | Required fields, lengths, patterns, positive amounts |
| Cross-field consistency within a request | Class-level constraint | `from < to`, refund ≤ captured (if both in request) |
| Business rules needing state | Service layer, transactional | Sufficient balance, merchant active, state transition allowed |
| Invariants that must hold under concurrency | **Database constraints** | Unique idempotency key, foreign keys, check constraints |

Validation at the API layer is not a security boundary for business invariants: concurrent requests can pass checks simultaneously. See [ACID and Isolation](../04-databases/acid-isolation.md).

## Jackson and binding edge cases

| Case | Default behaviour in Boot | Consider |
|---|---|---|
| Unknown JSON properties | Ignored (`FAIL_ON_UNKNOWN_PROPERTIES` disabled by Boot) | Enable for strict partner APIs, or keep lenient for forward compatibility |
| Missing primitive fields | Defaulted to `0`/`false` silently | Use wrapper types plus `@NotNull` |
| Coercion of `"123"` into a number | Allowed by default | Disable scalar coercion for strict APIs (`MapperFeature.ALLOW_COERCION_OF_SCALARS`) |
| Malformed JSON | `HttpMessageNotReadableException` → 400 | Return a generic message, don't echo parser internals |
| Big numbers | `BigDecimal` binds precisely. `double` loses precision | `BigDecimal` or `long` minor units for money |
| Enum value unknown | Exception → 400 | `READ_UNKNOWN_ENUM_VALUES_AS_DEFAULT_VALUE` for tolerant clients |

## Real-world backend examples

- **Payment API error contract:** `INSUFFICIENT_FUNDS` (422), `CARD_DECLINED` (402 or 422 with decline code), `DUPLICATE_REQUEST_IN_PROGRESS` (409), `IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY` (422), `PSP_UNAVAILABLE` (503 with `Retry-After`), `VALIDATION_FAILED` (400). Clients branch on `code`.
- **Masking:** validation errors for `cardNumber` never include the rejected value.
- **Partner API vs internal API:** two advices scoped by package, the partner one using a stricter contract.
- **Kafka listener errors** are not HTTP: they go through the listener error handler and DLT (see [Spring Data MongoDB and Spring Kafka](spring-mongo-kafka.md)).

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| `@RequestParam` constraint violations return 500 | Pre-6.1 `ConstraintViolationException` not mapped | Upgrade to 6.1+ behaviour, or map `ConstraintViolationException` to 400 |
| Nested object not validated | Missing `@Valid` on the nested field | Add `@Valid` for cascading |
| Validation ignored in a service | Self-invocation, or class not `@Validated` | Call through the proxy |
| Duplicate error logs | Logging in each layer and in the advice | Log once in the advice (5xx) |
| Error body exposes SQL | Catch-all returns `ex.getMessage()` | Generic message, details in logs |
| Security errors in a different format | Thrown in filters, handled by entry point/handler | Customise them to write problem details |
| 200 with error body | Controller catching exceptions and returning DTOs | Let exceptions propagate to the advice |

## Common mistakes and misconceptions

- **Returning `ex.getMessage()` to clients.**
- **One generic 500 for every failure,** including validation and not-found.
- **Relying on DTO validation for concurrency-sensitive invariants.**
- **Branching on error message strings** instead of codes.
- **Using primitive types in request DTOs** and missing absent fields.
- **Assuming `@ControllerAdvice` covers filters.**

## Interview questions

<details>
<summary>1. How do you implement global exception handling in Spring Boot?</summary>

With a `@RestControllerAdvice` class (often extending `ResponseEntityExceptionHandler` to cover framework exceptions) containing `@ExceptionHandler` methods that map exception types to status codes and a consistent body, ideally RFC 9457 `ProblemDetail` with a stable error code and a trace id. A catch-all handler returns a generic 500 and logs the full exception once. Security and filter exceptions are handled separately via the entry point, access-denied handler, or delegation to the `HandlerExceptionResolver`.
</details>

<details>
<summary>2. What is ProblemDetail?</summary>

Spring 6's representation of RFC 9457 Problem Details: a standard JSON error format with `type`, `title`, `status`, `detail`, `instance` and extension properties, served as `application/problem+json`. Spring's `ErrorResponse` exceptions and `ResponseEntityExceptionHandler` produce it natively.
</details>

<details>
<summary>3. Which exceptions do validation failures produce?</summary>

For `@Valid @RequestBody`, `MethodArgumentNotValidException`. For constraint annotations on controller method parameters in Spring 6.1+, `HandlerMethodValidationException` (both map to 400 via `ResponseEntityExceptionHandler`). For AOP method validation on `@Validated` beans (and controllers before 6.1), `ConstraintViolationException`, which you must map yourself.
</details>

<details>
<summary>4. Where should validation live?</summary>

Format and syntax constraints on request DTOs at the API boundary. Cross-field checks as class-level constraints. Business rules that depend on state in the service layer inside the transaction. Invariants that must hold under concurrency as database constraints. Each layer catches what it can reliably check.
</details>

<details>
<summary>5. How do you handle exceptions thrown in a servlet filter?</summary>

They don't reach `@ControllerAdvice`. Either write the error response directly in the filter, delegate to the `HandlerExceptionResolver` bean so the advice formats it, or for Spring Security, customise `AuthenticationEntryPoint` and `AccessDeniedHandler`. Uncaught filter exceptions end up at Boot's `/error`.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Mobile clients show "Something went wrong" for every error, even validation errors, because the backend returns 500 for all exceptions.</summary>

Introduce a global advice with a mapped hierarchy: validation errors → 400 with field details, not found → 404, state conflicts → 409, business rule failures → 422 with codes, dependency outages → 503 with `Retry-After`, unknown → 500. Document the error codes so the app can show specific messages and retry only where meaningful, and add contract tests for the error responses.
</details>

<details>
<summary>Scenario B: A security review finds SQL fragments and internal hostnames in API error responses.</summary>

A handler (or default error settings) returns exception messages. Replace with generic `detail` messages, ensure `server.error.include-message=never` and `include-stacktrace=never`, log full details server-side with the trace id, and add tests asserting that 500 responses contain no exception text.
</details>

## What an SDE-2 should know

- `@RestControllerAdvice`, handler resolution order, `ResponseEntityExceptionHandler`.
- `ProblemDetail`/`ErrorResponse` and a stable code-based error contract.
- What not to leak and where filter and security errors go.
- Bean Validation for bodies, parameters (Spring 6.1 change) and services, plus nested, group, cross-field and custom constraints.
- The layering of validation down to database constraints.

## Quick revision summary

- One global advice. Map types to status + stable `code`. Catch-all 500 without internals, logged once.
- Spring 6: `ProblemDetail`, `ErrorResponseException`, extend `ResponseEntityExceptionHandler`.
- `@Valid @RequestBody` → `MethodArgumentNotValidException`. Params in 6.1+ → `HandlerMethodValidationException`. `@Validated` beans → `ConstraintViolationException`.
- `@Valid` cascades into nested objects. Service validation is proxy-based.
- Filter and security errors bypass advice.
- Concurrency invariants belong in database constraints.

## Sources

- Spring Framework reference, Error responses (ProblemDetail, ErrorResponse): https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-ann-rest-exceptions.html
- Spring Framework reference, `@ExceptionHandler`: https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-exceptionhandler.html
- Spring Framework reference, Controller advice: https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-advice.html
- Spring Framework reference, Validation (method validation in 6.1): https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-validation.html
- Spring Framework reference, Java Bean Validation: https://docs.spring.io/spring-framework/reference/core/validation/beanvalidation.html
- Spring Boot reference, Error handling and properties: https://docs.spring.io/spring-boot/reference/web/servlet.html#web.servlet.spring-mvc.error-handling
- RFC 9457, Problem Details for HTTP APIs: https://www.rfc-editor.org/rfc/rfc9457
- Hibernate Validator reference: https://docs.jboss.org/hibernate/validator/8.0/reference/en-US/html_single/
- Jakarta Validation specification: https://jakarta.ee/specifications/bean-validation/
