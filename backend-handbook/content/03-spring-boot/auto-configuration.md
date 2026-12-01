# Auto-Configuration and Startup Internals

**Priority: Must know.** "How does Spring Boot know to create a `DataSource` when I add a dependency?" is a standard question. You should explain `@SpringBootApplication`, how auto-configuration classes are discovered and conditionally applied, how to override or debug them, how externalised configuration is resolved, and what happens during `SpringApplication.run`. Container fundamentals are in [IoC, DI and Bean Lifecycle](ioc-di-beans.md).

## What it is and why it exists

Plain Spring requires you to declare infrastructure beans yourself: data source, transaction manager, `ObjectMapper`, web server, message converters. **Auto-configuration** provides opinionated defaults for those beans **based on what's on the classpath, what beans you already defined, and your properties**, and backs off when you define your own.

Three ideas make Boot work:

1. **Starters:** dependency bundles (`spring-boot-starter-web`, `-data-jpa`, `-security`) that put the right libraries on the classpath.
2. **Auto-configuration:** conditional `@Configuration` classes that react to that classpath.
3. **Externalised configuration:** properties from many sources, bound to typed objects.

## @SpringBootApplication

```java
@SpringBootApplication
public class PaymentsApplication {
    public static void main(String[] args) {
        SpringApplication.run(PaymentsApplication.class, args);
    }
}
```

It combines:

| Annotation | Effect |
|---|---|
| `@SpringBootConfiguration` | A `@Configuration`. Marks the main configuration (used by tests to find it) |
| `@EnableAutoConfiguration` | Imports auto-configuration classes via `AutoConfigurationImportSelector` |
| `@ComponentScan` | Scans the package of this class **and its subpackages** |

Place the main class in the root package (`com.acme.payments`). Classes in sibling packages (`com.acme.common`) won't be scanned without extra configuration.

## How auto-configuration classes are found

Since **Spring Boot 2.7**, auto-configurations are listed in:

```
META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports
```

inside each JAR (one fully qualified class name per line). **Spring Boot 3.0 removed support for registering auto-configurations in `META-INF/spring.factories`** (it is still used for other extension points such as `ApplicationListener`s and `EnvironmentPostProcessor`s).

`AutoConfigurationImportSelector` (a `DeferredImportSelector`):

1. Loads all candidate class names from the `.imports` files on the classpath.
2. Removes exclusions (`@SpringBootApplication(exclude = ...)`, `spring.autoconfigure.exclude`).
3. Filters cheaply using precomputed metadata for `@ConditionalOnClass` (so it doesn't load classes that can't apply).
4. Sorts them according to `@AutoConfiguration(before/after)` and `@AutoConfigureOrder`.
5. Hands them to the container, **after** your own configuration is processed. Because user configuration is processed first, `@ConditionalOnMissingBean` can see your beans and back off.

## Conditions: the heart of auto-configuration

A simplified view of what a data source auto-configuration does:

```java
@AutoConfiguration(before = SqlInitializationAutoConfiguration.class)
@ConditionalOnClass({ DataSource.class, EmbeddedDatabaseType.class })
@EnableConfigurationProperties(DataSourceProperties.class)
public class DataSourceAutoConfiguration {

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnMissingBean(DataSource.class)            // back off if you defined one
    @ConditionalOnProperty(prefix = "spring.datasource", name = "url")   // illustrative
    static class PooledDataSourceConfiguration {
        @Bean
        HikariDataSource dataSource(DataSourceProperties props) {
            return props.initializeDataSourceBuilder().type(HikariDataSource.class).build();
        }
    }
}
```

(Simplified for illustration. The real class has more conditions and imports.)

| Condition | Applies when |
|---|---|
| `@ConditionalOnClass` / `@ConditionalOnMissingClass` | A class is (not) on the classpath |
| `@ConditionalOnBean` / `@ConditionalOnMissingBean` | A bean of a type or name does (not) exist **at that point in processing** |
| `@ConditionalOnProperty` | A property has a value (`havingValue`, `matchIfMissing`) |
| `@ConditionalOnWebApplication` / `@ConditionalOnNotWebApplication` | Servlet or reactive web app (or not) |
| `@ConditionalOnResource` | A resource exists |
| `@ConditionalOnSingleCandidate` | Exactly one bean of the type, or one primary |
| `@ConditionalOnExpression` | A SpEL expression is true |
| `@ConditionalOnCloudPlatform`, `@ConditionalOnJava`, `@ConditionalOnThreading` (3.2+, platform vs virtual threads) | Environment specifics |

