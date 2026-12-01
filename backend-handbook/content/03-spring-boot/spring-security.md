# Spring Security

**Priority: Must know.** Expect questions on the filter chain architecture, how authentication flows through `AuthenticationManager` and providers, how a stateless JWT resource server works, method security, 401 vs 403 handling, CSRF for APIs, and the Spring Security 6 configuration style. Protocol concepts (OAuth2 flows, JWT structure and pitfalls) are in [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md) and [Authentication and Authorization](../08-api-security/authn-authz.md). This chapter is the Spring implementation.

Versions: Spring Boot 3.x uses **Spring Security 6.x**.

## Architecture: filters all the way down

Spring Security is a chain of servlet filters that runs **before** the `DispatcherServlet` (see [MVC Request Lifecycle](mvc-lifecycle.md)).

```mermaid
flowchart LR
    R[Request] --> DFP[DelegatingFilterProxy<br/>servlet filter registered with Tomcat]
    DFP --> FCP[FilterChainProxy<br/>bean: springSecurityFilterChain]
    FCP --> M{Which SecurityFilterChain<br/>matches the request?}
    M -->|/api/**| C1[Chain 1: JWT resource server]
    M -->|/actuator/**| C2[Chain 2: actuator rules]
    C1 --> F1[SecurityContextHolderFilter] --> F2[CorsFilter] --> F3[CsrfFilter] --> F4[BearerTokenAuthenticationFilter] --> F5[ExceptionTranslationFilter] --> F6[AuthorizationFilter]
    F6 --> DS[DispatcherServlet]
```

| Component | Role |
|---|---|
| `DelegatingFilterProxy` | A plain servlet filter that delegates to a Spring bean, bridging the servlet container and the Spring context |
| `FilterChainProxy` | The entry point. Picks the **first** `SecurityFilterChain` whose matcher matches the request, runs its filters, and clears the `SecurityContext` afterwards |
| `SecurityFilterChain` | An ordered list of security filters plus a request matcher. You can have several (APIs, actuator, admin UI) |
| `SecurityContextHolder` | Holds the `SecurityContext` (and its `Authentication`) for the current thread, using a **ThreadLocal** by default |

Important filters in a typical API chain, in order:

| Filter | Responsibility |
|---|---|
| `SecurityContextHolderFilter` | Loads the `SecurityContext` from the `SecurityContextRepository` (session or none) and clears it after the request |
| `CorsFilter` | Handles CORS preflight and headers |
| `CsrfFilter` | Validates CSRF tokens for state-changing requests |
| `LogoutFilter` | Logout handling |
| `UsernamePasswordAuthenticationFilter` / `BasicAuthenticationFilter` / **`BearerTokenAuthenticationFilter`** | Extract credentials and authenticate |
| `RequestCacheAwareFilter`, `SecurityContextHolderAwareRequestFilter`, `AnonymousAuthenticationFilter` | Misc. Anonymous sets an anonymous `Authentication` if none |
| `SessionManagementFilter` | Session fixation protection and concurrency (when sessions are used) |
| **`ExceptionTranslationFilter`** | Catches `AuthenticationException` → `AuthenticationEntryPoint` (**401**), and `AccessDeniedException` → `AccessDeniedHandler` (**403**, or 401 if the user is anonymous) |
| **`AuthorizationFilter`** | Applies the `authorizeHttpRequests` rules via an `AuthorizationManager` |

Enable `logging.level.org.springframework.security=TRACE` in development to see exactly which filters run and why requests are rejected.

## Authentication

```mermaid
sequenceDiagram
    participant F as Authentication filter
    participant AM as AuthenticationManager (ProviderManager)
    participant P as AuthenticationProvider<br/>(e.g. DaoAuthenticationProvider, JwtAuthenticationProvider)
    participant S as SecurityContextHolder
    F->>F: Extract credentials → unauthenticated Authentication token
    F->>AM: authenticate(token)
    AM->>P: supports(token)? authenticate(token)
    P-->>AM: authenticated Authentication (principal + authorities)<br/>or AuthenticationException
    AM-->>F: result
    F->>S: setContext(context with Authentication)
    F->>F: continue chain
```

