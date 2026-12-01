# Scenario-Based Questions

SDE-2 interviews spend most of their time on scenarios: "what would you do if...", "how would you build...", "this happened, why?". Interviewers look for structured reasoning, awareness of failure modes and trade-offs, and experience-shaped judgment, not memorized definitions.

Each scenario below crosses several modules. The answers show a strong structure; your own words and examples from your work will be better than repeating these.

## How to answer a scenario

1. **Clarify** the goal and constraints: scale, consistency needs, latency budget, what "correct" means for the business.
2. **State assumptions** out loud.
3. **Give a direct first answer**, then refine. Interviewers prefer a reasonable answer improved step by step over a long silence.
4. **Walk through failure modes**: what if this call times out, this node dies, this message is duplicated?
5. **Name trade-offs** and say which you'd pick for this context and why.
6. **Say how you'd verify** it: tests, metrics, alerts, rollout plan.

## Payments and correctness

<details>
<summary>1. A customer was charged twice for one order. Walk through how this happens and how you prevent it.</summary>

Likely causes:

- The client (or a gateway, or a retry library) retried after a timeout, and the server processed both requests because `POST /payments` wasn't idempotent.
- A Kafka consumer processed a "charge" command twice after a rebalance or a crash before the offset commit.
- The service called the PSP, timed out, and retried with a new PSP request ID, while the first call had succeeded.

Prevention:

- **Idempotency key** per payment attempt from the client, stored with a unique constraint and the stored response returned on retry. See [Idempotency](../07-distributed-systems/idempotency.md).
- **Pass the same key or merchant reference to the PSP** so the PSP deduplicates too. On timeout, query the PSP status instead of creating a new charge.
- **Idempotent consumers**: dedupe by event ID in the same transaction as the side effect. See [Retries, DLQ and Idempotency](../06-kafka/retries-dlq-idempotency.md).
- **Reconciliation** against PSP settlement files as the safety net, with automatic refunds for confirmed duplicates.
</details>

<details>
<summary>2. The PSP call times out. Did the payment succeed? What do you return to the client?</summary>

The outcome is **unknown**: the request might not have reached the PSP, or it succeeded and the response was lost. Never treat a timeout as a failure for money movement.

- Mark the payment `PENDING` (or `UNKNOWN`) and return 202 Accepted with the payment ID, so the client polls or waits for a webhook.
- Resolve the state with a status query to the PSP using the same reference, retried with back-off, plus PSP webhooks.
- If still unresolved after a deadline, reconciliation with the PSP's report decides. Only then fail or reverse.
- Don't retry the charge with a new reference.

See [Fault Tolerance and Failure Modes](../07-distributed-systems/fault-tolerance.md) and [Resilience Patterns](../07-distributed-systems/resilience-patterns.md).
</details>

<details>
<summary>3. Two concurrent requests debit the same wallet. The balance goes negative. Fix it.</summary>

The code reads the balance, checks it, and writes a new value in separate steps, so both requests see enough money (a lost update or write skew).

Options:

- **Atomic conditional update**: `UPDATE wallets SET balance = balance - :amt WHERE id = :id AND balance >= :amt`, then check the affected row count. Simple and fast.
- **Pessimistic lock**: `SELECT ... FOR UPDATE` on the wallet row within the transaction. Good for hot wallets with complex logic.
- **Optimistic lock** with `@Version` and a retry: fine for low contention.
- For a ledger design, insert immutable entries and enforce the balance check under a lock on the account row, so the balance is derived and auditable.

Add a `CHECK (balance >= 0)` constraint as the last line of defense. See [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md) and [ACID and Transaction Isolation](../04-databases/acid-isolation.md).
</details>

<details>
<summary>4. After saving a payment you publish a Kafka event. Sometimes downstream services never receive it. Why, and how do you fix it?</summary>

It's the dual-write problem: the DB commit succeeded and the publish failed (broker unavailable, app crashed in between), or the publish happened inside a transaction that later rolled back, producing an event for a payment that doesn't exist.

Fix with the **transactional outbox**: write the event to an outbox table in the same transaction, and publish it via a relay or CDC (Debezium). Consumers dedupe by event ID. Monitor outbox lag. See [Transactional Outbox and CDC](../07-distributed-systems/outbox-cdc.md).
</details>

<details>
<summary>5. Design refunds so a refund can never exceed the captured amount, even with concurrent refund requests.</summary>

