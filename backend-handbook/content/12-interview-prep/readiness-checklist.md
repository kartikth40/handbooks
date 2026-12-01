# Final SDE-2 Readiness Checklist

Use this to decide whether you're ready for SDE-2 backend interviews, and where to spend the remaining time. Be strict: "ready" means you can do it out loud, under time pressure, with follow-up questions, not that you've read about it.

## What SDE-2 interviews look for

| Area | SDE-1 level | SDE-2 level |
|---|---|---|
| Scope | Implements well-defined tasks | Owns a feature or service end to end: design, build, deploy, operate |
| Design | Follows existing patterns | Chooses between approaches with explicit trade-offs; designs a service with its data model and failure handling |
| Production | Fixes bugs when pointed at them | Debugs incidents with metrics, traces and logs; prevents recurrence |
| Depth | Knows how to use tools | Knows how key tools work inside (JVM, Spring proxies, DB isolation, Kafka) well enough to predict failures |
| Communication | Explains own code | Explains decisions to peers, writes design docs, reviews others' designs |

## Readiness by area

Rate each item: **0** can't do it, **1** can with notes or hints, **2** can do it fluently. Aim for 2 on every Must know item and at least 1 on everything else.

### Coding and Java

- [ ] Solve medium-level data structure problems in Java in 30–40 minutes with clean, tested code.
- [ ] Write thread-safe code: explain visibility, atomicity and the right tool (lock, atomic, concurrent collection).
- [ ] Use executors and CompletableFuture correctly, with timeouts and error handling.
- [ ] Explain HashMap, ConcurrentHashMap and GC behavior, and diagnose a memory leak.
- [ ] Explain when virtual threads help and their pitfalls.

### Spring Boot

- [ ] Explain DI, auto-configuration and proxies, and predict when `@Transactional` or `@Async` won't apply.
- [ ] Explain propagation and rollback rules, and why external calls don't belong inside transactions.
- [ ] Find and fix N+1 queries; explain the persistence context.
- [ ] Design error handling and validation for a REST API.
- [ ] Configure JWT resource server security and object-level authorization.

### Data

- [ ] Choose an isolation level or locking strategy for a concurrency problem (double spend, overbooking).
- [ ] Design indexes for a set of queries and read an execution plan.
- [ ] Choose between PostgreSQL, MySQL and MongoDB for a use case with reasons.
- [ ] Explain replication lag effects and sharding key choice.
- [ ] Design a cache with invalidation and stampede protection.

### Messaging and distributed systems

- [ ] Explain Kafka partitions, consumer groups, offsets and delivery semantics.
- [ ] Design retries, DLQ and idempotent consumers for a payment event flow.
- [ ] Solve the dual-write problem with the outbox pattern.
- [ ] Design an idempotent payment API.
- [ ] Design a saga with compensations for a multi-service flow.
- [ ] Apply timeouts, retries, circuit breakers and bulkheads to an outbound dependency.

### Production and operations

- [ ] Walk through a debugging flow for latency, errors, memory and hanging requests.
- [ ] Define SLIs and SLOs for a service and explain burn-rate alerting.
- [ ] Explain trace propagation across HTTP and Kafka.
- [ ] Design liveness/readiness probes and graceful shutdown on Kubernetes.
- [ ] Plan a safe rollout with canary or feature flags, and a zero-downtime schema change.
- [ ] Describe a CI/CD pipeline with security checks.

### System design

- [ ] Run the framework in 45 minutes: requirements, estimates, API, data model, architecture, deep dives.
- [ ] Complete the [payment gateway](system-design-walkthroughs.md#1-payment-gateway) and [wallet and ledger](system-design-walkthroughs.md#2-wallet-and-ledger) designs without notes.
- [ ] Handle follow-ups on failure, scale and consistency for your design.

### Behavioral and experience

Prepare stories in situation-task-action-result form, with numbers:

- [ ] A production incident you debugged or led, and what changed afterwards.
- [ ] A design decision with trade-offs, including one you'd now make differently.
- [ ] A performance improvement with before/after metrics.
- [ ] A disagreement with a peer or senior and how it was resolved.
- [ ] Mentoring or improving team practices (reviews, testing, on-call).
- [ ] A time you delivered under ambiguity or changed scope.

## Signals you're ready

- You can answer "why?" twice more after your first answer on core topics.
- For any design you propose, you can name its main failure mode and how you'd detect it.
- You give specific numbers and examples from your own systems.
- You can say "I don't know, but here's how I'd find out" without losing structure.

## Signals you're not ready yet

- Answers are definitions without mechanisms ("Kafka is a distributed streaming platform").
- Designs have no idempotency, no timeouts, no monitoring.
- You can't explain the consistency guarantees of the stores you've used.
- Your experience stories have no measurable outcome.

## Use the dashboard

The dashboard (click the logo at the top left) shows your status for each chapter. Before interviews:

- Every **Must know** chapter should be **Completed**, not Needs revision.
- Work through **Needs revision** chapters first, then Should know chapters in the [study sequence](../00-start-here/how-to-use.md).
- Revisit the [Revision Checklists](revision-checklists.md) in the final week.