| Type | Role |
|---|---|
| `Authentication` | Credentials before authentication. Principal + authorities after |
| `AuthenticationManager` | Authenticates a token. Usually `ProviderManager`, which iterates `AuthenticationProvider`s |
| `AuthenticationProvider` | One mechanism: `DaoAuthenticationProvider` (username/password via `UserDetailsService` + `PasswordEncoder`), `JwtAuthenticationProvider`, LDAP, custom |
| `UserDetailsService` | Loads a user by username |
| `PasswordEncoder` | Hashes and verifies passwords. Use `PasswordEncoderFactories.createDelegatingPasswordEncoder()`, which stores `{bcrypt}...` with an id prefix so the algorithm can be upgraded later. BCrypt, scrypt, Argon2 or PBKDF2, never plain hashes |
| `GrantedAuthority` | A permission string. Roles are authorities prefixed `ROLE_` |

## Spring Security 6 configuration style

`WebSecurityConfigurerAdapter` was deprecated in 5.7 and **removed in 6.0**. You declare `SecurityFilterChain` beans with the lambda DSL, and `authorizeRequests` was replaced by **`authorizeHttpRequests`** (with `requestMatchers`, replacing `antMatchers`/`mvcMatchers`).

### A stateless JWT resource server for a payments API

```java
@Configuration
@EnableMethodSecurity                                   // enables @PreAuthorize etc. (replaces @EnableGlobalMethodSecurity)
class SecurityConfig {

    @Bean
    @Order(1)
    SecurityFilterChain api(HttpSecurity http) throws Exception {
        return http
            .securityMatcher("/v1/**")
            .csrf(csrf -> csrf.disable())                 // stateless bearer-token API, no cookies: CSRF not applicable
            .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .authorizeHttpRequests(auth -> auth
                .requestMatchers(HttpMethod.GET, "/v1/payments/**").hasAuthority("SCOPE_payments:read")
                .requestMatchers(HttpMethod.POST, "/v1/payments/**").hasAuthority("SCOPE_payments:write")
                .requestMatchers("/v1/admin/**").hasRole("ADMIN")
                .anyRequest().authenticated())             // deny by default for anything else
            .oauth2ResourceServer(rs -> rs.jwt(jwt -> jwt.jwtAuthenticationConverter(jwtAuthConverter())))
            .exceptionHandling(e -> e
                .authenticationEntryPoint(problemDetailsEntryPoint())     // 401 as problem+json
                .accessDeniedHandler(problemDetailsAccessDeniedHandler())) // 403 as problem+json
            .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain actuator(HttpSecurity http) throws Exception {
        return http
            .securityMatcher(EndpointRequest.toAnyEndpoint())
            .authorizeHttpRequests(a -> a
                .requestMatchers(EndpointRequest.to(HealthEndpoint.class)).permitAll()
                .anyRequest().hasRole("OPS"))
            .httpBasic(Customizer.withDefaults())
            .build();
    }

    private JwtAuthenticationConverter jwtAuthConverter() {
        var scopes = new JwtGrantedAuthoritiesConverter();            // "scope"/"scp" claim -> SCOPE_xxx
        var converter = new JwtAuthenticationConverter();
        converter.setJwtGrantedAuthoritiesConverter(jwt -> {
            Collection<GrantedAuthority> authorities = new ArrayList<>(scopes.convert(jwt));
            List<String> roles = jwt.getClaimAsStringList("roles");   // custom claim from your IdP
            if (roles != null) roles.forEach(r -> authorities.add(new SimpleGrantedAuthority("ROLE_" + r)));
            return authorities;
        });
        return converter;
    }
    // problemDetailsEntryPoint() / problemDetailsAccessDeniedHandler() write application/problem+json
}
```

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://auth.example.com/realms/payments   # discovers jwks_uri, validates iss
          audiences: payments-api                                 # Boot 3.x: validates the aud claim
```

How JWT validation works in the resource server:

1. `BearerTokenAuthenticationFilter` extracts the token from `Authorization: Bearer ...`.
2. `JwtAuthenticationProvider` uses a `JwtDecoder` (`NimbusJwtDecoder`) that fetches and **caches the issuer's JWK set** (public keys), verifies the **signature**, and validates `exp`/`nbf` (with a small clock-skew allowance, 60 seconds by default), `iss` and, if configured, `aud`.
3. The `JwtAuthenticationConverter` maps claims to authorities. By default, `scope`/`scp` values become `SCOPE_` authorities.
4. The resulting `JwtAuthenticationToken` is set in the `SecurityContext`. Controllers can use `@AuthenticationPrincipal Jwt jwt`.

No session, no database call per request: validation is local and stateless. Revocation is the trade-off (see [OAuth2, OIDC and JWT](../08-api-security/oauth2-jwt.md)).

## Authorization

### Request-level

`authorizeHttpRequests` rules are evaluated **in order, first match wins**. Put specific rules before general ones and end with `anyRequest().authenticated()` (or `denyAll()`) so new endpoints are protected by default.

- `hasRole("ADMIN")` checks for the authority `ROLE_ADMIN`. `hasAuthority("ROLE_ADMIN")` is the explicit form. Mixing these up is a classic bug.
- `permitAll()` still runs the filter chain (authentication is attempted). `web.ignoring()` bypasses security entirely, which is discouraged except for static resources.

### Method-level

```java
@Service
class PaymentQueryService {

