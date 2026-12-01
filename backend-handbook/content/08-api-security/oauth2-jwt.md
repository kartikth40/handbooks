# OAuth2, OIDC and JWT

**Priority: Must know.** You should explain OAuth2's roles and the grant types still recommended (authorization code with PKCE, client credentials), what OpenID Connect adds (identity), how a JWT is structured and validated, and the classic JWT vulnerabilities. Session vs token trade-offs are in [Authentication, Authorization and Sessions vs Tokens](authn-authz.md), and the Spring resource-server configuration in [Spring Security](../03-spring-boot/spring-security.md).

## OAuth 2.0: delegated authorization

OAuth 2.0 (RFC 6749) lets a **client** application obtain limited access to a **resource** on behalf of a **resource owner** (or itself), without handling the owner's password. It is an **authorization** framework. On its own it doesn't tell the client *who* the user is: that's OpenID Connect.

| Role | Example |
|---|---|
| Resource owner | The merchant user |
| Client | Merchant dashboard, mobile app, partner integration |
| Authorization server (AS) | Keycloak, Okta, Auth0, Azure AD / Entra ID, Cognito, your own |
| Resource server (RS) | Your payments API |

Tokens:

| Token | Purpose | Typical lifetime |
|---|---|---|
| **Access token** | Presented to resource servers (`Authorization: Bearer ...`, RFC 6750) | Minutes (5–60) |
| **Refresh token** | Obtains new access tokens without user interaction | Hours to days. Rotated on use. Never sent to resource servers |
| **ID token** (OIDC) | Tells the client who the user is | Short. **Not** for calling APIs |

**Scopes** express what access the client asks for (`payments:read`, `payouts:write`). The AS may grant fewer. Resource servers enforce them.

## Grant types (flows)

The **OAuth 2.0 Security Best Current Practice (RFC 9700, January 2025)** and the in-progress **OAuth 2.1** consolidate guidance:

| Grant | Status | Use |
|---|---|---|
| **Authorization code + PKCE** | **Recommended for all clients with a user** (web, SPA via BFF, mobile, desktop) | Interactive login |
| **Client credentials** | Recommended for machine-to-machine | Service-to-service, merchant servers |
| Refresh token | Recommended, with rotation or sender-constraining for public clients | Long sessions |
| Device authorization (RFC 8628) | For input-constrained devices | TVs, CLIs |
| Token exchange (RFC 8693) | For delegation across services | Exchanging a user token for a downstream-scoped token |
| **Implicit** | **Deprecated** (tokens in URL fragments, leakage) | Don't use |
| **Resource owner password credentials** | **Deprecated** (client handles passwords, no MFA) | Don't use |

### Authorization code flow with PKCE

```mermaid
sequenceDiagram
    participant U as User (browser)
    participant C as Client (app / BFF)
    participant AS as Authorization server
    participant RS as Payments API
    C->>C: generate code_verifier (random), code_challenge = BASE64URL(SHA256(verifier))
    C->>U: redirect to AS /authorize?response_type=code&client_id&redirect_uri&scope&state&code_challenge&code_challenge_method=S256
    U->>AS: login + MFA + consent
    AS->>U: redirect to redirect_uri?code=XYZ&state=...
    U->>C: deliver code (C checks state matches)
    C->>AS: POST /token (code, redirect_uri, code_verifier, client auth if confidential)
    AS->>AS: verify SHA256(code_verifier) == code_challenge
    AS-->>C: access_token, refresh_token, id_token
    C->>RS: API call with Bearer access_token
```

- The **authorization code** is short-lived and single-use, and travels through the browser.
- **PKCE** (RFC 7636) binds the code to the client instance that started the flow: an attacker who intercepts the code can't redeem it without the verifier. It's required for public clients (mobile, SPA) and recommended for all.
- **`state`** protects against CSRF on the redirect. OIDC's **`nonce`** binds the ID token to the request.
- **Exact redirect URI matching** at the AS prevents codes being sent to attacker-controlled URLs.
- Confidential clients (servers) also authenticate at the token endpoint (client secret, `private_key_jwt`, or mTLS).