`@ConditionalOnBean`/`@ConditionalOnMissingBean` depend on **ordering**: they only see beans defined so far. That's why they're intended for auto-configuration classes (processed after user configuration) and why auto-configurations declare `before`/`after` relationships.

## Overriding and debugging

**Override by defining your own bean.** Most auto-configured beans are `@ConditionalOnMissingBean`:

```java
@Bean
ObjectMapper objectMapper(Jackson2ObjectMapperBuilder builder) {   // replaces Boot's ObjectMapper
    return builder.featuresToDisable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS).build();
}
```

Often you don't need to replace the bean, just customise it: Boot offers **customizer** interfaces (`Jackson2ObjectMapperBuilderCustomizer`, `WebServerFactoryCustomizer`, `RestClientCustomizer`, `HikariConfig` via properties) that keep the rest of the defaults intact. Prefer customizers and properties over full replacement.

**Exclude an auto-configuration:**

```java
@SpringBootApplication(exclude = DataSourceAutoConfiguration.class)
```

or `spring.autoconfigure.exclude=...` in properties.

**See what was applied and why:**

- Run with `--debug` (or `debug=true`) to print the **condition evaluation report**: positive matches, negative matches with the failing condition, exclusions and unconditional classes.
- Actuator's `/actuator/conditions` endpoint exposes the same report at runtime. `/actuator/beans` lists beans, and `/actuator/configprops` shows bound properties (sanitised).

## Externalised configuration

Properties come from many sources, and **higher sources override lower ones**. The order (highest first, abbreviated from the reference documentation):

1. Command-line arguments (`--server.port=9090`)
2. `SPRING_APPLICATION_JSON`
3. Servlet config and context parameters, JNDI
4. Java system properties (`-Dserver.port=9090`)
5. **OS environment variables** (`SERVER_PORT=9090`)
6. `RandomValuePropertySource` (`random.*`)
7. **Profile-specific config files** (`application-prod.yml`), outside the JAR before inside
8. **Application config files** (`application.yml`), outside the JAR before inside
9. `@PropertySource` annotations
10. Default properties (`SpringApplication.setDefaultProperties`)

Practical consequences:

- **Environment variables override files**, which is how Kubernetes ConfigMaps and Secrets configure the same image per environment (see [ConfigMaps, Secrets and Probes](../10-docker-kubernetes/k8s-config-probes.md)).
- **Relaxed binding** maps `SPRING_DATASOURCE_HIKARI_MAXIMUMPOOLSIZE` or `spring.datasource.hikari.maximum-pool-size` to the same property.
- `spring.config.import` (Boot 2.4+) imports additional sources (`configtree:` for mounted Secret files, Spring Cloud Config, Vault).
- **Profiles:** `spring.profiles.active=prod`. Profile groups combine profiles. Use them for environment differences, not for feature flags.
- **Never put secrets in `application.yml` in the repository.** Inject them from the environment, mounted files or a secrets manager.

## Inside SpringApplication.run

```mermaid
sequenceDiagram
    participant M as main()
    participant SA as SpringApplication
    participant E as Environment
    participant C as ApplicationContext
    participant W as Embedded web server
    M->>SA: run(PaymentsApplication.class, args)
    SA->>SA: Deduce app type (servlet / reactive / none),<br/>load initializers and listeners
    SA-->>SA: ApplicationStartingEvent
    SA->>E: Prepare environment (property sources, profiles)
    SA-->>SA: ApplicationEnvironmentPreparedEvent
    SA->>C: Create context, apply initializers
    SA-->>SA: ApplicationContextInitializedEvent, ApplicationPreparedEvent
    SA->>C: refresh()
    C->>C: Bean definitions, BFPPs, BPPs
    C->>W: onRefresh(): create web server
    C->>C: Instantiate singletons, start SmartLifecycle beans<br/>(web server starts accepting)
    SA-->>SA: ApplicationStartedEvent
    SA->>SA: Call ApplicationRunner / CommandLineRunner beans
    SA-->>SA: ApplicationReadyEvent, readiness ACCEPTING_TRAFFIC
```

Notes:

- **Runners** (`ApplicationRunner`, `CommandLineRunner`) run after the context is refreshed and before the application reports ready. A slow runner delays readiness, and an exception in a runner fails startup.
- **Availability state:** Boot publishes `LivenessState` and `ReadinessState` changes, exposed by Actuator's health groups `/actuator/health/liveness` and `/readiness` for Kubernetes probes (see [Health Checks](../11-observability-cicd/health-checks.md)).
- **Failure analysis:** startup failures are translated by `FailureAnalyzer`s into readable messages ("Port 8080 was already in use", "Failed to configure a DataSource: 'url' attribute is not specified").
- **Shutdown:** a JVM shutdown hook closes the context. With **graceful shutdown**, the web server stops accepting new requests and waits for in-flight ones up to `spring.lifecycle.timeout-per-shutdown-phase` (default 30 s). Graceful shutdown became the default in **Spring Boot 3.4** (`server.shutdown=graceful`). Earlier versions defaulted to `immediate`. **Verify** against your version.