- Treat refunds as rows linked to the payment; enforce `sum(refunds) + new_refund <= captured` inside a transaction holding a lock on the payment row (`SELECT ... FOR UPDATE`), or maintain a `refunded_amount` column updated with a conditional `UPDATE ... WHERE captured - refunded_amount >= :amt`.
- Require an idempotency key per refund request.
- Model refund states (`INITIATED`, `PENDING_PSP`, `SUCCEEDED`, `FAILED`) and only count non-failed refunds toward the limit.
- Use the outbox to request the refund from the PSP, and reconcile.
</details>

<details>
<summary>6. A webhook from the PSP arrives before your own API call to the PSP has returned. What happens?</summary>

The webhook handler may find the payment in `CREATED` state or not find the PSP reference yet. Design for any order:

- Persist the payment with your own reference **before** calling the PSP, and use that reference in the PSP request.
- Webhook handling is an idempotent state transition through a state machine: apply `CAPTURED` only if the current state allows it, ignore duplicates and stale transitions (compare event timestamps or PSP sequence where available).
- Verify the webhook signature and process asynchronously (store, ack 200 quickly, then process).
- If the payment isn't found, store the event and retry later rather than dropping it.
</details>

## Performance and scale

<details>
<summary>7. An endpoint's p99 went from 200 ms to 2 s, but p50 is unchanged. Where do you look?</summary>

Tail-only regressions point to something affecting a subset of requests:

- **Queueing for a shared resource**: Hikari pool wait, Tomcat thread pool saturation, an executor queue. Check pool pending metrics.
- **GC pauses** or CPU throttling from container limits.
- **A slow dependency for some calls**: one shard, one PSP, one partition, a retry path with back-off.
- **Lock contention**: hot rows, `synchronized` blocks.
- **Data skew**: large merchants with many rows, missing index for a rarely used filter.

Use traces of slow requests to find the span, then profile. See [Profiling and Bottleneck Analysis](../09-testing-performance/profiling-bottlenecks.md) and [Latency, Throughput and Percentiles](../09-testing-performance/latency-throughput.md).
</details>

<details>
<summary>8. Traffic will grow 10× for a festive sale in three weeks. How do you prepare the payments service?</summary>

- **Model** expected peak RPS per endpoint and per dependency, including retries.
- **Load test** at 1.5–2× peak in a production-like environment, find the first bottleneck, fix, repeat.
- **Database**: check connection limits (pods × pool size), add read replicas for read paths, add indexes, archive old data, consider pre-scaling instance size.
- **Kafka**: enough partitions for consumer parallelism, consumer lag alerts.
- **Caching** for read-heavy data (merchant config, rates) with stampede protection.
- **Autoscaling**: raise min replicas before the event (JVM warm-up makes reactive scaling slow), check cluster capacity and quotas.
- **Protection**: rate limits per merchant, load shedding for non-critical endpoints, kill switches for expensive features, circuit breakers and PSP failover.
- **Ops**: change freeze, runbooks, on-call staffing, dashboards for business metrics.
</details>

<details>
<summary>9. A batch job that reconciles 50 million transactions now takes 9 hours instead of 2.</summary>

- Find where time goes: DB query plans (a plan change after data growth, stale statistics), offset pagination getting slower with depth, per-row network round trips, a lock conflict with daytime traffic.
- Fixes: keyset pagination or partition-by-range processing, batch reads and writes (JDBC batching, `rewriteBatchedStatements` for MySQL), parallelize by shard or date with bounded concurrency, read from a replica, use streaming cursors with a fetch size, and avoid loading entities into a large persistence context (clear it per batch or use plain JDBC).
- Make the job restartable with checkpoints so a failure doesn't restart from zero.
</details>

<details>
<summary>10. Redis went down for 5 minutes and the database fell over. Why, and what would you change?</summary>

All reads that hit Redis went to the database at once (cache avalanche), well beyond its capacity, and probably with long timeouts and retries amplifying the load.

- Short Redis timeouts and a circuit breaker so the app stops waiting on Redis.
- **Limit fallback load**: a bulkhead or rate limit on DB fallback reads, serve stale data from an in-process cache for non-critical reads, and shed low-priority traffic.
- Redis HA (Sentinel or Cluster, multi-AZ) and capacity planning for the DB to handle partial cache loss.
- Warm the cache gradually on recovery with jittered TTLs.

See [Caching Strategies](../05-redis-caching/caching-strategies.md) and [TTL, Eviction and Cache Invalidation](../05-redis-caching/eviction-invalidation.md).
</details>

## Messaging

<details>
<summary>11. Kafka consumer lag on the payment-events topic is growing steadily. What do you check?</summary>

