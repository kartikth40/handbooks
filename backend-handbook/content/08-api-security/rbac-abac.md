# RBAC and ABAC

**Priority: Should know.** Authorization models decide how you express "who may do what to which resource". You should compare role-based (RBAC), attribute-based (ABAC) and relationship-based (ReBAC) access control, know how to avoid role explosion, design multi-tenant authorization for a payments platform, and implement it with Spring Security and, optionally, a policy engine. Object-level checks (BOLA) are covered in [OWASP API Top 10](owasp-api-top10.md).

## The models

### RBAC: role-based access control

Users are assigned **roles**, and roles are granted **permissions** (actions on resource types).

```mermaid
flowchart LR
    U1[alice] --> R1[MERCHANT_ADMIN]
    U2[bob] --> R2[MERCHANT_VIEWER]
    R1 --> P1[payments:read]
    R1 --> P2[refunds:create]
    R1 --> P3[users:manage]
    R2 --> P1
```

- Simple, auditable ("who has refund rights?"), maps to organisational job functions.
- NIST's RBAC model includes role hierarchies (`ADMIN` inherits `VIEWER`) and constraints such as **separation of duties** (the person who creates a payout can't approve it).
- **Limits:** RBAC knows nothing about the *specific* resource or context. "Can view payments" doesn't say *whose* payments. Encoding context into roles leads to **role explosion** (`MERCHANT_42_REFUNDER_UNDER_1000_INR`).

### ABAC: attribute-based access control

Decisions evaluate a **policy** over attributes of the **subject**, **resource**, **action** and **environment**.

```
ALLOW refund
  IF subject.role == "MERCHANT_ADMIN"
 AND subject.merchantId == resource.merchantId
 AND resource.status == "CAPTURED"
 AND request.amount <= resource.capturedAmount - resource.refundedAmount
 AND (request.amount <= 100000 OR subject.mfaWithinMinutes <= 5)
 AND environment.time within business hours for high-value refunds
```

- Expressive: ownership, state, amounts, time, location and risk all become conditions.
- Policies can be centralised and changed without code changes (with a policy engine).
- **Costs:** harder to audit ("who can refund merchant 42's payments?" requires evaluating policies), harder to test, and attribute lookups add latency.

### ReBAC: relationship-based access control

Permissions derive from **relationships** in a graph: a user is a `member` of an organisation, the organisation `owns` a merchant account, the account `contains` a payment, so the user can view the payment. Google's **Zanzibar** paper popularised it. Open-source implementations include **OpenFGA**, SpiceDB and Permify. It suits hierarchical and shared resources (organisations, teams, folders, delegated access).

### Comparison

| | RBAC | ABAC | ReBAC |
|---|---|---|---|
| Decision based on | Roles | Attributes and policies | Relationships between subjects and objects |
| Granularity | Coarse (resource types) | Fine (any attribute, context) | Fine (per object via graph) |
| Auditing "who can do X" | Easy | Hard | Moderate (graph queries) |
| Complexity | Low | High | Medium to high |
| Typical problem | Role explosion | Policy sprawl, performance | Graph modelling, consistency |
| Good for | Job-function permissions | Context and risk-dependent rules | Multi-tenant hierarchies, sharing |