    @PreAuthorize("hasAuthority('SCOPE_payments:read') and @merchantAccess.canRead(authentication, #merchantId)")
    public Page<PaymentDto> list(String merchantId, Pageable page) { ... }

    @PostAuthorize("returnObject.merchantId() == authentication.token.claims['merchant_id']")
    public PaymentDto get(String paymentId) { ... }
}
```

- `@EnableMethodSecurity` (Spring Security 6) enables `@PreAuthorize`, `@PostAuthorize`, `@PreFilter`, `@PostFilter` by default, using `AuthorizationManager`-based interceptors. `@Secured` and JSR-250 annotations are opt-in.
- It's **proxy-based**: self-invocation bypasses it, and only Spring beans are protected (see [AOP and Proxies](aop-proxies.md)).
- **Object-level authorization** (can this merchant see this payment?) is the most common real-world gap, called BOLA (API1) in the [OWASP API Top 10](../08-api-security/owasp-api-top10.md). Role checks alone don't prevent it. Enforce ownership in the query (`where merchant_id = :currentMerchant`) or in a policy bean.

## CSRF, CORS and sessions for APIs

- **CSRF** attacks rely on the browser automatically attaching credentials (cookies) to cross-site requests. If your API authenticates with **bearer tokens in the `Authorization` header** and uses no cookies, CSRF protection can be disabled for it. If you use **cookie-based sessions** (a browser app hitting your API with session cookies), keep CSRF enabled (for SPAs, `CookieCsrfTokenRepository` plus a header).
- **CORS:** configure via `http.cors(...)` with a `CorsConfigurationSource`, listing explicit allowed origins. Never combine `allowedOrigins("*")` with credentials.
- **Sessions:** `STATELESS` for token APIs (no `HttpSession` creation). For browser login flows, keep sessions with secure, `HttpOnly`, `SameSite` cookies.

## SecurityContext propagation

- `SecurityContextHolder` uses a ThreadLocal, so `@Async` methods, executors and `CompletableFuture` stages **don't see** the authentication by default. Use `DelegatingSecurityContextExecutor`/`DelegatingSecurityContextAsyncTaskExecutor` or Micrometer context propagation.
- In tests and batch jobs, there is no request, so set up a context explicitly when calling secured services.

## Service-to-service security

- **Client credentials flow:** a service obtains a token from the authorization server and calls downstream APIs with it. Spring Security's OAuth2 client (`OAuth2AuthorizedClientManager`) caches and refreshes tokens, and integrates with `RestClient` (Spring Security 6.4+ provides an interceptor) and `WebClient`. **Verify** the API for your version.
- **mTLS** at the mesh or gateway for workload identity (see [DNS and TLS](../01-fundamentals/dns-tls.md)).
- Don't forward end-user tokens blindly to every downstream service. Use token exchange or scoped service tokens.

## Testing security

```java
@WebMvcTest(PaymentController.class)
@Import(SecurityConfig.class)
class PaymentControllerSecurityTest {
    @Autowired MockMvc mvc;
    @MockitoBean PaymentService service;               // Spring Framework 6.2+ (replaces @MockBean)

    @Test
    void rejectsWithoutToken() throws Exception {
        mvc.perform(get("/v1/payments/p1")).andExpect(status().isUnauthorized());
    }

    @Test
    void rejectsWrongScope() throws Exception {
        mvc.perform(post("/v1/payments").with(jwt().authorities(new SimpleGrantedAuthority("SCOPE_payments:read")))
                .contentType(APPLICATION_JSON).content("{}"))
           .andExpect(status().isForbidden());
    }