### Client credentials flow

```
POST /oauth2/token
Content-Type: application/x-www-form-urlencoded
Authorization: Basic base64(client_id:client_secret)

grant_type=client_credentials&scope=ledger:write
```

The client receives an access token representing **itself** (no user). It's used for internal services and merchant server integrations. Cache tokens until shortly before expiry. Spring Security's OAuth2 client handles caching and refresh.

### Refresh tokens

- Issued to obtain new access tokens. They're high value, so store them securely (server-side for web, OS secure storage on mobile).
- **Rotation:** each use returns a new refresh token and invalidates the old one. **Reuse detection** (an old token presented again) signals theft, so the AS revokes the whole token family.
- Revocation endpoint (RFC 7009) on logout.

### Sender-constrained tokens

Bearer tokens work for whoever holds them. **Sender-constrained** tokens bind usage to a key the client holds:

- **mTLS-bound tokens** (RFC 8705): the token includes a hash of the client certificate, and the RS checks it against the TLS connection.
- **DPoP** (RFC 9449): the client signs a proof for each request with a private key, and the token is bound to the public key.

These matter for high-value APIs (open banking regimes such as FAPI profiles require them).

## OpenID Connect (OIDC)

OIDC is an identity layer **on top of OAuth2**:

- Adds the `openid` scope and the **ID token** (a JWT about the authentication event: `sub`, `iss`, `aud` = client id, `exp`, `iat`, `auth_time`, `nonce`, `amr`/`acr` for authentication methods).
- **UserInfo endpoint** for profile claims.
- **Discovery** (`/.well-known/openid-configuration`) and **JWKS** (`jwks_uri`) for public keys, which is what Spring's `issuer-uri` uses.
- Standard flows for login and logout.

**ID token vs access token:** the ID token is for the **client** to know who logged in. Never send it to APIs as authorization, and never accept ID tokens as access tokens in a resource server (wrong audience).

## JWT structure

A JWT (RFC 7519) in compact JWS form (RFC 7515) is three base64url-encoded parts separated by dots:

```
eyJhbGciOiJSUzI1NiIsImtpZCI6IjIwMjUtMDMifQ   .   eyJpc3MiOi...   .   SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c
           header                                   payload                       signature
```

```json
// header
{ "alg": "RS256", "kid": "2025-03", "typ": "at+jwt" }

// payload (claims)
{
  "iss": "https://auth.example.com/realms/payments",
  "sub": "user_8812",
  "aud": "payments-api",
  "exp": 1741000000,
  "iat": 1740999100,
  "nbf": 1740999100,
  "jti": "b4c7e7c2-...",
  "scope": "payments:read payments:write",
  "merchant_id": "m_42"
}
```

- **The payload is encoded, not encrypted.** Anyone can read it. Don't put secrets or sensitive personal data in it (use JWE, RFC 7516, if confidentiality is needed, or opaque tokens).
- The **signature** covers header and payload. `signature = sign(base64url(header) + "." + base64url(payload), key)`.
- `RFC 9068` defines a standard JWT profile for OAuth access tokens (`typ: at+jwt`).

### Signing algorithms

| Algorithm | Type | Keys | Use |
|---|---|---|---|
| HS256 | HMAC (symmetric) | One shared secret signs and verifies | Only when issuer and verifier are the same party. Every verifier can also forge tokens |
| **RS256 / PS256** | RSA (asymmetric) | Private key signs, public key verifies | Common for OAuth/OIDC |
| **ES256** | ECDSA (asymmetric) | Smaller keys and signatures | Good modern choice |
| EdDSA (Ed25519) | Asymmetric | Fast, small | Increasing support |

