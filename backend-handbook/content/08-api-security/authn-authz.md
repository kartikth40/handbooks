# Authentication, Authorization and Sessions vs Tokens

**Priority: Must know.** Every API decision about security starts here: who is calling (authentication), what they may do (authorization), and how that identity travels between requests (sessions or tokens). You should be able to compare server-side sessions with JWTs on revocation, scaling and XSS/CSRF exposure, explain how passwords must be stored, and say where each check happens in a microservice system. Spring's implementation is in [Spring Security](../03-spring-boot/spring-security.md), protocols in [OAuth2, OIDC and JWT](oauth2-jwt.md).

## Definitions

| Concept | Question | Failure status | Examples |
|---|---|---|---|
| **Authentication (authN)** | Who are you? Prove it | **401 Unauthorized** (misnamed: it means unauthenticated) | Password + MFA, API key, client certificate, signed token |
| **Authorization (authZ)** | Are you allowed to do this, to this resource? | **403 Forbidden** (or 404 to hide existence) | Roles, scopes, ownership checks, policies |
| **Accounting / audit** | What did you do? | — | Audit logs of sensitive actions |

Authentication without authorization is the most common real-world API vulnerability: a correctly authenticated merchant reading another merchant's payments ([OWASP API1, BOLA](owasp-api-top10.md)).

## Kinds of principals

| Principal | Typical credential | Notes |
|---|---|---|
| End user (customer, merchant staff) | Password + MFA, passkeys, social login via OIDC | Interactive login, sessions or tokens |
| Machine client (partner, merchant server) | API key, OAuth2 client credentials, mTLS certificate | Non-interactive. Rotate credentials |
| Internal service | mTLS workload identity (service mesh), client credentials tokens | Zero trust between services |
| Device | Device certificates, attestation | |

## Authentication factors

- **Knowledge:** password, PIN.
- **Possession:** phone (TOTP, push), hardware key, device-bound passkey.
- **Inherence:** biometrics (usually unlocking a possession factor locally).

**Multi-factor authentication (MFA)** combines categories. SMS OTP is weak (SIM swapping, interception) but better than nothing. TOTP apps and push are stronger, and **WebAuthn/passkeys** (public-key credentials bound to the site's origin) are **phishing-resistant**. Payment regulations (PSD2 Strong Customer Authentication in Europe, RBI's additional factor of authentication in India) require two factors for many payments.

## Password storage

Never store passwords, or reversible encryptions of them. Store a **slow, salted, adaptive hash**:

| Algorithm | OWASP guidance (Password Storage Cheat Sheet) |
|---|---|
| **Argon2id** | Preferred. Memory-hard |
| scrypt | Good alternative |
| bcrypt | Acceptable for legacy. Work factor of at least 10. Note the 72-byte input limit |
| PBKDF2-HMAC-SHA256 | Where FIPS compliance is required, with a high iteration count (OWASP lists 600,000) |

**Never** use fast hashes (MD5, SHA-1, SHA-256 without a key-stretching construction) for passwords: GPUs compute billions per second. Each password gets a unique random **salt** (built into these algorithms) so identical passwords hash differently and precomputed tables are useless.

In Spring: `PasswordEncoderFactories.createDelegatingPasswordEncoder()` stores `{bcrypt}$2a$...` (or `{argon2}`), so the algorithm can be upgraded over time by re-hashing on successful login.

Other controls: rate limiting and lockout or progressive delays against brute force, checking new passwords against breached-password lists (NIST SP 800-63B recommends this and discourages forced periodic rotation), and generic error messages ("invalid credentials", not "user not found").

## Carrying identity between requests: sessions vs tokens

HTTP is stateless. After login, each request must prove the caller is authenticated.

### Server-side sessions

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Server
    participant ST as Session store (Redis / DB)
    B->>S: POST /login (credentials)
    S->>ST: create session {userId, roles, expiry}
    S-->>B: Set-Cookie: SESSION=opaque-id; HttpOnly; Secure; SameSite=Lax
    B->>S: GET /payments (cookie sent automatically)
    S->>ST: look up session
    ST-->>S: {userId, roles}
