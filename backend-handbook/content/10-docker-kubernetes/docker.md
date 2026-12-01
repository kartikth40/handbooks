# Docker: Images, Layers, Networking, Volumes, Compose

**Priority: Should know.** Expect questions on how image layers and build caching work, how to write a good Dockerfile for a Spring Boot service (multi-stage, layered JARs, non-root, small base image, PID 1 signal handling), Docker networking and volumes, and Docker Compose for local development. Kernel-level mechanics are in [Containers vs Virtual Machines](containers-vs-vms.md).

## Images and layers

- An **image** is an ordered stack of read-only **layers** plus metadata (entrypoint, environment, exposed ports, user). Each layer records filesystem changes.
- Instructions that change the filesystem (`RUN`, `COPY`, `ADD`) create layers. Others (`ENV`, `EXPOSE`, `ENTRYPOINT`, `USER`) add metadata.
- Layers are **content-addressed** (SHA-256 digests) and **shared**: ten images on the same base share its layers on disk and in registries.
- **Tags** (`payments:1.4.2`, `latest`) are mutable pointers. **Digests** (`payments@sha256:...`) are immutable. Deploy by digest (or immutable tags) for reproducibility.

### Build cache

Docker (BuildKit) caches each step. **A layer is rebuilt when its instruction or inputs change, and every layer after it is rebuilt too.** Order instructions from least to most frequently changing:

```dockerfile
# Bad: any source change invalidates the dependency download
COPY . .
RUN ./mvnw package

# Good: dependencies cached until pom.xml changes
COPY pom.xml mvnw ./
COPY .mvn .mvn
RUN ./mvnw -q dependency:go-offline
COPY src src
RUN ./mvnw -q package -DskipTests
```

BuildKit also supports **cache mounts** (`RUN --mount=type=cache,target=/root/.m2 ./mvnw package`) so the Maven or Gradle cache persists between builds without bloating the image, and **secret mounts** (`--mount=type=secret`) to use credentials during builds without baking them into layers.

## A production Dockerfile for Spring Boot

```dockerfile
# syntax=docker/dockerfile:1

# ---- build stage: full JDK and build tools ----
FROM eclipse-temurin:21-jdk AS build
WORKDIR /workspace
COPY mvnw pom.xml ./
COPY .mvn .mvn
RUN --mount=type=cache,target=/root/.m2 ./mvnw -q dependency:go-offline
COPY src src
RUN --mount=type=cache,target=/root/.m2 ./mvnw -q package -DskipTests
# Extract Spring Boot layers (dependencies, loader, snapshot deps, application)
RUN java -Djarmode=tools -jar target/*.jar extract --layers --launcher --destination extracted

# ---- runtime stage: JRE only, non-root ----
FROM eclipse-temurin:21-jre
RUN useradd --system --uid 10001 app
WORKDIR /app
COPY --from=build /workspace/extracted/dependencies/ ./
COPY --from=build /workspace/extracted/spring-boot-loader/ ./
COPY --from=build /workspace/extracted/snapshot-dependencies/ ./
COPY --from=build /workspace/extracted/application/ ./
USER 10001
EXPOSE 8080
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=70 -XX:+ExitOnOutOfMemoryError"
# Exec form: the JVM is PID 1 and receives SIGTERM directly
ENTRYPOINT ["java", "org.springframework.boot.loader.launch.JarLauncher"]
```

Why each part matters:

