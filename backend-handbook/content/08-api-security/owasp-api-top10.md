# OWASP API Security Top 10

**Priority: Must know.** The **OWASP API Security Top 10 (2023 edition)** is the standard vocabulary for API risks, and interviewers increasingly ask you to name a few and explain how you'd prevent them in a Spring Boot service. For each risk below: what it is, a payments example, and concrete defences. Authorization models are in [RBAC and ABAC](rbac-abac.md), rate limiting in [Rate Limiting](../01-fundamentals/rate-limiting.md).

## The list at a glance

| # | Risk | One-line summary |
|---|---|---|
| API1 | **Broken Object Level Authorization (BOLA)** | Accessing another user's object by changing an id |
| API2 | **Broken Authentication** | Weak or flawed authentication mechanisms |
| API3 | **Broken Object Property Level Authorization** | Reading or writing properties you shouldn't (excessive data exposure, mass assignment) |
| API4 | **Unrestricted Resource Consumption** | No limits on requests, payload sizes, or expensive operations |
| API5 | **Broken Function Level Authorization** | Calling admin or privileged functions as a regular user |
| API6 | **Unrestricted Access to Sensitive Business Flows** | Automated abuse of legitimate flows (card testing, scalping) |
| API7 | **Server Side Request Forgery (SSRF)** | Making the server fetch attacker-chosen URLs |
| API8 | **Security Misconfiguration** | Insecure defaults, verbose errors, missing hardening |
| API9 | **Improper Inventory Management** | Unknown, old or unprotected API versions and hosts |
| API10 | **Unsafe Consumption of APIs** | Trusting third-party API responses too much |

## API1: Broken Object Level Authorization (BOLA)

**What:** the API checks that the caller is authenticated (and maybe has the right role) but not that they may access **this specific object**. The most common and most damaging API flaw.

**Example:** `GET /v1/payments/pay_123` returns any payment to any authenticated merchant. An attacker iterates ids or harvests them from webhooks or logs.

**Defences:**

- Enforce ownership in **every** data access: `findByIdAndMerchantId(id, merchantFromToken)`. Never trust tenant or owner ids from paths, bodies or headers.
- Return **404** for objects the caller doesn't own (avoid confirming existence).
- Use unpredictable ids (UUIDs, prefixed random ids) as defence in depth, **not** as the control.
- Automated tests: for every endpoint, assert that merchant B can't read or modify merchant A's objects.
- Database backstops (row-level security) for tenant data.

## API2: Broken Authentication

**What:** flaws in authentication: credential stuffing allowed (no rate limits), weak password storage, tokens not validated properly (missing signature, `aud`, `exp` checks), long-lived tokens, API keys in URLs, no MFA for sensitive accounts.

**Defences:** standard protocols (OIDC, OAuth2) and libraries instead of custom crypto, strict token validation (see [OAuth2, OIDC and JWT](oauth2-jwt.md)), short token lifetimes, rate limiting and lockout on login and OTP endpoints, MFA, strong password hashing, generic error messages, credential rotation, and protection of password reset flows (single-use, short-lived tokens).

## API3: Broken Object Property Level Authorization

Combines two older categories:

**Excessive data exposure:** responses include fields the caller shouldn't see (internal risk scores, full card details, other customers' personal data), with the client expected to filter them.

**Mass assignment:** the API binds request bodies directly onto internal objects, letting clients set fields they shouldn't (`"status": "SETTLED"`, `"feeOverride": 0`, `"role": "ADMIN"`).

```java
// Vulnerable: binds the request directly to the entity
@PatchMapping("/v1/merchants/me")
Merchant update(@RequestBody Merchant body) { return merchants.save(body); }   // client can set kycStatus, fees...

// Safe: explicit DTO with only the allowed fields
public record UpdateMerchantProfile(@Size(max = 100) String displayName, @Email String supportEmail) {}

@PatchMapping("/v1/merchants/me")
MerchantDto update(@Valid @RequestBody UpdateMerchantProfile body, @AuthenticationPrincipal Jwt jwt) {
    return MerchantDto.from(merchantService.updateProfile(jwt.getClaimAsString("merchant_id"), body));
}
```

