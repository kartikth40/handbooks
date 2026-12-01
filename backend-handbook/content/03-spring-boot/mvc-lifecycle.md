# Spring MVC Request Lifecycle

**Priority: Must know.** "What happens between an HTTP request hitting Tomcat and your controller method running?" tests whether you know where filters, interceptors, argument resolvers, message converters and exception resolvers sit, which in turn decides where to put authentication, logging, validation and error handling. The network path before Tomcat is in [Client-Server and the Request Path](../01-fundamentals/request-path.md).

## The big picture

```mermaid
sequenceDiagram
    participant C as Client
    participant T as Tomcat connector + worker thread
    participant F as Servlet filter chain<br/>(incl. Spring Security FilterChainProxy)
    participant D as DispatcherServlet
    participant HM as HandlerMapping
    participant HI as HandlerInterceptors
    participant HA as HandlerAdapter
    participant AR as Argument resolvers +<br/>HttpMessageConverters
    participant CT as @RestController
    participant ER as HandlerExceptionResolvers
    C->>T: HTTP request
    T->>F: doFilter (request thread from pool)
    F->>D: service() → doDispatch()
    D->>HM: getHandler(request)
    HM-->>D: HandlerExecutionChain (handler method + interceptors)
    D->>HI: preHandle()
    D->>HA: handle()
    HA->>AR: resolve @PathVariable, @RequestBody (JSON → DTO), @Valid
    AR->>CT: invoke method(args)
    CT-->>HA: return value
    HA->>AR: return value handler: object → JSON via converter
    D->>HI: postHandle()
    D->>HI: afterCompletion()
    Note over D,ER: On exception: HandlerExceptionResolvers<br/>(@ExceptionHandler, @ResponseStatus, defaults)
    D-->>F: response written
    F-->>T: return through filters
    T-->>C: HTTP response
```

## Step by step

### 1. Tomcat receives the request

The connector accepts the connection, parses HTTP, and assigns the request to a **worker thread** from its pool (`server.tomcat.threads.max`, default 200, or a virtual thread if enabled). **That thread processes the whole request** in Spring MVC's blocking model, which is why ThreadLocal-based context (security context, transaction resources, MDC, `RequestContextHolder`) works.

### 2. Servlet filters

Filters wrap the entire servlet processing (`jakarta.servlet.Filter`). They run **before the `DispatcherServlet`** and know nothing about Spring MVC handlers. Typical filters in a Boot app:

| Filter | Purpose |
|---|---|
| `CharacterEncodingFilter` | Request and response encoding |
| `FormContentFilter` | Parses form bodies for PUT/PATCH/DELETE |
| `RequestContextFilter` | Exposes request to `RequestContextHolder` |
| **Spring Security's `DelegatingFilterProxy` → `FilterChainProxy`** | Authentication, authorization, CSRF, CORS. See [Spring Security](spring-security.md) |
| `ServerHttpObservationFilter` | Micrometer observations (metrics, tracing) for each request |
| Your filters | Correlation ids, request logging, rate limiting |