| Practice | Reason |
|---|---|
| **Multi-stage build** | The final image contains only the JRE and the app, not the JDK, Maven or sources. Smaller and fewer vulnerabilities |
| **Spring Boot layered JAR** | Dependencies (which rarely change) are separate layers from application classes (which change every build), so pushes and pulls transfer only the small application layer. The `-Djarmode=tools extract` command is Boot 3.3+. Older versions use `-Djarmode=layertools extract`. **Verify** for your version |
| **Small base image** | JRE images, or distroless (`gcr.io/distroless/java21-debian12`) with no shell or package manager, reduce attack surface. Alpine with musl needs JDK builds for musl and has caveats |
| **Non-root user** | Limits damage if the process is compromised. Kubernetes can enforce `runAsNonRoot` |
| **Exec-form `ENTRYPOINT`** | `["java", ...]` makes the JVM PID 1 so it receives **SIGTERM** on `docker stop` or pod termination and can shut down gracefully. Shell form (`ENTRYPOINT java -jar app.jar`) runs under `/bin/sh -c`, which may not forward signals, so the container is killed after the grace period |
| **JVM flags via `JAVA_TOOL_OPTIONS`** | Container-aware heap sizing (see [Containers vs VMs](containers-vs-vms.md)). `ExitOnOutOfMemoryError` lets the orchestrator restart a broken JVM instead of leaving it half-alive |
| **`.dockerignore`** | Excludes `target/`, `.git`, local configs and secrets from the build context (faster builds, no leaked files) |
| No secrets in images | Layers are readable by anyone who can pull the image. Even a deleted file remains in an earlier layer |

### Alternatives to Dockerfiles

- **Cloud Native Buildpacks** via Spring Boot (`./mvnw spring-boot:build-image`, `./gradlew bootBuildImage`): builds optimised, layered OCI images without a Dockerfile, with JVM memory calculation built in.
- **Jib** (Google): builds layered images directly from Maven or Gradle without a Docker daemon.

Both produce reproducible, layered images and are good defaults for JVM services.

## Container lifecycle and signals

- `docker stop` sends **SIGTERM**, waits (10 s by default), then **SIGKILL**. Kubernetes does the same with `terminationGracePeriodSeconds` (30 s by default).
- Spring Boot handles SIGTERM by closing the context: graceful web server shutdown (default from Boot 3.4), stopping Kafka listeners, flushing producers.
- If your process isn't PID 1 (shell wrapper scripts), use `exec java ...` in the script, or an init like **tini** (`docker run --init`), which forwards signals and reaps zombie processes.
- Restart policies (`--restart unless-stopped`) are for standalone Docker. In Kubernetes, the kubelet restarts containers.

## Networking

| Mode | Behaviour | Use |
|---|---|---|
| **Bridge** (default) | Containers get private IPs on a virtual bridge. Outbound via NAT. Inbound only through **published ports** (`-p 8080:8080`) | Default single-host networking |
| **User-defined bridge** | Like bridge, plus **built-in DNS**: containers resolve each other by name | Multi-container apps (Compose creates one automatically) |
| Host | Shares the host's network namespace. No isolation, no port mapping | Performance-sensitive or network tools (Linux only) |
| None | No network | Isolated batch jobs |
| Overlay | Multi-host networks (Swarm) | Rare outside Swarm |

Key points: `localhost` inside a container is the container itself, not the host or another container. Use service names on a user-defined network (`postgres:5432`). `-p 127.0.0.1:5432:5432` binds a published port only on the host's loopback interface. In Kubernetes, the networking model is different (every pod has its own routable IP, see [Kubernetes Architecture](k8s-architecture.md)).

## Storage: volumes, bind mounts, tmpfs

| Type | What | Use |
|---|---|---|
| **Named volume** | Managed by Docker under its data directory, survives container removal | Database data in local development |
| **Bind mount** | Mounts a host path into the container | Source code for live reload, local config files |
| tmpfs | In-memory filesystem | Temporary sensitive data, scratch space |

The container's writable layer is ephemeral and slow (copy-on-write). Write logs to stdout/stderr (collected by the runtime), not files inside the container.

## Docker Compose for local development