**In practice, combine them:** RBAC for capabilities ("refunder" role), plus **ownership/tenancy checks** (resource belongs to the caller's merchant) and a few **attribute conditions** (amount limits, state, MFA recency).

## Multi-tenancy: the most important rule

In a payments platform every request carries a tenant (merchant). **Every data access must be scoped to the caller's tenant**, derived from the authenticated identity, never from a request parameter the client controls.

```java
// Wrong: trusts the path parameter, classic BOLA
@GetMapping("/v1/merchants/{merchantId}/payments/{paymentId}")
PaymentDto get(@PathVariable String merchantId, @PathVariable String paymentId) {
    return payments.findById(paymentId);                     // no ownership check at all
}

// Right: tenant from the token, enforced in the query
@GetMapping("/v1/payments/{paymentId}")
PaymentDto get(@PathVariable String paymentId, @AuthenticationPrincipal Jwt jwt) {
    String merchantId = jwt.getClaimAsString("merchant_id");
    return payments.findByIdAndMerchantId(paymentId, merchantId)
            .map(PaymentDto::from)
            .orElseThrow(PaymentNotFoundException::new);       // 404: don't reveal existence
}
```

Defence in depth for tenant isolation:

- Repository methods that **require** a tenant parameter (no unscoped `findById` for tenant data).
- A Hibernate filter or a request-scoped tenant context applied to queries automatically, with tests proving it can't be bypassed.
- **PostgreSQL row-level security (RLS)** policies on tenant tables, with the tenant set per transaction (`SET LOCAL app.tenant_id = ...`) as a backstop.
- Separate schemas or databases for very large or regulated tenants.
- Automated cross-tenant tests for every endpoint.

## Implementation options

### In code with Spring Security

```java
@Configuration
@EnableMethodSecurity
class MethodSecurityConfig {}

@Component("refundPolicy")
class RefundPolicy {
    private final PaymentRepository payments;
    RefundPolicy(PaymentRepository payments) { this.payments = payments; }

    public boolean canRefund(Authentication auth, String paymentId, long amountMinor) {
        Jwt jwt = (Jwt) auth.getPrincipal();
        if (!hasAuthority(auth, "SCOPE_refunds:create")) return false;
        return payments.findByIdAndMerchantId(paymentId, jwt.getClaimAsString("merchant_id"))
                .filter(p -> p.isRefundable(amountMinor))
                .filter(p -> amountMinor <= 100_000 || recentMfa(jwt, Duration.ofMinutes(5)))
                .isPresent();
    }
    // helpers omitted
}

@Service
class RefundService {
    @PreAuthorize("@refundPolicy.canRefund(authentication, #paymentId, #amountMinor)")
    @Transactional
    public Refund refund(String paymentId, long amountMinor) { ... }
}
```

- Keep policies in dedicated, unit-tested beans rather than long SpEL strings.
- Method security is proxy-based (see [AOP and Proxies](../03-spring-boot/aop-proxies.md)).
- The policy check and the business operation should use consistent data: the refundable amount must be re-checked inside the transaction with a conditional update, because a policy check outside it is subject to races.

### Externalised policy engines

| Engine | Model | Notes |
|---|---|---|
| **Open Policy Agent (OPA)** | ABAC with the Rego language | Sidecar or library. Common for Kubernetes admission and API authorization |
| **Cedar** (AWS, open source) | ABAC/RBAC policy language, analysable | Amazon Verified Permissions uses it |
| **OpenFGA / SpiceDB** | ReBAC (Zanzibar-style) | Relationship tuples plus check APIs |
| Keycloak authorization services | Policies tied to the IdP | |

Benefits: policies are consistent across services and languages, auditable, and changeable without redeploying. Costs: another dependency on the request path (latency, availability, so cache decisions and deploy close to services), keeping attributes or relationships in sync, and the learning curve.

Architecture terms (XACML vocabulary): the **PEP** (policy enforcement point, your service) asks the **PDP** (policy decision point, the engine), which uses a **PIP** (policy information point) for attributes. The **PAP** (administration point) manages policies.

## Designing roles for a payments platform

| Role | Permissions | Notes |
|---|---|---|
| `MERCHANT_OWNER` | Everything for the merchant, including user management and payout account changes | Step-up MFA for sensitive actions |
| `MERCHANT_ADMIN` | Payments, refunds, settings | |
| `MERCHANT_FINANCE` | View payments, settlements, reports, initiate payouts (approval required) | |
| `MERCHANT_SUPPORT` | View payments, issue small refunds | Amount limit attribute |
| `MERCHANT_VIEWER` | Read-only | |
| `PLATFORM_SUPPORT` (internal) | Read across merchants with **justification and audit**, masked data | Break-glass for elevated access, time-limited |

Principles:

- **Least privilege** and default deny.
- **Separation of duties** for money movement: maker-checker (one user creates a payout, another approves it).
- **Time-bound elevated access** for internal staff (just-in-time access), always audited.
- **Scopes for API clients** mirror roles for humans (`payments:read`, `refunds:create`, `payouts:write`).
- Review role assignments periodically.

## Real-world backend examples

- **Merchant API:** scopes in tokens for capabilities, merchant id claim for tenancy, enforced in repository queries, PostgreSQL RLS as a backstop.
- **Refund policy:** RBAC role + ownership + refundable amount + amount threshold requiring recent MFA, evaluated in a policy bean and re-checked atomically in the update.
- **Internal support tool:** ABAC with a justification ticket id required, data masked by default, every access logged and reviewed.
- **Partner aggregator access** (a platform acting for many merchants): ReBAC relationships (`partner manages merchant`) in OpenFGA.

## Failure scenarios and edge cases

| Scenario | Risk | Mitigation |
|---|---|---|
| Tenant id taken from the request | Cross-tenant data access | Derive from the authenticated identity |
| Role checks only | BOLA | Ownership checks in queries |
| Role explosion | Unmanageable, error-prone permissions | Roles for capabilities, attributes for context |
| Policy engine unavailable | Requests blocked (fail closed) or open | Local caching, replicas, decide fail-closed for writes |
| Authorization checked, then state changes before the write | Race (for example a double refund) | Recheck within the transaction with conditional updates |
| Internal staff over-privileged | Insider abuse | JIT access, masking, auditing |

## Common mistakes and misconceptions

- **"RBAC is enough."** Not without ownership and context checks.
- **"ABAC replaces RBAC."** They combine.
- **Checking permissions in the UI only.**
- **Hiding endpoints instead of authorising them.**
- **Granting broad internal access "temporarily".**

## Interview questions

<details>
<summary>1. RBAC vs ABAC?</summary>

RBAC grants permissions through roles assigned to users. It's simple and easy to audit, but can't express context like ownership, amounts or time without inventing many roles (role explosion). ABAC evaluates policies over attributes of the subject, resource, action and environment, which is expressive enough for fine-grained, context-aware rules but harder to audit, test and run efficiently. Most systems combine roles for capabilities with attribute and ownership checks.
</details>

<details>
<summary>2. How do you enforce tenant isolation in a multi-tenant API?</summary>

Derive the tenant from the authenticated identity (a token claim), never from client-controlled input. Scope every query by tenant (repository methods that require it, or automatic filters), return 404 for resources of other tenants, add database-level backstops such as row-level security, and test cross-tenant access systematically for every endpoint.
</details>

<details>
<summary>3. What is ReBAC and when would you use it?</summary>

Relationship-based access control derives permissions from relationships between subjects and objects in a graph (membership, ownership, sharing, hierarchy), as in Google's Zanzibar. It suits systems with organisations, teams, nested resources and delegated or shared access, where roles and attributes become awkward. OpenFGA and SpiceDB are common implementations.
</details>

<details>
<summary>4. What are the trade-offs of an external policy engine?</summary>

Pros: consistent, auditable policies across services and languages, changeable without redeploys, testable in isolation. Cons: a new dependency on the request path (latency and availability), keeping attributes or relationships synchronised, a policy language to learn, and the risk of decisions based on stale data. Caching and co-locating the decision point mitigate latency.
</details>

<details>
<summary>5. How would you implement maker-checker for payouts?</summary>

Model payouts with states (`PENDING_APPROVAL` → `APPROVED` → `SUBMITTED`). Creating requires a payout-create permission. Approving requires a different permission and a policy that the approver isn't the creator, enforced in the transition with a conditional update (`WHERE status = 'PENDING_APPROVAL' AND created_by <> :approver`), plus MFA step-up for approval and full audit logs.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Support agents may view payments only for merchants in their region and issue refunds only below ₹10,000; above that needs a supervisor.</summary>

Roles alone can't express this cleanly. Use RBAC for the coarse permission (`support_agent` may `payments:read`, `refunds:create`) and ABAC rules for the conditions: `merchant.region == agent.region` and `refund.amount < 10000` (else require `supervisor`). Implement with a policy engine or a central authorization service, evaluate in the service layer with the loaded resource, scope list queries by region, and log every decision for audit.
</details>

<details>
<summary>Scenario B: The system has 300 roles like `refund_approver_north_upi_lt_5k`, and nobody knows who can do what.</summary>

Role explosion from encoding attributes in role names. Collapse roles back to job functions and move the variable parts (region, method, amount limit) into attributes evaluated by policies. Add access reviews, remove unused roles based on usage logs, and make policies testable as code.
</details>

## What an SDE-2 should know

- RBAC, ABAC and ReBAC, their trade-offs, and how to combine them.
- Tenant isolation as a non-negotiable rule, with defence in depth.
- Implementing policies in Spring (policy beans, method security) and when to externalise.
- Least privilege, separation of duties, just-in-time access, audit.

## Quick revision summary

- RBAC: roles → permissions. Simple, coarse, role explosion risk.
- ABAC: policies over subject, resource, action, environment attributes. Fine-grained, harder to audit.
- ReBAC: permissions from relationship graphs (Zanzibar, OpenFGA).
- Combine: roles for capabilities + ownership + attributes.
- Tenant from the token, enforced in every query. RLS as a backstop. 404 for foreign resources.
- Least privilege, maker-checker, JIT access, audit logs.

## Sources

- NIST, Role Based Access Control (RBAC) model and standard: https://csrc.nist.gov/projects/role-based-access-control
- NIST SP 800-162, Guide to Attribute Based Access Control (ABAC): https://csrc.nist.gov/pubs/sp/800/162/upd2/final
- Pang et al., "Zanzibar: Google's Consistent, Global Authorization System" (USENIX ATC 2019): https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/
- OWASP Authorization Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- OWASP Multi-Tenant Security Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html
- Open Policy Agent documentation: https://www.openpolicyagent.org/docs/latest/
- Cedar policy language: https://www.cedarpolicy.com/
- OpenFGA documentation: https://openfga.dev/docs
- PostgreSQL documentation, Row security policies: https://www.postgresql.org/docs/current/ddl-rowsecurity.html
- Spring Security reference, Method security: https://docs.spring.io/spring-security/reference/servlet/authorization/method-security.html