## Writing a custom starter (internal platform libraries)

Common in companies with many services (shared tracing setup, PSP client, audit logging):

```
acme-audit-spring-boot-starter/
  src/main/java/com/acme/audit/autoconfigure/AuditAutoConfiguration.java
  src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports
      -> com.acme.audit.autoconfigure.AuditAutoConfiguration
```

```java
@AutoConfiguration
@ConditionalOnClass(AuditClient.class)
@ConditionalOnProperty(prefix = "acme.audit", name = "enabled", havingValue = "true", matchIfMissing = true)
@EnableConfigurationProperties(AuditProperties.class)
public class AuditAutoConfiguration {
    @Bean
    @ConditionalOnMissingBean
    AuditClient auditClient(AuditProperties props) { return new AuditClient(props.endpoint()); }
}
```

Guidelines: use `@ConditionalOnMissingBean` so services can override, expose `@ConfigurationProperties` with metadata, never component-scan from a starter, and test with `ApplicationContextRunner`, which lets you assert what gets created under different conditions without starting a full application.

## Real-world backend examples

- **Two data sources** (payments DB and reporting DB): defining your own `DataSource` beans makes Boot's data source auto-configuration back off. You then need to configure each `EntityManagerFactory` and transaction manager explicitly, and mark one as `@Primary`.
- **A dependency pulled in transitively** (an embedded H2 on the classpath) causes Boot to auto-configure an in-memory database in production. The conditions report reveals it.
- **Platform starter** sets up Micrometer tags, MDC propagation, standard error handling and a hardened `ObjectMapper` for all services.
- **Kubernetes configuration** overrides `application.yml` with environment variables and mounted secret files via `spring.config.import=configtree:/etc/secrets/`.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| "Failed to configure a DataSource" at startup | A JDBC/JPA starter is on the classpath but no URL is configured | Configure the URL, or exclude the auto-configuration |
| Your custom bean ignored, or two beans conflict | Auto-config not backing off (different type or name), or your bean defined in a later-processed place | Match the type, check the conditions report |
| Beans not found | Main class not in the root package | Move it, or add `scanBasePackages` |
| Property ignored | Higher-priority source overrides it (environment variable), typo with no binding error | `/actuator/env`, `@ConfigurationProperties` with `@Validated` |
| Slow startup | Many auto-configs, heavy runners or `@PostConstruct` work | Startup tracing (`BufferingApplicationStartup`, `/actuator/startup`), lazy init where safe |
| Deploy drops requests | Immediate shutdown or no readiness gating | Graceful shutdown, `preStop` hook, readiness probes |

## Trade-offs

| Approach | Benefit | Cost |
|---|---|---|
| Rely on auto-configuration | Fast start, consistent defaults | Implicit behaviour you must learn to inspect |
| Customizers and properties | Keep defaults, change details | Need to know which customizers exist |
| Replace beans | Full control | You lose Boot's tuning and must maintain it |
| Exclude auto-configurations | Remove unwanted behaviour | Must provide everything that depended on it |

## Common mistakes and misconceptions

- **"Spring Boot is a different framework."** It's Spring Framework plus conventions, auto-configuration and packaging.
- **"Auto-configuration is magic."** It's ordinary conditional configuration, discoverable through the conditions report.
- **Registering auto-configurations in `spring.factories` on Boot 3.** They won't load.
- **Using `@ConditionalOnBean` in application configuration**, where ordering isn't guaranteed.
- **Putting secrets in config files in Git.**
- **Component scanning from a shared library.**

## Interview questions

<details>
<summary>1. How does Spring Boot auto-configuration work?</summary>

`@EnableAutoConfiguration` (inside `@SpringBootApplication`) imports `AutoConfigurationImportSelector`, which reads candidate classes from `META-INF/spring/...AutoConfiguration.imports` files across the classpath, removes exclusions, filters by `@ConditionalOnClass` metadata, orders them, and processes them after user configuration. Each is a conditional configuration class. `@ConditionalOnClass` checks the classpath, `@ConditionalOnProperty` checks properties, and `@ConditionalOnMissingBean` backs off if you defined your own bean. The result is sensible defaults that adapt to dependencies and yield to your own definitions.
</details>