```yaml
# compose.yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB: payments
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
    ports: ["5432:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d payments"]
      interval: 5s
      retries: 10

  kafka:
    image: apache/kafka:3.8.0           # KRaft single-node image
    ports: ["9092:9092"]

  redis:
    image: redis:7-alpine
    ports: ["6379:6379"]

  payments:
    build: .
    environment:
      SPRING_DATASOURCE_URL: jdbc:postgresql://postgres:5432/payments
      SPRING_DATASOURCE_USERNAME: app
      SPRING_DATASOURCE_PASSWORD: app
      SPRING_KAFKA_BOOTSTRAP_SERVERS: kafka:9092
      SPRING_DATA_REDIS_HOST: redis
    ports: ["8080:8080"]
    depends_on:
      postgres:
        condition: service_healthy      # wait for the health check, not just container start
      kafka:
        condition: service_started
      redis:
        condition: service_started

volumes:
  pgdata:
```

Notes:

- Compose creates a user-defined network, so services reach each other by name.
- `depends_on` alone only orders container **start**. Use `condition: service_healthy` with health checks to wait for readiness, and still make the application retry connections.
- Kafka configuration in containers needs correct **advertised listeners** for clients inside and outside the Compose network. The single-node `apache/kafka` image's defaults work for host access, while access from other containers may need explicit listener configuration. **Verify** with the image documentation.
- **Spring Boot Docker Compose support** (`spring-boot-docker-compose`, Boot 3.1+) starts `compose.yaml` services on application startup in development and wires connection details automatically.
- Compose is for **local development and CI**, not production orchestration.

## Image security

- Scan images in CI (Trivy, Grype, Docker Scout, registry scanners) and fail builds on critical vulnerabilities with fixes available.
- Rebuild regularly to pick up base image patches. Pin base images by digest with automated updates (Dependabot, Renovate).
- Sign images (Sigstore cosign) and verify signatures at deploy time (admission policies).
- Generate SBOMs (software bills of materials) for supply-chain visibility.
- Run as non-root, with a read-only root filesystem and dropped capabilities (enforced in Kubernetes via the security context).

## Real-world backend examples

- **Payment service image:** buildpacks or a multi-stage Dockerfile with layered JARs, about 200 MB, rebuilt nightly, scanned and signed, deployed by digest.
- **Local environment:** Compose with PostgreSQL, Kafka, Redis and WireMock for PSP stubs. Spring Boot's Compose support starts it with the app.
- **Graceful shutdown bug:** a shell-form entrypoint caused SIGTERM to be ignored, so pods were SIGKILLed after 30 s, Kafka offsets weren't committed, and every deploy caused duplicate processing. Fixed with exec form.

## Common mistakes and misconceptions

- **Copying source before dependencies**, destroying cache efficiency.
- **Single-stage images with JDK, Maven and sources.**
- **Running as root.**
- **Shell-form entrypoints** swallowing signals.
- **`latest` tags in deployments.**
- **Secrets in `ENV` or copied files.**
- **`depends_on` assumed to mean "ready".**
- **Using `localhost` to reach another container.**

## Interview questions

<details>
<summary>1. How do Docker image layers and caching work?</summary>

Each filesystem-changing instruction creates an immutable, content-addressed layer, and the image is a stack of them. Builds reuse a cached layer when the instruction and its inputs are unchanged, but once a layer changes, all subsequent layers are rebuilt. So you order Dockerfiles from rarely changing (base image, dependencies) to frequently changing (application code), and shared base layers are stored and transferred once.
</details>

<details>
<summary>2. How would you containerise a Spring Boot application well?</summary>

Use a multi-stage build (JDK and build tool in the build stage, JRE or distroless in the runtime stage), extract Spring Boot's layered JAR so dependencies and application classes are separate layers, run as a non-root user, use an exec-form entrypoint so the JVM receives SIGTERM, set container-aware JVM memory flags, add a `.dockerignore`, and keep secrets out of the image. Alternatively use buildpacks or Jib. Scan, sign and deploy images by digest.
</details>

<details>
<summary>3. Why does the ENTRYPOINT form matter?</summary>

With exec form (`["java", ...]`) the JVM runs as PID 1 and receives SIGTERM directly when the container is stopped, so Spring can shut down gracefully. With shell form, `/bin/sh -c` is PID 1 and may not forward signals, so the application never sees SIGTERM and is SIGKILLed after the timeout, losing in-flight work.
</details>

