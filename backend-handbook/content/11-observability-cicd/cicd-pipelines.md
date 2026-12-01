# CI/CD Pipelines

**Priority: Should know.** SDE-2 engineers are expected to own their service's path to production: what the pipeline checks, how artifacts are built and promoted, how secrets and the supply chain are protected, and how the team measures delivery performance. Release strategies (canary, blue-green, feature flags, migrations) are in [Deployment Strategies, Rollbacks and Release Safety](deployment-strategies.md).

## What it is

| Term | Meaning |
|---|---|
| **Continuous integration (CI)** | Everyone merges small changes to the main branch frequently (at least daily). Each merge is built and tested automatically, so integration problems are found within minutes |
| **Continuous delivery** | Every change that passes the pipeline is **releasable**. Deploying to production is a business decision, often one click or an approval |
| **Continuous deployment** | Every change that passes the pipeline is deployed to production automatically, without a manual step |

CI is a practice, not a tool. A Jenkins server running nightly builds of long-lived branches isn't CI.

## Why it matters

- Small, frequent changes are easier to review, test, deploy and roll back than large batches.
- Automated gates catch regressions, vulnerabilities and config errors before production.
- A repeatable pipeline is an audit trail. In regulated fintech (RBI, PCI DSS), being able to show who changed what, who approved it, and which tests ran is part of compliance.

## Pipeline stages

```mermaid
flowchart LR
  PR[Pull request] --> B[Build + unit tests]
  B --> SA[Static analysis, lint, SAST, dependency scan]
  SA --> IT[Integration + contract tests]
  IT --> M[Merge to main]
  M --> IMG[Build image once, SBOM, scan, sign]
  IMG --> REG[(Registry: immutable tag / digest)]
  REG --> STG[Deploy to staging]
  STG --> SM[Smoke + E2E + perf checks]
  SM --> APR{Approval / policy}
  APR --> PROD[Progressive deploy to prod]
  PROD --> VER[Automated verification on metrics]
```

| Stage | Typical tools | Notes |
|---|---|---|
| Build and unit tests | Maven/Gradle, JUnit 5, Mockito | Fast (minutes). Fail the build on test failures and compiler warnings you care about |
| Code quality | Checkstyle/Spotless, SpotBugs, Error Prone, SonarQube | Enforce on new code. Don't block on legacy debt |
| **SAST** (static security analysis) | Semgrep, CodeQL, SonarQube | Injection, unsafe deserialization, hardcoded secrets |
| **SCA** (dependency vulnerabilities) | OWASP Dependency-Check, Snyk, Dependabot, Renovate, GitHub Advanced Security | Log4Shell-type risks. Fail on critical CVEs with a known fix |
| Secret scanning | gitleaks, GitHub secret scanning | Run as pre-commit and in CI |
| Integration tests | Testcontainers (Postgres, Kafka, Redis) | See [Integration Testing with Testcontainers](../09-testing-performance/integration-testcontainers.md) |
| Contract tests | Pact, Spring Cloud Contract | Can-I-deploy checks against consumer contracts. See [Contract Testing](../09-testing-performance/contract-testing.md) |
| Container build | Dockerfile multi-stage, Jib, Cloud Native Buildpacks (`spring-boot:build-image`) | See [Docker](../10-docker-kubernetes/docker.md) |
| Image scan | Trivy, Grype, registry scanning | OS packages and JARs inside the image |
| SBOM and signing | Syft/CycloneDX, cosign (Sigstore), provenance attestations | Admission policy can verify signatures before running |
| Deploy | Helm, Kustomize, Argo CD, Flux, Spinnaker | GitOps preferred on Kubernetes |
| Post-deploy verification | Smoke tests, synthetic checks, canary analysis | See [Deployment Strategies](deployment-strategies.md) |

### Test pyramid in the pipeline

Order by speed and cost so failures are found early: unit tests and static checks on every commit (under 10 minutes total is a good target), integration and contract tests on every PR or merge, end-to-end and performance tests on staging or nightly. Long-running suites that block every merge get skipped or ignored. See [Test Strategy, JUnit 5 and Mockito](../09-testing-performance/test-strategy-junit-mockito.md).

## Key principles

### Build once, deploy many

Build the artifact (JAR and container image) **once**, on the main branch, and promote the **same image digest** through staging and production. Environment differences come from configuration (ConfigMaps, Secrets, Helm values), not from rebuilding.

- Reference images by **digest** (`payments@sha256:...`) or immutable tags (`1.42.0-<git-sha>`), never `latest`.
- Rebuilding per environment means production runs an artifact that was never tested.

### Pipeline as code

The pipeline definition lives in the repo (`.github/workflows/*.yml`, `Jenkinsfile`, `.gitlab-ci.yml`), is reviewed like code and versioned with it.