```

- The cookie holds an **opaque, random identifier**. State lives on the server.
- **Revocation is easy:** delete the session (logout, password change, admin action).
- Horizontal scaling needs a **shared session store** (Spring Session with Redis or JDBC) or sticky sessions (avoid).
- Cookies are sent automatically, so **CSRF** protection is needed.

### Tokens (typically JWT access tokens)

```mermaid
sequenceDiagram
    participant C as Client (SPA, mobile, server)
    participant AS as Authorization server
    participant API as Resource server (API)
    C->>AS: authenticate (OAuth2 / OIDC flow)
    AS-->>C: access token (JWT, 5–15 min) + refresh token
    C->>API: GET /payments<br/>Authorization: Bearer eyJ...
    API->>API: verify signature with cached public key,<br/>check exp, iss, aud, scopes (no DB call)
```

- **Self-contained:** the API verifies the token locally with the issuer's public key. No session lookup, which scales well across services.
- **Revocation is hard:** a valid token works until it expires. Mitigations: short lifetimes with refresh tokens, a denylist of revoked token ids (`jti`) checked on sensitive operations, or opaque tokens with **introspection** (RFC 7662), which reintroduces a lookup.
- Tokens are sent explicitly in a header, so CSRF isn't an issue. But if JavaScript can read the token (localStorage), **XSS can steal it**.

### Comparison

| | Server-side session (cookie) | JWT access token (bearer) |
|---|---|---|
| State | Server-side store | In the token |
| Scaling | Needs a shared store | Stateless verification |
| Revocation | Immediate | Hard: short expiry, denylists, introspection |
| Size | Small cookie | Larger (claims, signature), sent on every request |
| CSRF exposure | Yes (cookies auto-sent): use SameSite and CSRF tokens | No (header) |
| XSS exposure | Low with `HttpOnly` cookies | High if stored in JS-accessible storage |
| Best for | Browser apps on your own domain, admin portals | APIs, mobile apps, service-to-service, multiple resource servers |

### Browser SPAs: the BFF pattern

For single-page apps, current guidance (the OAuth 2.0 for Browser-Based Apps draft) favours a **backend-for-frontend (token handler)**: the SPA talks to its own backend with an `HttpOnly`, `Secure`, `SameSite` session cookie. The BFF performs the OAuth flow, keeps tokens server-side, and attaches access tokens when calling APIs. Tokens never reach JavaScript. Storing access tokens in `localStorage` is discouraged.

### Cookie attributes that matter

| Attribute | Purpose |
|---|---|
| `HttpOnly` | Not readable by JavaScript (mitigates token theft via XSS) |
| `Secure` | Sent only over HTTPS |
| `SameSite=Lax` / `Strict` | Not sent on most cross-site requests (CSRF defence). `None` requires `Secure` and allows cross-site |
| `Path`, `Domain` | Scope. Avoid broad domains |
| `Max-Age` / `Expires` | Lifetime. Session cookies without them end with the browser session |
| `__Host-` prefix | Requires `Secure`, `Path=/`, no `Domain`, hardening against subdomain attacks |

## Session and token lifecycle

- **Login:** regenerate the session id (session fixation defence). Spring Security does this by default.
- **Idle and absolute timeouts:** for example 15 minutes idle, 8–12 hours absolute for admin portals.
- **Logout:** invalidate the server session and revoke refresh tokens.
- **Step-up authentication:** require re-authentication or MFA for sensitive actions (changing payout bank accounts, viewing full card details, large transfers).
- **Credential change:** password reset or MFA change should revoke existing sessions and refresh tokens.

## API keys

Common for server-to-server merchant APIs:

- Random, high-entropy secrets, shown once, **stored hashed** (like passwords, though a fast keyed hash such as HMAC-SHA256 is acceptable for high-entropy keys), with a public prefix for identification (`sk_live_abc...`).
- Scoped (read vs write, test vs live), rotatable (support two active keys during rotation), revocable, and tied to an account.
- Sent in a header (`Authorization: Bearer ...` or a custom header), never in URLs (logged everywhere).
- Weakness: a bearer secret. Anyone holding it can use it. Combine with IP allowlists, mTLS or request signing for high-value operations (see [Secure Payment API Design](secure-payment-api.md)).

## Where authN and authZ happen in microservices

```mermaid
flowchart LR
    C[Client] -->|token / API key| GW[API gateway<br/>authenticate, coarse checks:<br/>valid token, scopes, rate limits]
    GW -->|forward token or signed identity| S1[Payments service<br/>authorize: scopes, roles,<br/>object ownership]
    S1 -->|mTLS + service token| S2[Ledger service<br/>authorize the calling service]