<details>
<summary>2. How do you override an auto-configured bean?</summary>

Define a bean of the same type (most auto-configured beans are `@ConditionalOnMissingBean`), or better, use the provided properties or customizer interfaces to adjust the default without replacing it. To remove an auto-configuration entirely, exclude it via `@SpringBootApplication(exclude = ...)` or `spring.autoconfigure.exclude`.
</details>

<details>
<summary>3. How do you find out why a bean was or wasn't auto-configured?</summary>

Start with `--debug` to print the condition evaluation report, or check Actuator's `/conditions` endpoint. It lists each auto-configuration with matched and unmatched conditions and the reason (missing class, existing bean, property value).
</details>

<details>
<summary>4. What is the order of property sources?</summary>

Command-line arguments override JSON application properties, system properties, OS environment variables, profile-specific files, application files, `@PropertySource`, and defaults, in roughly that order. Files outside the JAR override those inside, and profile-specific files override generic ones. Practically, environment variables override `application.yml`, which is how the same artefact is configured per environment.
</details>

<details>
<summary>5. What happens during SpringApplication.run?</summary>

It determines the application type, loads initializers and listeners, prepares the environment (property sources and profiles), creates the application context, refreshes it (bean definitions, post-processors, creates the embedded web server, instantiates singletons, starts lifecycle beans), calls `ApplicationRunner`/`CommandLineRunner` beans, and publishes events through to `ApplicationReadyEvent`, with readiness then reporting that the app accepts traffic.
</details>

<details>
<summary>6. How would you build a custom starter?</summary>

Create an auto-configuration module with an `@AutoConfiguration` class guarded by conditions (`@ConditionalOnClass`, `@ConditionalOnProperty`), beans marked `@ConditionalOnMissingBean`, and `@ConfigurationProperties` for settings. Register it in `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`. Provide a starter POM that pulls in the module and its dependencies, and test with `ApplicationContextRunner`.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After adding a reporting library, production starts using an in-memory H2 database instead of PostgreSQL.</summary>

The library brought H2 onto the classpath, and either the PostgreSQL URL wasn't set in that environment or a configuration in the library defined a data source. Check the conditions report and `/actuator/env`. Fix by excluding H2 from the dependency, setting the URL explicitly, and failing startup when required properties are missing (`@Validated` configuration properties).
</details>

<details>
<summary>Scenario B: During rolling deploys, clients see a burst of 502 errors.</summary>

Pods are killed while serving requests (immediate shutdown) or receive traffic before they're ready. Enable graceful shutdown (default from Boot 3.4), add a `preStop` sleep so the load balancer deregisters the pod before shutdown starts, use readiness probes backed by Boot's availability state, and make sure Kafka consumers and executors stop gracefully within the termination grace period.
</details>

## What an SDE-2 should know

- What `@SpringBootApplication` combines and the root-package scanning rule.
- Discovery via `AutoConfiguration.imports` (Boot 2.7+, required in 3.x) and the import selector.
- The main conditional annotations and why ordering matters for bean conditions.
- How to override, customise, exclude and debug auto-configuration.
- Property source precedence, relaxed binding and profiles.
- The `run` sequence, runners, availability states and graceful shutdown.

## Quick revision summary

- Starters bring dependencies. Auto-configs react to them. Your beans win via `@ConditionalOnMissingBean`.
- Boot 3: auto-configs listed in `META-INF/spring/...AutoConfiguration.imports`, not `spring.factories`.
- Debug with `--debug` or `/actuator/conditions`.
- Property precedence: command line > system props > env vars > profile files > application files > defaults.
- `run`: environment → context → refresh (web server created, singletons) → runners → ready.
- Graceful shutdown default since Boot 3.4.

## Sources

- Spring Boot reference, Auto-configuration: https://docs.spring.io/spring-boot/reference/using/auto-configuration.html
- Spring Boot reference, Creating your own auto-configuration: https://docs.spring.io/spring-boot/reference/features/developing-auto-configuration.html
- Spring Boot reference, Externalized configuration: https://docs.spring.io/spring-boot/reference/features/external-config.html
- Spring Boot reference, SpringApplication (events, runners, availability): https://docs.spring.io/spring-boot/reference/features/spring-application.html
- Spring Boot reference, Graceful shutdown: https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html
- Spring Boot 3.0 migration guide (auto-configuration registration): https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-3.0-Migration-Guide
- Spring Boot 3.4 release notes (graceful shutdown default): https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-3.4-Release-Notes
- Spring Boot Actuator endpoints (`conditions`, `env`, `startup`): https://docs.spring.io/spring-boot/reference/actuator/endpoints.html
