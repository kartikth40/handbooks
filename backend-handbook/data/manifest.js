/*
 * Handbook manifest: the single source of truth for structure.
 *
 * Chapter row: R(slug, title, priority, estimatedMinutes)
 *   priority: 'M' Must know | 'S' Should know | 'A' Advanced | 'W' Awareness | null (not applicable)
 * A chapter's file is content/<moduleId>/<slug>.md
 * To publish a chapter: write the file and add "<moduleId>/<slug>" to READY below.
 */
(function () {
  const R = (slug, title, pri, min) => ({ slug, title, pri, min });

  const modules = [
    {
      id: '00-start-here', title: '00 Start Here',
      desc: 'How to use the handbook, study plans, and the glossary.',
      chapters: [
        R('how-to-use', 'How to Use This Handbook', null, 10),
        R('glossary', 'Glossary', null, 20),
      ],
    },
    {
      id: '01-fundamentals', title: '01 Backend Fundamentals',
      desc: 'Networking, HTTP, REST, API design, rate limiting, sync vs async.',
      chapters: [
        R('request-path', 'Client-Server and the Request Path', 'M', 25),
        R('tcp-ip', 'TCP/IP Essentials', 'M', 40),
        R('dns-tls', 'DNS and TLS', 'M', 30),
        R('http-versions', 'HTTP/1.1, HTTP/2 and HTTP/3', 'S', 25),
        R('rest-http', 'REST, HTTP Methods and Status Codes', 'M', 40),
        R('api-design', 'API Design: Versioning, Pagination, Filtering', 'M', 40),
        R('rate-limiting', 'Rate Limiting Algorithms', 'M', 30),
        R('sync-vs-async', 'Synchronous vs Asynchronous Communication', 'M', 25),
      ],
    },
    {
      id: '02-java-jvm', title: '02 Java and JVM',
      desc: 'JVM internals, memory model, GC, collections, concurrency.',
      chapters: [
        R('jvm-architecture', 'JVM Architecture, Class Loading and JIT', 'S', 30),
        R('java-memory-model', 'Java Memory Model', 'M', 40),
        R('garbage-collection', 'Garbage Collection and Tuning', 'M', 45),
        R('collections-internals', 'Collections Internals', 'M', 40),
        R('hashmap-internals', 'HashMap and ConcurrentHashMap Internals', 'M', 40),
        R('threads-synchronization', 'Threads, Synchronization, Locks and Atomics', 'M', 45),
        R('executors-thread-pools', 'Executors and Thread Pools', 'M', 35),
        R('completable-future', 'CompletableFuture', 'M', 30),
        R('virtual-threads', 'Virtual Threads (Java 21)', 'S', 25),
        R('exceptions', 'Exception Handling', 'M', 15),
        R('jvm-performance', 'JVM Performance and Diagnostic Tooling', 'S', 30),
      ],
    },
    {
      id: '03-spring-boot', title: '03 Spring Boot',
      desc: 'IoC, auto-configuration, MVC, JPA, transactions, security, testing.',
      chapters: [
        R('ioc-di-beans', 'IoC, Dependency Injection and Bean Lifecycle', 'M', 40),
        R('auto-configuration', 'Auto-Configuration and Startup Internals', 'M', 35),
        R('aop-proxies', 'AOP and Proxies', 'M', 30),
        R('mvc-lifecycle', 'Spring MVC Request Lifecycle', 'M', 35),
        R('exceptions-validation', 'Exception Handling and Validation', 'M', 25),
        R('jpa-hibernate', 'Spring Data JPA and Hibernate', 'M', 50),
        R('transactions', 'Transaction Management and Propagation', 'M', 50),
        R('spring-security', 'Spring Security', 'M', 45),
        R('spring-testing', 'Testing in Spring Boot', 'M', 25),
        R('spring-mongo-kafka', 'Spring Data MongoDB and Spring Kafka', 'S', 30),
        R('webflux', 'WebFlux and Reactive Programming', 'W', 15),
      ],
    },
    {
      id: '04-databases', title: '04 Database Engineering',
      desc: 'Indexes, query execution, transactions, MVCC, scaling, MongoDB.',
      chapters: [
        R('relational-internals', 'Relational Database Internals', 'S', 35),
        R('indexes-btree', 'Indexes and B+Trees', 'M', 50),
        R('query-optimization', 'Query Execution and Optimization', 'M', 40),
        R('acid-isolation', 'ACID and Transaction Isolation', 'M', 45),
        R('locks-mvcc', 'Locks, Deadlocks and MVCC', 'M', 45),
        R('connection-pooling', 'Connection Pooling', 'M', 25),
        R('replication-sharding', 'Replication, Partitioning and Sharding', 'M', 45),
        R('sql-vs-nosql', 'SQL vs NoSQL', 'M', 25),
        R('mongodb', 'MongoDB Fundamentals and Internals', 'M', 50),
        R('lsm-vs-btree', 'LSM Trees vs B-Trees', 'A', 20),
      ],
    },
    {
      id: '05-redis-caching', title: '05 Redis and Caching',
      desc: 'Redis internals, caching patterns, invalidation, locks, persistence.',
      chapters: [
        R('redis-internals', 'Redis Internals and Data Structures', 'M', 40),
        R('caching-strategies', 'Caching Strategies', 'M', 35),
        R('eviction-invalidation', 'TTL, Eviction and Cache Invalidation', 'M', 40),
        R('distributed-locks', 'Distributed Locks', 'S', 35),
        R('persistence-replication', 'Persistence, Replication, Sentinel and Cluster', 'S', 40),
      ],
    },
    {
      id: '06-kafka', title: '06 Kafka and Messaging',
      desc: 'Kafka architecture, delivery semantics, retries, exactly-once, RabbitMQ.',
      chapters: [
        R('architecture', 'Kafka Architecture', 'M', 45),
        R('producers', 'Producers', 'M', 35),
        R('consumers-rebalancing', 'Consumers, Groups and Rebalancing', 'M', 45),
        R('offsets-delivery', 'Offsets and Delivery Semantics', 'M', 45),
        R('ordering', 'Ordering Guarantees', 'M', 20),
        R('retries-dlq-idempotency', 'Retries, DLQs and Idempotent Consumers', 'M', 40),
        R('transactions-eos', 'Transactions and Exactly-Once Semantics', 'S', 40),
        R('kafka-vs-rabbitmq', 'Kafka vs RabbitMQ', 'M', 25),
        R('kraft-compaction-streams', 'KRaft, Log Compaction and Kafka Streams', 'A', 25),
      ],
    },
    {
      id: '07-distributed-systems', title: '07 Distributed Systems',
      desc: 'CAP, consistency, Saga, outbox, idempotency, resilience patterns.',
      chapters: [
        R('cap-consistency', 'CAP, PACELC and Consistency Models', 'M', 45),
        R('replication-partitioning', 'Replication, Partitioning and Consistent Hashing', 'M', 40),
        R('distributed-transactions', 'Distributed Transactions: 2PC and Saga', 'M', 45),
        R('outbox-cdc', 'Outbox, Inbox and CDC', 'M', 35),
        R('idempotency', 'Idempotency', 'M', 35),
        R('resilience-patterns', 'Retries, Timeouts, Circuit Breakers and Bulkheads', 'M', 45),
        R('fault-tolerance', 'Fault Tolerance and Graceful Degradation', 'S', 25),
        R('discovery-load-balancing', 'Service Discovery, Load Balancing and API Gateway', 'S', 30),
        R('consensus-time', 'Consensus, Clocks and Leader Election', 'A', 35),
      ],
    },
    {
      id: '08-api-security', title: '08 API Design and Security',
      desc: 'AuthN/AuthZ, OAuth2, JWT, OWASP API Top 10, payment API security.',
      chapters: [
        R('authn-authz', 'Authentication, Authorization and Sessions vs Tokens', 'M', 35),
        R('oauth2-jwt', 'OAuth2, OIDC and JWT', 'M', 45),
        R('rbac-abac', 'RBAC and ABAC', 'S', 20),
        R('owasp-api-top10', 'OWASP API Security Top 10', 'M', 40),
        R('secure-payment-api', 'Secure Payment API Design', 'M', 45),
      ],
    },
    {
      id: '09-testing-performance', title: '09 Testing and Performance',
      desc: 'Test strategy, Testcontainers, contract tests, load testing, profiling.',
      chapters: [
        R('test-strategy-junit-mockito', 'Test Strategy, JUnit 5 and Mockito', 'M', 30),
        R('integration-testcontainers', 'Integration Testing and Testcontainers', 'M', 30),
        R('contract-testing', 'Contract Testing', 'S', 20),
        R('latency-throughput', 'Latency, Throughput and Scalability', 'M', 35),
        R('load-testing', 'Load and Stress Testing', 'S', 20),
        R('profiling-bottlenecks', 'Profiling and Bottleneck Analysis', 'S', 35),
      ],
    },
    {
      id: '10-docker-kubernetes', title: '10 Docker and Kubernetes',
      desc: 'Containers, images, Kubernetes architecture, probes, scaling.',
      chapters: [
        R('containers-vs-vms', 'Containers vs Virtual Machines', 'S', 20),
        R('docker', 'Docker: Images, Layers, Networking, Volumes, Compose', 'S', 35),
        R('k8s-architecture', 'Kubernetes Architecture', 'S', 30),
        R('k8s-workloads', 'Pods, Deployments, Services and Ingress', 'S', 35),
        R('k8s-config-probes', 'ConfigMaps, Secrets, Probes and JVM in Containers', 'S', 30),
        R('k8s-scaling-rollouts', 'Scaling and Rolling Deployments', 'S', 25),
      ],
    },
    {
      id: '11-observability-cicd', title: '11 Observability and CI/CD',
      desc: 'Logs, metrics, traces, alerting, pipelines, safe releases.',
      chapters: [
        R('three-pillars', 'Logging, Metrics and Tracing', 'M', 30),
        R('prometheus-grafana-slo', 'Micrometer, Prometheus, Grafana, Alerting and SLOs', 'S', 30),
        R('opentelemetry', 'OpenTelemetry', 'S', 20),
        R('health-checks', 'Health Checks and Actuator', 'S', 15),
        R('cicd-pipelines', 'CI/CD Pipelines', 'S', 25),
        R('deployment-strategies', 'Deployment Strategies, Rollbacks and Release Safety', 'S', 35),
      ],
    },
    {
      id: '12-interview-prep', title: '12 Interview Preparation',
      desc: 'Question bank, scenarios, incident drills, system design, checklists.',
      chapters: [
        R('master-question-bank', 'Master Question Bank', null, 60),
        R('scenario-questions', 'Scenario-Based Questions', null, 45),
        R('incident-drills', 'Debugging and Production Incident Drills', null, 45),
        R('architecture-tradeoffs', 'Architecture Trade-off Questions', null, 40),
        R('misconceptions', 'Common Misconceptions', null, 25),
        R('system-design-walkthroughs', 'System Design Walkthroughs', null, 60),
        R('revision-checklists', 'Revision Checklists', null, 30),
        R('readiness-checklist', 'Final SDE-2 Readiness Checklist', null, 20),
      ],
    },
  ];

  // Chapters whose Markdown file exists. Everything else shows a "planned" placeholder.
  const READY = new Set([
    '00-start-here/how-to-use',
    '00-start-here/glossary',
    '01-fundamentals/request-path',
    '01-fundamentals/tcp-ip',
    '01-fundamentals/dns-tls',
    '01-fundamentals/http-versions',
    '01-fundamentals/rest-http',
    '01-fundamentals/api-design',
    '01-fundamentals/rate-limiting',
    '01-fundamentals/sync-vs-async',
    '02-java-jvm/jvm-architecture',
    '02-java-jvm/java-memory-model',
    '02-java-jvm/garbage-collection',
    '02-java-jvm/collections-internals',
    '02-java-jvm/hashmap-internals',
    '02-java-jvm/threads-synchronization',
    '02-java-jvm/executors-thread-pools',
    '02-java-jvm/completable-future',
    '02-java-jvm/virtual-threads',
    '02-java-jvm/exceptions',
    '02-java-jvm/jvm-performance',
    '03-spring-boot/ioc-di-beans',
    '03-spring-boot/auto-configuration',
    '03-spring-boot/aop-proxies',
    '03-spring-boot/mvc-lifecycle',
    '03-spring-boot/exceptions-validation',
    '03-spring-boot/jpa-hibernate',
    '03-spring-boot/transactions',
    '03-spring-boot/spring-security',
    '03-spring-boot/spring-testing',
    '03-spring-boot/spring-mongo-kafka',
    '03-spring-boot/webflux',
    '04-databases/relational-internals',
    '04-databases/indexes-btree',
    '04-databases/query-optimization',
    '04-databases/acid-isolation',
    '04-databases/locks-mvcc',
    '04-databases/connection-pooling',
    '04-databases/replication-sharding',
    '04-databases/sql-vs-nosql',
    '04-databases/mongodb',
    '04-databases/lsm-vs-btree',
    '05-redis-caching/redis-internals',
    '05-redis-caching/caching-strategies',
    '05-redis-caching/eviction-invalidation',
    '05-redis-caching/distributed-locks',
    '05-redis-caching/persistence-replication',
    '06-kafka/architecture',
    '06-kafka/producers',
    '06-kafka/consumers-rebalancing',
    '06-kafka/offsets-delivery',
    '06-kafka/ordering',
    '06-kafka/retries-dlq-idempotency',
    '06-kafka/transactions-eos',
    '06-kafka/kafka-vs-rabbitmq',
    '06-kafka/kraft-compaction-streams',
    '07-distributed-systems/cap-consistency',
    '07-distributed-systems/replication-partitioning',
    '07-distributed-systems/distributed-transactions',
    '07-distributed-systems/outbox-cdc',
    '07-distributed-systems/idempotency',
    '07-distributed-systems/resilience-patterns',
    '07-distributed-systems/fault-tolerance',
    '07-distributed-systems/discovery-load-balancing',
    '07-distributed-systems/consensus-time',
    '08-api-security/authn-authz',
    '08-api-security/oauth2-jwt',
    '08-api-security/rbac-abac',
    '08-api-security/owasp-api-top10',
    '08-api-security/secure-payment-api',
    '09-testing-performance/test-strategy-junit-mockito',
    '09-testing-performance/integration-testcontainers',
    '09-testing-performance/contract-testing',
    '09-testing-performance/latency-throughput',
    '09-testing-performance/load-testing',
    '09-testing-performance/profiling-bottlenecks',
    '10-docker-kubernetes/containers-vs-vms',
    '10-docker-kubernetes/docker',
    '10-docker-kubernetes/k8s-architecture',
    '10-docker-kubernetes/k8s-workloads',
    '10-docker-kubernetes/k8s-config-probes',
    '10-docker-kubernetes/k8s-scaling-rollouts',
    '11-observability-cicd/three-pillars',
    '11-observability-cicd/prometheus-grafana-slo',
    '11-observability-cicd/opentelemetry',
    '11-observability-cicd/health-checks',
    '11-observability-cicd/cicd-pipelines',
    '11-observability-cicd/deployment-strategies',
    '12-interview-prep/master-question-bank',
    '12-interview-prep/scenario-questions',
    '12-interview-prep/incident-drills',
    '12-interview-prep/architecture-tradeoffs',
    '12-interview-prep/misconceptions',
    '12-interview-prep/system-design-walkthroughs',
    '12-interview-prep/revision-checklists',
    '12-interview-prep/readiness-checklist',
  ]);

  const flat = [];
  const byId = {};
  modules.forEach((m) => {
    m.chapters.forEach((c) => {
      c.module = m;
      c.id = m.id + '/' + c.slug;
      c.ready = READY.has(c.id);
      flat.push(c);
      byId[c.id] = c;
    });
  });

  window.HB = window.HB || {};
  // Identity used by the parent hub (../handbooks.js) and for localStorage keys.
  // New handbooks must use a unique prefix such as 'hb.<id>.'.
  window.HB.id = 'backend';
  window.HB.title = 'Backend Engineering Handbook';
  window.HB.storagePrefix = 'hb.';
  window.HB.modules = modules;
  window.HB.flat = flat;
  window.HB.byId = byId;
  window.HB.priorityLabels = { M: 'Must know', S: 'Should know', A: 'Advanced', W: 'Awareness' };
})();