```

- **Authenticate at the edge** (gateway validates tokens or keys), and **authorize in each service**, which knows its domain (ownership, state-dependent rules).
- **Zero trust:** services don't trust a call just because it comes from inside the network. Use mTLS between services and verify tokens or signed identity headers in each service.
- Propagate **identity**, not just a user id in a plain header that any internal caller could forge.
- Centralise policy logic where useful (policy engines), but enforce it close to the data (see [RBAC and ABAC](rbac-abac.md)).

## Real-world backend examples

- **Merchant dashboard:** OIDC login with MFA at the identity provider, BFF with session cookies, CSRF protection, step-up MFA to change payout accounts.
- **Merchant server API:** API keys (hashed at rest, scoped, rotatable) or OAuth2 client credentials, plus optional request signing.
- **Mobile app:** authorization code flow with PKCE, short-lived access tokens, refresh tokens in the platform's secure storage, rotated on use.
- **Internal services:** mTLS via the mesh plus client-credentials tokens with narrow scopes.

## Failure scenarios and edge cases

| Scenario | Risk | Mitigation |
|---|---|---|
| JWT stolen via XSS from localStorage | Account takeover until expiry | BFF + HttpOnly cookies, short-lived tokens, CSP |
| Long-lived JWT after password change | Old tokens still work | Short expiry, revoke refresh tokens, denylist `jti` for sensitive cases |
| Session fixation | Attacker-known session id becomes authenticated | Regenerate session on login |
| CSRF on cookie-authenticated API | State change triggered from another site | SameSite cookies, CSRF tokens |
| Credential stuffing | Mass account takeover | Rate limits, breached-password checks, MFA, bot detection |
| Passwords hashed with SHA-256 | Fast offline cracking after a breach | Argon2id or bcrypt, rehash on login |
| Internal service trusts `X-User-Id` header | Any compromised service impersonates users | Verify signed tokens in each service |
| API key in a query string | Logged by proxies and analytics | Header only |

## Common mistakes and misconceptions

- **"401 means not authorized."** It means not authenticated.
- **"JWTs are more secure than sessions."** They have different trade-offs. Revocation and storage are harder.
- **"HTTPS makes cookies safe."** Also needs `HttpOnly`, `Secure`, `SameSite`.
- **Authorization only at the gateway.**
- **Role checks without ownership checks.**
- **Encrypting passwords instead of hashing them.**

## Interview questions

<details>
<summary>1. Authentication vs authorization?</summary>

Authentication establishes who the caller is by verifying credentials (password and MFA, keys, certificates, tokens). Failure gives 401. Authorization decides whether that authenticated principal may perform an action on a specific resource (roles, scopes, ownership, policies). Failure gives 403, or 404 to avoid revealing a resource exists.
</details>

<details>
<summary>2. Sessions vs JWTs: which would you choose?</summary>

For a browser application on its own domain, server-side sessions with secure cookies: easy revocation, tokens never exposed to JavaScript, and CSRF handled with SameSite and tokens. For APIs consumed by mobile apps, servers and many microservices, short-lived JWT access tokens: stateless verification and easy propagation, with revocation handled via short expiry, refresh token rotation and denylists for sensitive cases. For SPAs, a BFF that keeps tokens server-side combines both.
</details>

<details>
<summary>3. How should passwords be stored?</summary>

As slow, salted, adaptive hashes, preferably Argon2id, or bcrypt, scrypt or PBKDF2 with appropriate cost, with a unique salt per password and the algorithm identifier stored so hashes can be upgraded on login. Never store plaintext, reversible encryption, or fast hashes. Add rate limiting, breached-password checks and MFA.
</details>

<details>
<summary>4. How do you revoke a JWT?</summary>

You can't make an issued JWT invalid without extra state. Options: keep access tokens short-lived (minutes) and revoke the refresh token so no new access tokens are issued, maintain a denylist of revoked `jti` values checked by resource servers (at least for sensitive operations), use token versioning per user (a claim compared against a stored version), or use opaque tokens with introspection when immediate revocation is required.
</details>

<details>
<summary>5. Where should authorization happen in a microservice architecture?</summary>

Authentication and coarse checks (valid token, required scopes, rate limits) at the gateway. Fine-grained authorization, especially object ownership and state-dependent rules, in each service, close to the data, because only the service knows those rules. Services also verify the identity of their callers (mTLS, service tokens) rather than trusting the network.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A merchant changes their password after suspecting compromise, but the attacker keeps access for hours.</summary>

The attacker holds long-lived tokens (or a refresh token) that weren't revoked. On password change, invalidate all sessions and refresh tokens for the account, keep access tokens short-lived, add a per-user token version or denylist for immediate invalidation on sensitive events, notify the merchant, and require MFA re-enrollment if needed.
</details>

<details>
<summary>Scenario B: Design authentication for a merchant dashboard (SPA) and the merchant server API.</summary>

Dashboard: OIDC authorization code flow with PKCE through a BFF, so the browser holds only an HttpOnly, Secure, SameSite session cookie. MFA enforced at the IdP, step-up for sensitive changes, CSRF protection, idle and absolute timeouts. Server API: OAuth2 client credentials or scoped API keys stored hashed, rotation support with two active keys, optional mTLS or request signing for payouts, rate limits per key, audit logs.
</details>

## What an SDE-2 should know

- AuthN vs authZ, 401 vs 403, principal types and factors.
- Password storage algorithms and anti-brute-force controls.
- Sessions vs JWTs on revocation, scaling, XSS and CSRF. The BFF pattern for SPAs.
- Cookie security attributes and session lifecycle controls.
- API key design.
- Edge authentication with per-service authorization and zero trust.

## Quick revision summary

- AuthN = who (401). AuthZ = may they (403/404).
- Passwords: Argon2id/bcrypt/scrypt/PBKDF2, salted, slow. MFA. Passkeys resist phishing.
- Sessions: opaque cookie, server state, easy revocation, needs CSRF defence.
- JWT: stateless, short-lived, hard to revoke, never in localStorage for SPAs (use a BFF).
- Cookies: HttpOnly, Secure, SameSite. Regenerate session on login.
- API keys: high entropy, hashed, scoped, rotatable, header only.
- Authenticate at the edge, authorize in every service.

## Sources

- OWASP Authentication Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
- OWASP Password Storage Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
- OWASP Session Management Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
- OWASP Cross-Site Request Forgery Prevention Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
- NIST SP 800-63B, Digital Identity Guidelines (authentication): https://pages.nist.gov/800-63-3/sp800-63b.html
- IETF draft, OAuth 2.0 for Browser-Based Applications: https://datatracker.ietf.org/doc/draft-ietf-oauth-browser-based-apps/
- RFC 6265, HTTP State Management Mechanism (cookies): https://www.rfc-editor.org/rfc/rfc6265
- MDN, Set-Cookie (SameSite, prefixes): https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Set-Cookie
- FIDO Alliance, Passkeys: https://fidoalliance.org/passkeys/
- Spring Security reference, Password storage: https://docs.spring.io/spring-security/reference/features/authentication/password-storage.html