<details>
<summary>4. Volumes vs bind mounts?</summary>

Named volumes are managed by Docker, independent of the host's directory layout, and persist beyond containers, which suits data such as local databases. Bind mounts map a specific host path into the container, which suits source code or config during development but ties the container to the host's filesystem. The container's own writable layer is ephemeral and shouldn't hold important data.
</details>

<details>
<summary>5. How do containers communicate in Docker Compose?</summary>

Compose places services on a user-defined bridge network with built-in DNS, so containers reach each other by service name and container port (`postgres:5432`). Published ports (`ports:`) are only needed for access from the host. `localhost` inside a container refers to that container itself.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The service image is 1.2 GB and every CI build re-uploads most of it.</summary>

Likely a single-stage build with the JDK, Maven cache and sources in the final image, and the fat JAR as one layer that changes on every commit. Use a multi-stage build with a slim JRE (or distroless) runtime image, Spring Boot layered JARs so dependencies sit in their own cached layer, a `.dockerignore`, and BuildKit cache mounts for Maven. Typical result: 200–300 MB, with only a few MB changing per build.
</details>

<details>
<summary>Scenario B: Containers take the full 30 seconds to stop on every deploy and in-flight requests are cut off.</summary>

The JVM isn't receiving SIGTERM. A shell-form `ENTRYPOINT java -jar app.jar` runs under `/bin/sh -c`, which becomes PID 1 and doesn't forward signals, so the process is killed with SIGKILL after the grace period. Use exec form (`ENTRYPOINT ["java", "-jar", "app.jar"]`) or `exec` in scripts, or an init like tini, then enable graceful shutdown in Spring Boot.
</details>

## What an SDE-2 should know

- Image layers, digests vs tags, and cache-friendly Dockerfile ordering.
- A production Dockerfile for Spring Boot: multi-stage, layered JAR, non-root, exec entrypoint, JVM flags. Buildpacks and Jib as alternatives.
- Signals and graceful shutdown in containers.
- Networking modes and service discovery by name, plus volumes vs bind mounts.
- Compose for local environments, health-based `depends_on`, and image security practices.

## Quick revision summary

- Image = stack of content-addressed layers. Changing a layer rebuilds everything after it. Deploy by digest.
- Multi-stage + layered Boot JAR + JRE/distroless + non-root + exec-form entrypoint + `MaxRAMPercentage`.
- SIGTERM → graceful shutdown → SIGKILL after the timeout (10 s Docker, 30 s Kubernetes).
- User-defined networks give DNS by service name. `localhost` = this container.
- Volumes for data. Logs to stdout.
- Compose: `depends_on` + `service_healthy` for local dev. Not production.
- Scan, sign, SBOM, rebuild regularly. No secrets in layers.

## Sources

- Docker documentation, Build cache: https://docs.docker.com/build/cache/
- Docker documentation, Multi-stage builds: https://docs.docker.com/build/building/multi-stage/
- Docker documentation, Dockerfile reference (ENTRYPOINT exec vs shell form): https://docs.docker.com/reference/dockerfile/#entrypoint
- Docker documentation, Networking overview: https://docs.docker.com/engine/network/
- Docker documentation, Volumes: https://docs.docker.com/engine/storage/volumes/
- Docker Compose specification (`depends_on` conditions): https://docs.docker.com/reference/compose-file/services/#depends_on
- Spring Boot reference, Efficient container images (layering): https://docs.spring.io/spring-boot/reference/packaging/container-images/efficient-images.html
- Spring Boot reference, Docker Compose support: https://docs.spring.io/spring-boot/reference/features/dev-services.html#features.dev-services.docker-compose
- Spring Boot Maven plugin, Packaging OCI images (buildpacks): https://docs.spring.io/spring-boot/maven-plugin/build-image.html
- Jib: https://github.com/GoogleContainerTools/jib
- tini: https://github.com/krallin/tini