With asymmetric algorithms, resource servers only need **public keys**, published by the AS as a **JWK Set** at `jwks_uri`. The `kid` header selects the key, which allows **key rotation**: the AS publishes the new key before using it, signs with it, and retires the old one after tokens signed with it have expired.

## Validating a JWT (resource server checklist)

1. **Parse** and reject malformed tokens. Check `typ` if your profile requires it.
2. **Algorithm:** accept only the algorithms you expect (an allowlist, for example RS256/ES256). **Never** let the token's `alg` header decide freely. Reject `none`.
3. **Key:** select the key by `kid` from the trusted issuer's JWKS (cached, refreshed on unknown `kid` with rate limits). Never fetch keys from URLs inside the token (`jku`, `x5u`) unless they're on an allowlist.
4. **Signature:** verify.
5. **Issuer (`iss`):** exactly the expected issuer.
6. **Audience (`aud`):** contains this API's identifier. Prevents tokens issued for another service being replayed against you.
7. **Expiry (`exp`), not-before (`nbf`), issued-at (`iat`):** with a small clock-skew allowance (Spring defaults to 60 s).
8. **Authorization:** scopes, roles and custom claims for the requested operation, then object-level checks in business logic.
9. Optionally check revocation (`jti` denylist) for sensitive operations.

Spring Security's `NimbusJwtDecoder` with `issuer-uri` and `audiences` configured performs steps 2–7 (see [Spring Security](../03-spring-boot/spring-security.md)).

## Classic JWT vulnerabilities

| Vulnerability | Mechanism | Defence |
|---|---|---|
| **`alg: none`** | Token declares no signature, and a naive library accepts it | Reject `none`. Use an algorithm allowlist |
| **Algorithm confusion (RS256 → HS256)** | Attacker changes `alg` to HS256 and signs with the RSA **public** key as the HMAC secret. A library that uses "the key" for whatever `alg` says verifies it | Fix the expected algorithm per key. Modern libraries bind algorithms to key types |
| **Missing `aud` / `iss` checks** | A token for another service or issuer is accepted | Validate both |
| **No `exp` check or very long expiry** | Stolen tokens work indefinitely | Validate `exp`, short lifetimes |
| **`kid` injection** | `kid` used in a file path or SQL query to fetch keys | Treat `kid` as an opaque lookup key into a trusted set |
| **`jku`/`x5u` header abuse** | Token points to an attacker's key set | Ignore or allowlist |
| **Weak HMAC secrets** | Brute-forced offline | Long random secrets, or asymmetric keys |
| **Sensitive data in claims** | Payload readable by anyone | Minimal claims, or encryption |
| **Tokens in localStorage or URLs** | Theft via XSS, logs, Referer headers | BFF/cookies for browsers, headers only |
| **Accepting ID tokens as access tokens** | Wrong audience and purpose | Check `aud` and `typ` |

RFC 8725 ("JSON Web Token Best Current Practices") documents these.

## Opaque tokens and introspection

Instead of JWTs, an AS can issue **opaque** random tokens. The resource server calls the AS's **introspection endpoint** (RFC 7662) to learn whether the token is active and what it grants (with caching).

| | JWT access token | Opaque token + introspection |
|---|---|---|
| Verification | Local, no network call | Network call to the AS (cacheable) |
| Revocation | Delayed until expiry (unless denylist) | Immediate |
| Token size | Larger | Small |
| Privacy | Claims visible to anyone holding the token | Hidden |
| AS availability dependency | Only for key fetches | On every (uncached) request |

A common hybrid: opaque tokens at the edge (gateway introspects), and the gateway mints internal JWTs for services (the "phantom token" pattern).

## Token propagation between services

- **Pass-through:** forward the user's access token to downstream services. Simple, but every service accepts tokens with a broad audience, and a compromised service can replay them.
- **Token exchange (RFC 8693):** a service exchanges the incoming token for a new token scoped to the downstream service (narrower audience and scopes), preserving the user identity and adding the calling service as an actor.
- **Service's own token (client credentials)** for operations not on behalf of a user.
- Always combine with **mTLS** for service identity.