**Defences:** dedicated request and response DTOs (never expose or bind entities), allowlists of writable fields per role, field-level authorization for sensitive properties, response schemas validated in contract tests, and masking (PAN `411111******1111`).

## API4: Unrestricted Resource Consumption

**What:** no limits on request rate, payload size, page size, upload size, query complexity, or on calls that cost money (SMS, PSP fees, third-party lookups), leading to denial of service or financial loss.

**Examples:** `GET /v1/payments?limit=1000000`, unbounded export endpoints, OTP SMS sent on every request, GraphQL queries with deep nesting, zip bombs.

**Defences:**

- Rate limiting per client and per endpoint, with stricter limits on expensive operations (see [Rate Limiting](../01-fundamentals/rate-limiting.md)).
- Maximum page sizes, request body size limits (`server.tomcat.max-swallow-size`, `spring.servlet.multipart.max-file-size`, gateway limits), and limits on array lengths in DTO validation.
- Timeouts on queries (`statement_timeout`) and outbound calls.
- Asynchronous jobs with quotas for exports.
- Spending limits on billable integrations (SMS per user per hour).
- Container resource limits and autoscaling with caps.

## API5: Broken Function Level Authorization

**What:** privileged functions (admin endpoints, internal operations, other roles' actions) are reachable by unprivileged users because authorization is missing, inconsistent, or relies on the endpoint being "hidden".

**Examples:** `POST /v1/admin/merchants/{id}/fees` accessible with a merchant token, `DELETE` allowed where only `GET` was intended, internal endpoints exposed through the gateway.

**Defences:** deny by default (`anyRequest().authenticated()` is not enough, so require explicit roles for admin paths), consistent authorization for all HTTP methods, method security on service methods, separate deployments or ports for admin and internal APIs, and tests that enumerate endpoints and verify required roles.

## API6: Unrestricted Access to Sensitive Business Flows

**What:** a business flow is technically authorised but harmful when automated at scale.

**Payments examples:**

- **Card testing (carding):** attackers use a checkout or card-verification endpoint to test thousands of stolen card numbers with small charges.
- Mass account creation for promotions, coupon abuse, scalping limited inventory, automated refund requests.

**Defences:** understand which flows are sensitive, then apply velocity limits per card, device, IP and account (for example a maximum of N authorisation attempts per card per hour), device fingerprinting and bot detection, CAPTCHA or step-up challenges on anomalies, 3-D Secure for card-not-present payments, monitoring of decline rates per merchant, and blocking patterns (many distinct cards from one device).

## API7: Server Side Request Forgery (SSRF)

**What:** the API fetches a URL supplied by the client (webhook URLs, image or document URLs, "import from URL"), and an attacker points it at internal resources: cloud metadata services (`http://169.254.169.254/` on AWS, which can expose credentials), internal admin APIs, or databases.

**Payments example:** merchants register webhook endpoints. A malicious merchant registers `http://169.254.169.254/latest/meta-data/iam/security-credentials/` or `http://ledger.internal/admin`.

**Defences:**

- Validate URLs against an allowlist of schemes (`https` only), resolve hostnames and **block private, loopback and link-local ranges** (and re-check after DNS resolution and on redirects, to defeat DNS rebinding).
- Send outbound requests from an isolated egress proxy or network segment without access to internal services.
- Disable redirects, or validate every hop.
- Use IMDSv2 on AWS (session-token-protected metadata) and least-privilege instance roles.
- Don't return raw responses of fetched URLs to the caller.

## API8: Security Misconfiguration

**What:** insecure defaults and missing hardening anywhere in the stack.

| Misconfiguration | Fix |
|---|---|
| Stack traces and internal details in error responses | Problem details with generic messages (see [Exception Handling and Validation](../03-spring-boot/exceptions-validation.md)) |
| Actuator endpoints exposed publicly (`/actuator/env`, `/heapdump`) | Expose only `health`/`info`, secure the rest, separate management port |
| Permissive CORS (`*` with credentials) | Explicit origins |
| Missing TLS or weak ciphers, plain HTTP internally | TLS everywhere, mTLS internally |
| Default credentials, debug modes in production | Hardened images, configuration reviews |
| Missing security headers on browser-facing responses | `Strict-Transport-Security`, `Content-Security-Policy`, `X-Content-Type-Options` |
| Verbose server banners | Hide versions |
| Unpatched dependencies | Dependency scanning (OWASP Dependency-Check, Snyk, Dependabot) and patching SLAs |
| Over-permissive cloud IAM, open buckets | Least privilege, infrastructure-as-code reviews |

## API9: Improper Inventory Management

**What:** the organisation doesn't know all its APIs, versions and environments. Old versions (`/v1` kept "for one partner"), forgotten staging hosts with production data, undocumented endpoints, and shadow APIs lack current protections.

**Defences:** an API inventory (gateway as the single entry, OpenAPI specs for every service), versioning and deprecation policies with retirement dates (see [API Design](../01-fundamentals/api-design.md)), environment separation (no production data in lower environments without masking), and data-flow documentation for third-party integrations.

## API10: Unsafe Consumption of APIs

**What:** trusting data from third-party or partner APIs more than user input: no validation, following redirects blindly, no timeouts, deserialising untrusted payloads into rich types, or relaying their responses without sanitisation.

**Payments examples:** a PSP webhook not verified (anyone can POST "payment succeeded"), a partner's FX rate accepted even if absurd, a KYC provider's response with injected HTML stored and rendered in the admin UI.

**Defences:** verify authenticity (webhook signatures, mTLS), validate and sanity-check responses against schemas and business bounds, enforce timeouts and circuit breakers (see [Resilience Patterns](../07-distributed-systems/resilience-patterns.md)), use TLS with certificate validation, don't follow redirects automatically, and evaluate third parties' security posture.

## Beyond the Top 10: classic web risks still relevant to APIs

- **Injection** (SQL, NoSQL, command, LDAP): parameterised queries, ORM criteria APIs, never concatenate input. With MongoDB, don't accept raw JSON query objects from clients (operator injection like `{"$gt": ""}`).
- **Deserialization attacks:** avoid Java native deserialization of untrusted data, restrict polymorphic JSON typing in Jackson (don't enable default typing), and restrict trusted packages for message deserialization.
- **Sensitive data in logs:** mask PANs, tokens, passwords and personal data. Structured logging with redaction.
- **Secrets management:** no secrets in code, images or config repositories. Use a vault or cloud secrets manager with rotation.

## Security in the development lifecycle

- **Threat modelling** of new features (STRIDE: spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege).
- **SAST** (static analysis), **SCA** (dependency scanning), **DAST** (dynamic scanning), and API-specific testing of authorization (automated BOLA tests).
- Security review of authentication, authorization and money-moving changes.
- Penetration tests before major releases and periodically.
- Security logging and monitoring: failed authentication, authorization denials, rate-limit hits, anomalies.

## Interview questions

<details>
<summary>1. What is BOLA and how do you prevent it?</summary>

Broken Object Level Authorization: an API checks authentication but not whether the caller may access the specific object referenced by an id, so changing the id exposes other users' data. Prevent it by enforcing ownership in every data access, deriving the owner or tenant from the authenticated identity (scoping queries by it), returning 404 for objects the caller doesn't own, adding database-level backstops, and testing cross-tenant access for every endpoint. Unpredictable ids help only as defence in depth.
</details>

<details>
<summary>2. What is mass assignment and how do you avoid it in Spring?</summary>

Binding client-supplied JSON directly onto internal objects or entities, so clients can set fields they shouldn't (status, role, fees). Avoid it with dedicated request DTOs containing only writable fields, explicit mapping to domain objects, validation, and field-level authorization for sensitive properties. Never use JPA entities as `@RequestBody`.
</details>

<details>
<summary>3. How do you protect a payments API from card testing?</summary>

Velocity limits per card fingerprint, device, IP, account and merchant on authorisation attempts, bot detection and device fingerprinting, CAPTCHA or step-up challenges when anomalies appear, 3-D Secure, monitoring decline rates and alerting on spikes, and blocking or throttling abusive sources. It's OWASP API6: abuse of a legitimate business flow.
</details>

<details>
<summary>4. How do you prevent SSRF with merchant-provided webhook URLs?</summary>

Allow only HTTPS URLs, resolve the hostname and reject private, loopback, link-local and metadata addresses (re-checking at connection time and on redirects to defeat DNS rebinding), disable or validate redirects, send webhooks from an isolated egress network or proxy without access to internal services, use IMDSv2 and least-privilege cloud roles, and never return fetched content to the merchant.
</details>

<details>
<summary>5. What security misconfigurations are common in Spring Boot services?</summary>

Actuator endpoints such as `env`, `heapdump` or `loggers` exposed without authentication, stack traces or exception messages in error responses, permissive CORS, disabled CSRF on cookie-authenticated apps, missing TLS internally, secrets in `application.yml`, debug logging of sensitive data, unpatched dependencies, and missing security headers on browser-facing endpoints.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A penetration test finds that GET /v1/settlements/{id} returns other merchants' settlements.</summary>

BOLA. Fix immediately by scoping the query with the merchant from the token and returning 404 otherwise. Then search for the same pattern across all endpoints (repository methods without tenant parameters), add automated cross-tenant tests, consider row-level security, check access logs for exploitation, and follow the incident process (notify affected merchants if data was accessed).
</details>

<details>
<summary>Scenario B: SMS costs spiked 20x overnight. Logs show millions of OTP requests to random numbers.</summary>

Unrestricted resource consumption (API4) and abuse of a sensitive flow (API6, SMS pumping / toll fraud). Add rate limits per phone number, IP, device and account, CAPTCHA or proof of possession before sending, block premium-rate destinations and unexpected countries, set daily spending caps with the SMS provider, and alert on volume anomalies.
</details>

## What an SDE-2 should know

- All ten categories with a concrete example and defence for each.
- BOLA, property-level authorization (mass assignment, excessive exposure) and function-level authorization in depth.
- Resource consumption and business-flow abuse in payments (card testing, OTP abuse).
- SSRF with webhooks, unsafe consumption of third-party APIs.
- Misconfiguration hotspots in Spring Boot, injection and deserialization basics.
- Security in the SDLC: threat modelling, scanning, authorization tests.

## Quick revision summary

- API1 BOLA: check ownership per object, tenant from the token, 404.
- API2 auth: standard protocols, strict token validation, rate-limited login, MFA.
- API3 properties: DTOs in and out, no entity binding, masking.
- API4 resources: rate limits, size and page limits, timeouts, spend caps.
- API5 functions: deny by default, explicit roles for admin, all methods.
- API6 business flows: velocity limits, bot defence (card testing).
- API7 SSRF: allowlist, block private ranges, isolated egress.
- API8 misconfig: actuator, errors, CORS, TLS, secrets, patching.
- API9 inventory: know and retire every API.
- API10 third parties: verify, validate, timeouts.

## Sources

- OWASP API Security Top 10 (2023): https://owasp.org/API-Security/editions/2023/en/0x11-t10/
- OWASP API1:2023 Broken Object Level Authorization: https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/
- OWASP API3:2023 Broken Object Property Level Authorization: https://owasp.org/API-Security/editions/2023/en/0xa3-broken-object-property-level-authorization/
- OWASP API4:2023 Unrestricted Resource Consumption: https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/
- OWASP API6:2023 Unrestricted Access to Sensitive Business Flows: https://owasp.org/API-Security/editions/2023/en/0xa6-unrestricted-access-to-sensitive-business-flows/
- OWASP API7:2023 Server Side Request Forgery: https://owasp.org/API-Security/editions/2023/en/0xa7-server-side-request-forgery/
- OWASP Server-Side Request Forgery Prevention Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
- OWASP Mass Assignment Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Mass_Assignment_Cheat_Sheet.html
- OWASP Deserialization Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Deserialization_Cheat_Sheet.html
- AWS documentation, Instance metadata service version 2: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-service.html
- Spring Boot reference, Actuator endpoint security: https://docs.spring.io/spring-boot/reference/actuator/endpoints.html#actuator.endpoints.security