    @Test
    void allowsReadScope() throws Exception {
        mvc.perform(get("/v1/payments/p1").with(jwt().authorities(new SimpleGrantedAuthority("SCOPE_payments:read"))))
           .andExpect(status().isOk());
    }
}
```

`spring-security-test` provides `jwt()`, `user()`, `csrf()` request post-processors and `@WithMockUser`. Write explicit negative tests for every protected endpoint (no token, wrong scope, other merchant's resource).

## Real-world backend examples

- **Merchant API:** JWT resource server, scopes for read and write, a `merchant_id` claim used in every repository query, method security for admin operations.
- **Webhook endpoint from a PSP:** a separate `SecurityFilterChain` that permits the path but verifies an HMAC signature in a custom filter, with no bearer token involved.
- **Internal admin UI:** separate chain with OIDC login (`oauth2Login`), sessions, CSRF enabled, MFA at the IdP.
- **Actuator:** health public, everything else restricted to an ops role or a separate management port not exposed publicly.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| Every request 401 after upgrade to Spring Security 6 | Rules migrated incorrectly, `authorizeHttpRequests` defaults | TRACE logging, explicit rules |
| 403 instead of 401 for missing token | Request reached authorization as anonymous with a custom handler, or CSRF rejection on POST | Check the CSRF configuration, entry point |
| `hasRole('ADMIN')` never matches | Authority is `ADMIN`, not `ROLE_ADMIN` | Map claims with the `ROLE_` prefix, or use `hasAuthority` |
| Valid tokens rejected intermittently | Clock skew, JWK rotation with stale cache, wrong issuer URL | NTP, JWK cache refresh on unknown `kid` (Nimbus does this), exact issuer |
| `@PreAuthorize` ignored | Missing `@EnableMethodSecurity`, self-invocation, private methods | Enable, call through proxy |
| Authentication missing in async tasks | ThreadLocal context | Delegating executors |
| Users can read other merchants' data | Only role checks, no object-level checks | Ownership filters in queries |
| CORS preflight fails | CORS not configured in Security (handled before MVC) | `http.cors(...)` with a configuration source |

## Common mistakes and misconceptions

- **"Disabling CSRF is always fine for APIs."** Only when no cookies or browser-sent ambient credentials authenticate the requests.
- **Using `permitAll()` thinking security filters are skipped.**
- **Rules in the wrong order** (`anyRequest()` before specific matchers).
- **Trusting JWT claims without validating `aud` and `iss`.**
- **Storing passwords with SHA-256 or MD5.**
- **Treating roles as sufficient authorization** (BOLA).
- **Configuring `WebSecurityConfigurerAdapter`** in Spring Security 6 (removed).

## Interview questions

<details>
<summary>1. Explain the Spring Security filter chain.</summary>

The servlet container calls `DelegatingFilterProxy`, which delegates to the `FilterChainProxy` bean. It selects the first `SecurityFilterChain` whose matcher matches the request and runs its ordered filters: loading the security context, CORS, CSRF, an authentication filter (bearer token, basic, form) that authenticates and stores the result in `SecurityContextHolder`, `ExceptionTranslationFilter` that turns authentication and access exceptions into 401 and 403 responses, and `AuthorizationFilter` that applies the request rules. Then the request continues to the `DispatcherServlet`, and the context is cleared at the end.
</details>

<details>
<summary>2. How does authentication work internally?</summary>

An authentication filter builds an unauthenticated `Authentication` from the request and passes it to the `AuthenticationManager`, usually a `ProviderManager` that delegates to the `AuthenticationProvider` supporting that token type. The provider verifies it (password check via `UserDetailsService` and `PasswordEncoder`, or JWT signature and claims via a `JwtDecoder`) and returns an authenticated `Authentication` with authorities, or throws `AuthenticationException`. The filter stores it in the `SecurityContextHolder`.
</details>

<details>
<summary>3. How do you secure a REST API with JWT in Spring Boot 3?</summary>

Add the OAuth2 resource server starter, configure `issuer-uri` (and audience), and define a `SecurityFilterChain` with `oauth2ResourceServer(jwt())`, stateless sessions, CSRF disabled (bearer tokens, no cookies), and `authorizeHttpRequests` rules based on scopes or roles, ending with `anyRequest().authenticated()`. Map custom claims to authorities with a `JwtAuthenticationConverter`, add method security for fine-grained checks, enforce object ownership in queries, and return problem-details 401/403 via a custom entry point and access-denied handler.
</details>

<details>
<summary>4. How do 401 and 403 get produced?</summary>

`ExceptionTranslationFilter` catches security exceptions thrown later in the chain. An `AuthenticationException`, or an `AccessDeniedException` for an anonymous user, triggers the `AuthenticationEntryPoint`, which typically returns 401 with `WWW-Authenticate`. An `AccessDeniedException` for an authenticated user triggers the `AccessDeniedHandler`, which returns 403.
</details>

<details>
<summary>5. When can CSRF protection be disabled?</summary>

When requests are authenticated only by credentials that browsers don't attach automatically, such as bearer tokens in the `Authorization` header, and no cookie-based session or cookie authentication is used. If browsers authenticate with cookies, CSRF protection must stay on.
</details>

<details>
<summary>6. hasRole vs hasAuthority?</summary>

`hasRole("X")` checks for the authority `ROLE_X`. `hasAuthority("X")` checks the exact string. Scopes from JWTs become `SCOPE_x` authorities by default, so they're checked with `hasAuthority("SCOPE_x")`.
</details>

<details>
<summary>7. How does method security work, and what are its limitations?</summary>

`@EnableMethodSecurity` registers AOP interceptors that evaluate `@PreAuthorize`/`@PostAuthorize` expressions (SpEL with access to `authentication`, method arguments and return values) around bean methods via proxies. Limitations: self-invocation and non-proxied methods bypass it, it only protects Spring beans, and `@PostAuthorize` runs after the method executed, so it's unsuitable for methods with side effects.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A penetration test shows a merchant can fetch another merchant's payment by changing the id in the URL.</summary>

A broken object-level authorization (BOLA) issue: the endpoint checks only that the caller has the read scope. Enforce ownership on every access path: query by `(merchant_id, payment_id)` using the merchant id from the token, return 404 for resources not owned (to avoid confirming their existence), add a policy check in method security for complex cases, and add negative tests for cross-tenant access across all endpoints.
</details>

<details>
<summary>Scenario B: After the identity provider rotated its signing keys, some pods reject all tokens for several minutes.</summary>

Those pods cached the old JWK set and didn't refresh when tokens with a new `kid` arrived, or the IdP published the new key only at the moment of rotation. Ensure the decoder refreshes the JWK set on unknown `kid` (Nimbus does by default, with rate limits), ask the IdP to publish new keys before using them (overlap period), and alert on signature validation failures.
</details>

## What an SDE-2 should know

- `DelegatingFilterProxy` → `FilterChainProxy` → `SecurityFilterChain`, and the key filters' order and roles.
- Authentication flow and its components, and password encoding.
- Spring Security 6 configuration (`SecurityFilterChain` beans, `authorizeHttpRequests`, `@EnableMethodSecurity`).
- JWT resource server validation, claim-to-authority mapping, and stateless sessions.
- 401 vs 403 generation, CSRF and CORS decisions, context propagation.
- Object-level authorization, and testing security with `spring-security-test`.

## Quick revision summary

- Security = filters before `DispatcherServlet`. `FilterChainProxy` picks the first matching chain.
- Auth: filter → `AuthenticationManager` → provider → `SecurityContextHolder` (ThreadLocal).
- `ExceptionTranslationFilter`: AuthenticationException → 401 (entry point), AccessDenied → 403.
- Spring Security 6: `SecurityFilterChain` beans, `authorizeHttpRequests`, `@EnableMethodSecurity`, no `WebSecurityConfigurerAdapter`.
- JWT resource server: JWKs from issuer, verify signature, exp, iss, aud. Scopes → `SCOPE_`.
- CSRF off only for cookie-less bearer APIs. Ownership checks for every object.

## Sources

- Spring Security reference, Servlet architecture: https://docs.spring.io/spring-security/reference/servlet/architecture.html
- Spring Security reference, Authentication architecture: https://docs.spring.io/spring-security/reference/servlet/authentication/architecture.html
- Spring Security reference, Authorize HTTP requests: https://docs.spring.io/spring-security/reference/servlet/authorization/authorize-http-requests.html
- Spring Security reference, Method security: https://docs.spring.io/spring-security/reference/servlet/authorization/method-security.html
- Spring Security reference, OAuth2 resource server JWT: https://docs.spring.io/spring-security/reference/servlet/oauth2/resource-server/jwt.html
- Spring Security reference, CSRF (when to use): https://docs.spring.io/spring-security/reference/features/exploits/csrf.html#csrf-when
- Spring Security reference, Password storage: https://docs.spring.io/spring-security/reference/features/authentication/password-storage.html
- Spring Security reference, Testing with MockMvc: https://docs.spring.io/spring-security/reference/servlet/test/mockmvc/index.html
- Spring Security 6.0 migration guide: https://docs.spring.io/spring-security/reference/migration/index.html
- Spring Boot reference, OAuth2 resource server properties: https://docs.spring.io/spring-boot/reference/web/spring-security.html#web.security.oauth2.server