## Real-world backend examples

- **Merchant dashboard:** OIDC authorization code + PKCE via a BFF. The BFF stores tokens server-side and calls APIs with access tokens whose audience is `payments-api`.
- **Mobile app:** authorization code + PKCE with the system browser (not an embedded WebView), refresh token rotation, tokens in Keychain/Keystore.
- **Merchant server integration:** client credentials with `private_key_jwt` client authentication, scopes per product, and mTLS-bound tokens for payouts.
- **Internal ledger calls:** token exchange from the user's token to a ledger-scoped token, plus mesh mTLS.

## Common mistakes and misconceptions

- **"OAuth2 is an authentication protocol."** It's authorization. OIDC adds authentication.
- **"JWTs are encrypted."** Signed, readable by anyone.
- **Using the implicit flow** or the password grant in new systems.
- **Skipping `aud` validation.**
- **Long-lived access tokens** instead of refresh tokens.
- **HS256 with a secret shared across many services.**
- **Sending ID tokens to APIs.**

## Interview questions

<details>
<summary>1. Explain the OAuth2 authorization code flow with PKCE.</summary>

The client generates a random code verifier and sends its SHA-256 hash (the code challenge) with an authorization request, redirecting the user to the authorization server. The user authenticates and consents, and the AS redirects back with a short-lived authorization code (and the client verifies `state`). The client exchanges the code plus the original verifier at the token endpoint. The AS checks that the verifier hashes to the challenge and returns access, refresh and (with OIDC) ID tokens. PKCE ensures that an intercepted code can't be redeemed by someone else.
</details>

<details>
<summary>2. OAuth2 vs OpenID Connect?</summary>

OAuth2 is a delegated authorization framework: it lets a client obtain access tokens to call APIs on behalf of a user or itself. It doesn't define how the client learns the user's identity. OIDC builds on OAuth2 to provide authentication: the `openid` scope, an ID token (a signed JWT describing the user and the login event), a UserInfo endpoint, discovery and standard key publication.
</details>

<details>
<summary>3. How does a resource server validate a JWT?</summary>

It accepts only expected signing algorithms, picks the verification key by `kid` from the trusted issuer's cached JWKS, verifies the signature, checks `iss` exactly, `aud` contains its own identifier, and `exp`/`nbf` with small clock skew, then maps scopes or roles to authorities and applies authorization, including object-level checks. It never trusts keys referenced by URLs in the token, and rejects `alg: none`.
</details>

<details>
<summary>4. What is the RS256-to-HS256 algorithm confusion attack?</summary>

If a verifier uses whatever algorithm the token header claims with a single configured key, an attacker can change `alg` to HS256 and sign the token with HMAC using the server's RSA public key (which is public) as the secret. The verifier then computes the HMAC with the same public key and accepts the forged token. Defend by fixing the expected algorithm per key and using libraries that bind algorithms to key types.
</details>

<details>
<summary>5. Which OAuth2 grants should you use today?</summary>

Authorization code with PKCE for anything involving a user (web apps, SPAs through a BFF, mobile, desktop), client credentials for machine-to-machine, refresh tokens with rotation, device flow for input-constrained devices, and token exchange for delegation between services. Implicit and resource owner password grants are deprecated by the OAuth 2.0 Security BCP.
</details>

<details>
<summary>6. JWT access tokens vs opaque tokens?</summary>

JWTs are verified locally with the issuer's public key, so there's no per-request call to the AS and verification scales, but revocation waits for expiry and claims are visible to anyone holding the token. Opaque tokens require introspection calls (cacheable) but support immediate revocation and hide claims. Many systems introspect opaque tokens at the gateway and pass internal JWTs to services.
</details>

<details>
<summary>7. How do you propagate identity from service to service securely?</summary>