- **Is one partition stuck or all?** One partition: a poison message in a retry loop, a hot key, or a consumer instance stuck. All: consumers too slow or input spiked.
- **Processing time per record**: downstream latency (DB, external API), GC pauses.
- **Rebalances**: frequent rebalances from `max.poll.interval.ms` violations stop consumption repeatedly.
- **Scale**: consumers ≥ partitions means more consumers won't help; increase partitions (affects key ordering for new data) or process in parallel per key.

See [Consumers and Rebalancing](../06-kafka/consumers-rebalancing.md).
</details>

<details>
<summary>12. You need events for a given payment to be processed in order, but processing is slow. How do you parallelize?</summary>

Key by payment ID so each payment's events share a partition. Increase partitions for more consumer parallelism. Within a consumer, process different keys in parallel while keeping per-key order (a keyed executor, or a library like Confluent Parallel Consumer), committing offsets only up to the lowest fully processed record. Retries must not let later events for the same key overtake a failing one, so use blocking retries for ordered flows or park the key.

See [Ordering Guarantees](../06-kafka/ordering.md).
</details>

<details>
<summary>13. A bad deploy published 200,000 malformed events. Consumers are sending them to the DLQ. How do you recover?</summary>

- Stop the bleeding: roll back the producer.
- Assess consumer impact: are DLQ'd events required for correctness (payments state) or derivable?
- Fix: write a correction tool that reads the DLQ (or the original topic offsets), transforms the malformed events, and republishes them with original event IDs so idempotent consumers ignore already-processed ones.
- Prevent: Schema Registry with compatibility checks in CI and at produce time, contract tests between producer and consumer teams.
</details>

## Data and schema

<details>
<summary>14. A query that ran in 20 ms now takes 4 s after the table grew. Nothing changed in the code.</summary>

Probably a plan change: stale statistics, a parameter value with a different selectivity, or a sort that no longer fits in memory (`work_mem`) and spills to disk. Run `EXPLAIN (ANALYZE, BUFFERS)`, compare estimated vs actual rows, run `ANALYZE`, check whether the composite index matches the filter plus sort order, and check bloat from long-running transactions blocking VACUUM.

See [Query Execution and Optimization](../04-databases/query-optimization.md).
</details>

<details>
<summary>15. You need to split a monolith's payments table into its own service with its own database.</summary>

- Define the new service's API and ownership. Introduce it in front of the existing table first (strangler fig).
- Move other modules from direct table access to the API or to events.
- Migrate data with CDC from the old table to the new database, verify with reconciliation (counts, checksums), then switch writes behind a flag with the ability to switch back.
- Handle cross-boundary transactions by replacing them with sagas or outbox events.
- Keep the old table read-only for a period, then retire it.
</details>

## Security

<details>
<summary>16. A security researcher reports they can view any merchant's transactions by changing the merchant ID in the URL.</summary>

That's BOLA. Immediately: confirm, deploy a fix that derives the merchant from the authenticated principal or checks ownership in every query, check access logs for exploitation, and follow the incident and disclosure process (notify affected merchants and regulators as required).

Then: add authorization tests for cross-tenant access to every endpoint, enforce tenant scoping at the data-access layer (repository methods always take the tenant), and add this to code review checklists. See [OWASP API Security Top 10](../08-api-security/owasp-api-top10.md).
</details>

<details>
<summary>17. An access token leaked in logs. What's the impact and what do you do?</summary>

Anyone with log access could call APIs as that user until the token expires (minutes to hours for JWTs). Revoke the session or refresh token, add the token's `jti` to a denylist if supported, purge or restrict the logs, find how it got logged (request header logging, exception messages), add log masking for authorization headers, and review log access controls.
</details>

## Behavioral-technical hybrids

<details>
<summary>18. Your design review proposes Kafka for a flow; a senior engineer says a REST call is enough. How do you decide?</summary>

Compare on concrete needs: does the caller need the result immediately? Must the work survive the callee being down? Are there multiple consumers now or soon? Does ordering or replay matter? What are the operational costs (schemas, DLQs, monitoring) and team experience? Agree on criteria first, then decide. Document the decision (ADR) with what would make you revisit it.
</details>

<details>
<summary>19. You inherited a service with no tests and frequent incidents. What do you do first?</summary>

Make production observable first: RED metrics, structured logs with trace IDs, alerts on SLO burn. Add characterization tests around the riskiest paths (money movement) before changing them. Fix the top incident causes from the postmortem history. Add CI gates incrementally. Improve in small, safe steps rather than a rewrite.
</details>

## Related

- [Master Question Bank](master-question-bank.md)
- [Debugging and Production Incident Drills](incident-drills.md)
- [Architecture Trade-off Questions](architecture-tradeoffs.md)