Filters are ordered (`@Order`, `FilterRegistrationBean.setOrder`). A filter can short-circuit (return 401 or 429 without calling `chain.doFilter`), wrap the request or response (for example to cache the body), and see exceptions that escape the servlet.

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class CorrelationIdFilter extends OncePerRequestFilter {
    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        String id = Optional.ofNullable(req.getHeader("X-Request-Id")).orElse(UUID.randomUUID().toString());
        MDC.put("requestId", id);
        res.setHeader("X-Request-Id", id);
        try {
            chain.doFilter(req, res);
        } finally {
            MDC.remove("requestId");          // pooled thread: always clean up
        }
    }
}
```

`OncePerRequestFilter` guarantees a single execution per request, even with internal forwards or error dispatches.

### 3. DispatcherServlet

The **front controller** of Spring MVC. `doDispatch()` orchestrates everything that follows. It is registered by Boot's auto-configuration at `/`.

### 4. HandlerMapping

Finds the handler for the request. `RequestMappingHandlerMapping` holds a registry built at startup from every `@RequestMapping` (`@GetMapping`, ...), matching on path pattern, HTTP method, `consumes`/`produces`, headers and params. It returns a **`HandlerExecutionChain`**: the `HandlerMethod` plus applicable interceptors.

No match gives a 404 (`NoResourceFoundException` in Spring 6.1+ for unmatched static resource paths, or a `NoHandlerFoundException` configuration). A path match with the wrong method gives 405, and an unsupported content type gives 415.

Since Spring 6, path matching uses `PathPatternParser` by default and **trailing slash matching is disabled** (`/payments/` no longer matches `/payments`).

### 5. HandlerInterceptors: preHandle

Interceptors (`HandlerInterceptor`) run inside the `DispatcherServlet`, so they know the selected handler:

- `preHandle(request, response, handler)`: return `false` to stop processing (the interceptor must write the response).
- `postHandle(...)`: after the handler, before view rendering. For `@ResponseBody`/`ResponseEntity` methods, the **response is usually already written and committed** by then, so `postHandle` can't modify it. Use `ResponseBodyAdvice` instead.
- `afterCompletion(...)`: always runs (like `finally`), receives any exception. Good for cleanup and timing.

### 6. HandlerAdapter and argument resolution

`RequestMappingHandlerAdapter` invokes the controller method. First it resolves each parameter using a list of **`HandlerMethodArgumentResolver`s**:

| Parameter | Resolver behaviour |
|---|---|
| `@PathVariable`, `@RequestParam`, `@RequestHeader`, `@CookieValue` | Extract strings and convert types via the `ConversionService` (type mismatch → 400) |
| **`@RequestBody`** | Choose an **`HttpMessageConverter`** by `Content-Type` (Jackson's `MappingJackson2HttpMessageConverter` for JSON) and deserialize the body. Malformed JSON → `HttpMessageNotReadableException` → 400 |
| `@Valid` / `@Validated` on a parameter | Bean Validation after binding. Failures → `MethodArgumentNotValidException` (body) → 400 |
| `@ModelAttribute` | Bind query/form parameters to an object |
| `Principal`, `@AuthenticationPrincipal` | Current user from the security context |
| `Pageable`, `Sort` | Spring Data web support |
| `HttpServletRequest`, `HttpServletResponse` | Raw servlet objects |
| Custom | Implement `HandlerMethodArgumentResolver`, for example to inject a `MerchantContext` from a JWT claim |

`RequestBodyAdvice` can hook before and after body reading (decryption, signature verification of payloads).

### 7. Controller invocation

Your method runs, typically delegating to a service where the **transactional proxy** begins a transaction (see [Transactions](transactions.md)). Note that the transaction is normally scoped to the service call, not the whole request, unless Open Session in View keeps the persistence context open (see [Connection Pooling](../04-databases/connection-pooling.md)).

### 8. Return value handling

`HandlerMethodReturnValueHandler`s process the result:

- `@ResponseBody` (implied by `@RestController`) or `ResponseEntity<T>`: **content negotiation** picks a media type from the `Accept` header and `produces`, then an `HttpMessageConverter` serializes the object (Jackson to JSON) and writes it to the response. `ResponseEntity` also sets status and headers.
- `ResponseBodyAdvice` can modify the body before writing (wrapping envelopes, masking fields).
- View names (`String`, `ModelAndView`) go through a `ViewResolver` (Thymeleaf etc.), which is irrelevant for REST APIs.
- Async return types (`CompletableFuture`, `DeferredResult`, `Callable`, `ResponseBodyEmitter`, `SseEmitter`) start **asynchronous request processing**: the Tomcat thread is released and the response is completed later from another thread.

### 9. Exception handling

If anything in the handler (or argument resolution) throws, `DispatcherServlet` asks its **`HandlerExceptionResolver`s** in order:

1. **`ExceptionHandlerExceptionResolver`**: `@ExceptionHandler` methods in the controller, then in `@ControllerAdvice`/`@RestControllerAdvice` classes.
2. **`ResponseStatusExceptionResolver`**: exceptions annotated with `@ResponseStatus` or `ResponseStatusException`/`ErrorResponseException`.
3. **`DefaultHandlerExceptionResolver`**: maps standard Spring exceptions (`HttpRequestMethodNotSupportedException` → 405, `HttpMediaTypeNotSupportedException` → 415, `MissingServletRequestParameterException` → 400, ...).

If none handles it, the exception propagates to the servlet container, which forwards to the **error page**, Boot's `/error` handled by `BasicErrorController`, producing the default JSON error body (`timestamp`, `status`, `error`, `path`). Exceptions thrown in **filters** (outside the `DispatcherServlet`) are not seen by `@ControllerAdvice`. Details in [Exception Handling and Validation](exceptions-validation.md).

### 10. Completion

Interceptors' `afterCompletion` run, the response returns through the filter chain (filters can still add headers if the response isn't committed), and the worker thread returns to the pool.

## Filter vs interceptor vs AOP vs advice

| Mechanism | Scope | Knows handler? | Typical use |
|---|---|---|---|
| Servlet `Filter` | Every request (including static resources, errors) | No | Security, correlation id, CORS, request/response logging, compression, rate limiting |
| `HandlerInterceptor` | Requests dispatched to MVC handlers | Yes (`HandlerMethod`, annotations) | Per-handler concerns: tenant resolution, feature flags per endpoint, timing per route |
| `@ControllerAdvice` (`@ExceptionHandler`, `@InitBinder`, `@ModelAttribute`) | Controllers | Yes | Global exception handling, binder config |
| `RequestBodyAdvice` / `ResponseBodyAdvice` | Body read and write | Yes | Decrypt, verify signatures, wrap or mask responses |
| AOP aspects | Any Spring bean method | N/A | Transactions, caching, metrics on services |

## Threads, context and asynchronous processing

- **Request-scoped data lives in ThreadLocals** bound to the worker thread: `RequestContextHolder`, `SecurityContextHolder`, `TransactionSynchronizationManager`, `LocaleContextHolder`, MDC. If you hand work to another thread (`@Async`, `CompletableFuture`), this context **does not follow** automatically (see [Executors and Thread Pools](../02-java-jvm/executors-thread-pools.md)).
- **Async request processing** (`DeferredResult`, `CompletableFuture`) frees Tomcat threads during long waits. Spring dispatches the request again when the result is ready, and filters must be async-aware.
- **Virtual threads** (`spring.threads.virtual.enabled=true`) keep the same programming model with a virtual thread per request (see [Virtual Threads](../02-java-jvm/virtual-threads.md)).

## Real-world backend examples

- **Merchant context resolver:** a `HandlerMethodArgumentResolver` that injects a `MerchantContext` (from authenticated JWT claims) into controller methods, keeping controllers free of security plumbing.
- **Idempotency handling:** a filter or interceptor checks the `Idempotency-Key` for POST endpoints annotated with `@Idempotent`. An interceptor is preferred because it can read the handler's annotation. See [Idempotency](../07-distributed-systems/idempotency.md).
- **Webhook signature verification** in a filter that caches the raw body (`ContentCachingRequestWrapper` caches only after the body is read, so signature checks usually read the raw body first into a custom wrapper) and verifies the HMAC before any parsing.
- **Request logging** with masked PANs and tokens in a filter.
- **Long-polling status endpoint** with `DeferredResult` so waiting clients don't hold Tomcat threads.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| 404 on a path that exists | Trailing slash (Spring 6), wrong context path, controller not scanned | Exact paths, check mappings (`/actuator/mappings`) |
| 415 Unsupported Media Type | Client didn't send `Content-Type: application/json` | Client fix, or `consumes` documentation |
| 406 Not Acceptable | `Accept` header can't be satisfied | Check `produces` and converters |
| 400 with no useful message | Deserialization failure or type mismatch | Global handler returning problem details with field info |
| Exception handler not applied | Exception thrown in a filter | Handle in the filter, or delegate to `HandlerExceptionResolver` from the filter |
| Header set in `postHandle` missing | Response already committed | `ResponseBodyAdvice`, or set it before writing |
| Request body empty in later filter | Input stream already consumed | Caching wrapper |
| Lost MDC or security context in async work | ThreadLocals not propagated | `TaskDecorator`, context propagation |
| All requests slow when one dependency is slow | Worker threads blocked (thread-per-request) | Timeouts, bulkheads (see [Request Path](../01-fundamentals/request-path.md)) |

## Performance considerations

- Jackson serialization of large payloads can dominate CPU. Use DTOs with only needed fields, and stream large exports.
- Filters run on every request. Keep them cheap and skip paths (actuator, static) where possible (`shouldNotFilter`).
- Avoid reading and caching full request bodies unless necessary (memory per request).
- Tune Tomcat thread and connection settings with your downstream limits in mind.

## Common mistakes and misconceptions

- **"Interceptors and filters are interchangeable."** Filters see everything, earlier. Interceptors see handlers.
- **"`@ControllerAdvice` catches all exceptions."** Not those thrown in filters or before dispatch.
- **"`postHandle` can change the JSON response."** Not after it's written.
- **Exposing entities directly from controllers**, causing lazy loading during serialization (see [JPA and Hibernate](jpa-hibernate.md)).
- **Doing business logic in controllers or filters** instead of services.
- **Forgetting to clear ThreadLocals in filters.**

## Interview questions

<details>
<summary>1. Explain the Spring MVC request lifecycle.</summary>

Tomcat assigns a worker thread and passes the request through the servlet filter chain, including Spring Security's `FilterChainProxy`. The `DispatcherServlet` asks `HandlerMapping` for the handler and interceptors, calls interceptors' `preHandle`, then the `HandlerAdapter` resolves method arguments (path variables, query params, `@RequestBody` via an `HttpMessageConverter`, validation) and invokes the controller. The return value is processed: for REST, content negotiation and a converter serialize it into the response. `postHandle` and `afterCompletion` run. If an exception occurs, `HandlerExceptionResolver`s map it via `@ExceptionHandler`, `@ResponseStatus` or defaults, falling back to Boot's `/error` endpoint.
</details>

<details>
<summary>2. Filter vs HandlerInterceptor?</summary>

Filters are servlet-level, wrap the whole servlet processing including non-MVC resources, run before the `DispatcherServlet`, and can wrap requests and responses. Interceptors are Spring MVC components that run around handler execution and have access to the selected `HandlerMethod` and its annotations. Use filters for cross-cutting HTTP concerns like security, CORS and correlation ids, and interceptors for logic tied to specific handlers.
</details>

<details>
<summary>3. How does @RequestBody become a Java object?</summary>

`RequestResponseBodyMethodProcessor` (the argument resolver for `@RequestBody`) picks an `HttpMessageConverter` that can read the request's `Content-Type` into the parameter type, typically Jackson for JSON, deserializes the body, then runs validation if the parameter is annotated with `@Valid`. Malformed input leads to `HttpMessageNotReadableException` (400), and validation failures to `MethodArgumentNotValidException` (400).
</details>

<details>
<summary>4. How does Spring decide which HttpMessageConverter writes the response?</summary>

Content negotiation: it combines the `Accept` header (and `produces` on the mapping) with the media types the available converters support for the return type, picks the most specific acceptable type, and uses the first converter that can write that type. For a typical REST controller this is Jackson producing `application/json`.
</details>

<details>
<summary>5. Why can't @ControllerAdvice handle exceptions thrown in a filter?</summary>

`@ControllerAdvice` exception handlers are invoked by `HandlerExceptionResolver`s inside the `DispatcherServlet`. Filters run outside of it, before and after dispatch, so their exceptions never reach those resolvers and go to the container's error handling (Boot's `/error`). Spring Security handles its own exceptions in `ExceptionTranslationFilter` with entry points and access-denied handlers.
</details>

<details>
<summary>6. What is asynchronous request processing in Spring MVC?</summary>

A controller returns `DeferredResult`, `Callable`, `CompletableFuture` or an emitter. Spring starts servlet async mode, releases the container thread, and when the result is ready (from another thread), dispatches back to the container to write the response. It frees threads during long waits, at the cost of more complex context propagation and timeout handling.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: You need to log request and response bodies for a partner API, masking card data, without affecting other endpoints.</summary>

Implement a `OncePerRequestFilter` restricted to the partner path (`shouldNotFilter`), wrap request and response in caching wrappers, log after `chain.doFilter` with masking of PAN-like patterns and sensitive fields, and copy the cached response body back to the real response (`copyBodyToResponse`). Limit logged size, and don't enable it for high-volume endpoints without sampling.
</details>

<details>
<summary>Scenario B: Clients get Boot's default error JSON with a stack trace message for some errors, but problem details for others.</summary>

Some exceptions aren't covered by your `@RestControllerAdvice` (thrown in filters, or types without handlers), so they fall through to `BasicErrorController`. Add a catch-all `@ExceptionHandler(Exception.class)`, enable `spring.mvc.problemdetails.enabled` or extend `ResponseEntityExceptionHandler` for framework exceptions, handle filter exceptions explicitly, and make sure `server.error.include-message`/`include-stacktrace` are not set to always in production.
</details>

## What an SDE-2 should know

- The full order: Tomcat thread, filters (Security), `DispatcherServlet`, mapping, interceptors, adapter, argument resolvers and converters, controller, return value handling, exception resolvers, `/error`.
- Where each concern belongs (filter, interceptor, advice, aspect).
- How JSON binding, validation and content negotiation work.
- ThreadLocal context per request and its limits.
- Async request processing basics.

## Quick revision summary

- Tomcat thread → filters (incl. Security) → `DispatcherServlet` → `HandlerMapping` → `preHandle` → adapter (argument resolvers, converters, `@Valid`) → controller → return handlers (converter writes JSON) → `postHandle` → `afterCompletion`.
- Exceptions: `@ExceptionHandler` → `@ResponseStatus` → defaults → `/error`. Filter exceptions bypass advice.
- Filters: HTTP-wide. Interceptors: handler-aware. `ResponseBodyAdvice` to modify bodies.
- Spring 6: no trailing-slash match. Request context is ThreadLocal.

## Sources

- Spring Framework reference, DispatcherServlet: https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-servlet.html
- Spring Framework reference, Processing (doDispatch sequence): https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-servlet/sequence.html
- Spring Framework reference, Interception: https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-servlet/handlermapping-interceptor.html
- Spring Framework reference, Exceptions (HandlerExceptionResolver): https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-servlet/exceptionhandlers.html
- Spring Framework reference, Message converters: https://docs.spring.io/spring-framework/reference/web/webmvc/message-converters.html
- Spring Framework reference, Asynchronous requests: https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-ann-async.html
- Spring Framework 6.0 upgrade notes (trailing slash, PathPatternParser): https://github.com/spring-projects/spring-framework/wiki/Upgrading-to-Spring-Framework-6.x
- Spring Boot reference, Servlet web applications (error handling, filters): https://docs.spring.io/spring-boot/reference/web/servlet.html