Don't forward a user id in a plain header. Either forward the access token (simple, but broad audiences), or better, use token exchange to obtain a downstream-scoped token preserving the user's identity, or use the service's own client-credentials token for non-user operations. Combine with mTLS for workload identity, and have every service validate tokens and enforce authorization.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A token issued for the reporting service was used successfully against the payouts API.</summary>

The payouts API doesn't validate the `aud` claim (or the AS issues tokens with broad audiences). Configure audience validation in the resource server, have the AS issue tokens with specific audiences per API, and use token exchange for service-to-service calls. Review logs for misuse.
</details>

<details>
<summary>Scenario B: Design how a partner integration calls your payout API.</summary>

Client credentials flow with strong client authentication (`private_key_jwt` or mTLS), access tokens scoped to `payouts:write` with the payouts API as audience and short lifetimes, sender-constrained via mTLS-bound tokens, idempotency keys on payout creation, request signing or mTLS for integrity, IP allowlists, per-partner rate limits, and audit logs. See [Secure Payment API Design](secure-payment-api.md).
</details>

## What an SDE-2 should know

- OAuth2 roles, tokens and scopes, and that OAuth2 is authorization.
- Authorization code + PKCE and client credentials in detail, plus which grants are deprecated.
- Refresh token rotation, and sender-constrained tokens at a conceptual level.
- OIDC's ID token, discovery and JWKS.
- JWT structure, algorithms, the validation checklist, and the classic vulnerabilities.
- Opaque tokens and introspection, and secure service-to-service propagation.

## Quick revision summary

- OAuth2 = delegated authorization (access tokens). OIDC = identity (ID token).
- Use authorization code + PKCE for users, client credentials for machines. Implicit and password grants are deprecated (RFC 9700).
- Refresh tokens rotate. Reuse detection revokes the family.
- JWT = header.payload.signature, base64url. Signed, not encrypted.
- Validate: algorithm allowlist, key by `kid` from trusted JWKS, signature, `iss`, `aud`, `exp`/`nbf`, then scopes and ownership.
- Pitfalls: `alg: none`, RS256→HS256 confusion, missing `aud`, `jku`/`kid` abuse, long expiry, localStorage.

## Sources

- RFC 6749, The OAuth 2.0 Authorization Framework: https://www.rfc-editor.org/rfc/rfc6749
- RFC 6750, Bearer Token Usage: https://www.rfc-editor.org/rfc/rfc6750
- RFC 7636, PKCE: https://www.rfc-editor.org/rfc/rfc7636
- RFC 9700, Best Current Practice for OAuth 2.0 Security: https://www.rfc-editor.org/rfc/rfc9700
- IETF draft, The OAuth 2.1 Authorization Framework: https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/
- OpenID Connect Core 1.0: https://openid.net/specs/openid-connect-core-1_0.html
- RFC 7519, JSON Web Token: https://www.rfc-editor.org/rfc/rfc7519
- RFC 7515, JSON Web Signature: https://www.rfc-editor.org/rfc/rfc7515
- RFC 8725, JSON Web Token Best Current Practices: https://www.rfc-editor.org/rfc/rfc8725
- RFC 9068, JWT Profile for OAuth 2.0 Access Tokens: https://www.rfc-editor.org/rfc/rfc9068
- RFC 7662, Token Introspection: https://www.rfc-editor.org/rfc/rfc7662
- RFC 8693, Token Exchange: https://www.rfc-editor.org/rfc/rfc8693
- RFC 8705, OAuth 2.0 Mutual-TLS Client Authentication and Certificate-Bound Access Tokens: https://www.rfc-editor.org/rfc/rfc8705
- RFC 9449, OAuth 2.0 Demonstrating Proof of Possession (DPoP): https://www.rfc-editor.org/rfc/rfc9449
- OWASP JSON Web Token Cheat Sheet for Java: https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_for_Java_Cheat_Sheet.html