```yaml
# .github/workflows/ci.yml
name: ci
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read          # least privilege by default
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: '21', cache: maven }
      - run: ./mvnw -B verify          # unit + integration tests (Testcontainers needs Docker, available on ubuntu runners)
      - uses: actions/upload-artifact@v4
        if: failure()
        with: { name: test-reports, path: target/surefire-reports }

  image:
    needs: build
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write                  # OIDC token to assume a cloud role, no stored keys
      packages: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: '21', cache: maven }
      - run: ./mvnw -B -DskipTests spring-boot:build-image -Dspring-boot.build-image.imageName=ghcr.io/acme/payments:${{ github.sha }}
      - run: docker push ghcr.io/acme/payments:${{ github.sha }}
      # then: trivy scan, syft SBOM, cosign sign, update GitOps repo with the new digest
```

Pin third-party actions to a commit SHA in security-sensitive pipelines (tags can be moved), as the 2025 `tj-actions/changed-files` compromise showed (**Verify** details).

### Branching strategy

| Strategy | How | Fits |
|---|---|---|
| **Trunk-based development** | Short-lived branches (hours to a day or two) merged to `main`. Unfinished work hidden behind feature flags | CI/CD, frequent deploys. The DORA research associates it with higher delivery performance |
| GitFlow | Long-lived `develop`, `release/*`, `hotfix/*` branches | Versioned products with scheduled releases. Slower, merge-heavy |
| Release branches from trunk | Trunk-based, plus a cut branch per release for patches | Mobile apps, on-premise products |

Branch protection: required reviews, required status checks, no direct pushes to `main`, signed commits where required.

### Secrets in CI

- No long-lived cloud keys in CI variables. Use **OIDC federation** (GitHub Actions, GitLab) to get short-lived credentials for a narrowly scoped role.
- Limit which branches and environments can access production secrets (GitHub environments with required reviewers).
- Mask secrets in logs and never echo them. Forked PRs shouldn't get secrets (`pull_request_target` is a known footgun).
- The pipeline itself is a high-value target: it can deploy to production. Treat runner hosts, plugins and third-party actions as part of your attack surface.

### Supply chain security

**SLSA** (Supply-chain Levels for Software Artifacts) defines levels of build integrity: scripted builds, provenance generated by a hosted build service, hardened isolated builds. Practical steps:

- Generate an **SBOM** for each image.
- **Sign images** (cosign) and produce provenance attestations; verify them at admission (Kyverno, Sigstore policy-controller, cloud binary authorization).
- Use a dependency proxy (Nexus, Artifactory) and lock files; watch for dependency confusion and typosquatting.
- Keep base images minimal and patched; rebuild regularly even without code changes.

### Database migrations in the pipeline

- Migrations are versioned files (Flyway `V42__add_payment_status.sql`, Liquibase changesets) in the same repo and reviewed with the code.
- Running at app startup (Spring Boot runs Flyway automatically) is simple, but with many replicas they race for the migration lock and slow startup, and a long migration can fail probes. Many teams run migrations as a **separate pipeline step or Kubernetes Job** before rolling out the app.
- Migrations must be **backward compatible** with the currently running version (expand/contract). See [Deployment Strategies](deployment-strategies.md#database-migrations-expand-and-contract).

### GitOps

In **GitOps** (Argo CD, Flux), a Git repository holds the desired state of each environment (Helm values or manifests with image digests). A controller in the cluster continuously reconciles the cluster to match Git.

| Push-based CD (pipeline runs `kubectl`/`helm`) | GitOps (pull-based) |
|---|---|
| Pipeline needs cluster credentials | Cluster pulls; no external credentials into the cluster |
| Drift from manual changes goes unnoticed | Drift detected and reverted |
| Rollback = rerun old pipeline | Rollback = `git revert` |
| Simpler to start | Audit trail in Git history, but promotion flows need design |

## Measuring delivery: DORA metrics

The DORA (DevOps Research and Assessment) research identifies metrics that predict software delivery performance:

| Metric | Measures |
|---|---|
| **Deployment frequency** | How often you deploy to production |
| **Lead time for changes** | Commit to running in production |
| **Change failure rate** | Percentage of deployments causing a failure needing remediation |
| **Time to restore service** (renamed "failed deployment recovery time" in recent reports) | How fast you recover from a failed change |

Recent reports also add **rework rate** (**Verify**). The key finding: speed and stability aren't trade-offs; top performers do both, through small batches, automation and fast feedback.

## Failure scenarios

| Failure | Impact | Mitigation |
|---|---|---|
| Flaky tests | Team learns to rerun and ignore failures; real regressions slip through | Track flakiness, quarantine with an owner and deadline, fix root causes (time, ordering, shared state, async waits) |
| Slow pipeline (45+ minutes) | Large batches, fewer merges, context switching | Parallelize, cache dependencies and layers, split suites, run heavy tests post-merge |
| Compromised dependency or action | Malicious code in production | Pin by SHA, SCA, signing and provenance, least-privilege tokens |
| Leaked CI secret | Cloud account compromise | OIDC short-lived credentials, environment protection, secret scanning |
| Different artifact in prod than tested | Untested code in production | Build once, promote by digest |
| Migration not backward compatible | Old pods fail during rollout; rollback impossible | Expand/contract, migration review checklist |

## Trade-offs

| Decision | Options |
|---|---|
| Continuous delivery vs deployment | Human approval (control, compliance comfort) vs fully automated (speed, needs strong automated verification) |
| Migrations at startup vs separate job | Simplicity vs control, no lock races, safer rollouts |
| Push CD vs GitOps | Simpler vs drift control, auditability, no cluster credentials in CI |
| Monorepo vs polyrepo pipelines | Atomic cross-service changes and shared tooling vs independent, simpler per-service pipelines |
| Strict gates (block on any CVE) vs risk-based | Safety vs constant blocking on unfixable or irrelevant findings |

## Common mistakes and misconceptions

- **"We use Jenkins, so we do CI."** CI means merging small changes to trunk often with fast automated feedback.
- **Rebuilding per environment.**
- **Using `latest` tags.**
- **Long-lived feature branches** with painful merges.
- **Static cloud keys in CI variables.**
- **Ignoring flaky tests.**
- **Treating the pipeline as less critical than production.** It can deploy to production.

## Interview questions

<details>
<summary>1. Continuous integration vs continuous delivery vs continuous deployment?</summary>

CI: developers integrate small changes into the main branch frequently, each change automatically built and tested. Continuous delivery: every passing change is kept releasable and can be deployed to production at any time, with a manual decision. Continuous deployment: every passing change is deployed to production automatically.
</details>

<details>
<summary>2. What stages would you put in a pipeline for a Spring Boot payments service?</summary>

Build and unit tests, formatting and static analysis, SAST, dependency and secret scanning, integration tests with Testcontainers, contract tests, then on main: build the image once, scan it, generate an SBOM, sign it, push by digest, deploy to staging via GitOps, run smoke and E2E tests, require approval (for compliance), deploy to production progressively with automated metric checks and rollback.
</details>

<details>
<summary>3. What does "build once, deploy many" mean and why does it matter?</summary>

The same artifact (image digest) built from a commit is promoted unchanged through all environments, with only configuration differing. It guarantees production runs exactly what was tested and makes rollbacks a matter of redeploying a known digest.
</details>

<details>
<summary>4. How do you keep CI secrets safe?</summary>

Use OIDC federation for short-lived cloud credentials scoped to specific repos, branches and environments, protect production environments with required reviewers, don't expose secrets to forked PRs, mask logs, pin third-party actions by SHA, scan for committed secrets, and give each job minimal permissions.
</details>

<details>
<summary>5. What are the DORA metrics?</summary>

Deployment frequency, lead time for changes, change failure rate and time to restore service (failed deployment recovery time). They measure throughput and stability; the research shows high performers are better at both.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The pipeline takes 50 minutes and developers batch a week of changes per merge.</summary>

Profile the pipeline. Cache Maven dependencies and Docker layers, parallelize test modules, reuse Testcontainers within a run, split slow E2E suites to post-merge or nightly with clear ownership, remove redundant steps, and use incremental builds in monorepos. Target under 10–15 minutes for PR feedback, then push for trunk-based development with feature flags so changes stay small.
</details>

<details>
<summary>Scenario B: A critical CVE is published in a library used by 30 services.</summary>

SCA tooling and SBOMs identify affected services and versions quickly. Bump the dependency centrally (a BOM or parent POM, Renovate PRs across repos), run pipelines, and deploy through the normal path with priority. If a fix isn't available, apply mitigations (configuration, WAF rules, disabling the vulnerable feature). Afterwards, check time to patch as a metric. This is why regular, automated dependency updates matter: services far behind are hardest to patch.
</details>

## What an SDE-2 should know

- CI vs continuous delivery vs deployment.
- Standard pipeline stages and the tools for each, including security scanning.
- Build once and promote by digest, pipeline as code, trunk-based development.
- CI secrets via OIDC, supply-chain basics (SBOM, signing, pinning).
- Migrations in the pipeline, GitOps, DORA metrics.

## Quick revision summary

- CI = small, frequent merges with fast automated tests. CD = always releasable. Continuous deployment = auto to prod.
- Stages: build/test → static + SAST + SCA + secrets → integration + contract → image (once) → scan, SBOM, sign → staging → verify → prod progressively.
- Same digest everywhere. No `latest`.
- OIDC instead of static keys. Pin actions by SHA.
- Migrations: versioned, backward compatible, often a separate job.
- GitOps: Git is desired state, controller reconciles, rollback = revert.
- DORA: frequency, lead time, change failure rate, recovery time.

## Sources

- Martin Fowler, Continuous Integration: https://martinfowler.com/articles/continuousIntegration.html
- Martin Fowler, Continuous Delivery: https://martinfowler.com/bliki/ContinuousDelivery.html
- DORA research: https://dora.dev/
- Trunk-based development: https://trunkbaseddevelopment.com/
- GitHub Docs, Security hardening for GitHub Actions: https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions
- GitHub Docs, OpenID Connect in GitHub Actions: https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect
- SLSA framework: https://slsa.dev/
- Sigstore cosign: https://docs.sigstore.dev/
- OpenGitOps principles: https://opengitops.dev/
- Argo CD documentation: https://argo-cd.readthedocs.io/
- Flyway documentation: https://documentation.red-gate.com/flyway
- Spring Boot reference, Database initialization (Flyway/Liquibase): https://docs.spring.io/spring-boot/how-to/data-initialization.html
