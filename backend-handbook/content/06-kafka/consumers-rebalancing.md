# Consumers, Groups and Rebalancing

**Priority: Must know.** This is the most interview-heavy Kafka topic: how consumer groups split partitions, what the poll loop really does, how Kafka detects a dead or stuck consumer, what happens step by step during a rebalance, why rebalances cause duplicates, and how cooperative rebalancing, static membership and the new consumer protocol (KIP-848, GA in Kafka 4.0) reduce the pain. Offset commit strategies are in [Offsets and Delivery Semantics](offsets-delivery.md).

## Consumer groups

A **consumer group** is a set of consumers sharing a `group.id` that cooperatively consume a set of topics. Kafka assigns **each partition to exactly one consumer in the group** at a time. Different groups are independent: each reads all partitions and tracks its own offsets.

```mermaid
flowchart LR
    subgraph T[Topic payment-events: 6 partitions]
      P0 & P1 & P2 & P3 & P4 & P5
    end
    subgraph G1[Group ledger-service: 3 consumers]
      C1[Consumer 1: P0, P1]
      C2[Consumer 2: P2, P3]
      C3[Consumer 3: P4, P5]
    end
    subgraph G2[Group notifications: 2 consumers]
      D1[Consumer A: P0, P1, P2]
      D2[Consumer B: P3, P4, P5]
    end
    P0 & P1 --> C1
    P2 & P3 --> C2
    P4 & P5 --> C3
    P0 & P1 & P2 --> D1
    P3 & P4 & P5 --> D2
```

Rules that follow:

- **Max useful consumers in a group = number of partitions.** Extra consumers sit idle (useful only as hot standbys).
- Fewer consumers than partitions means some consumers handle several partitions.
- Ordering is preserved per partition because only one consumer in the group processes it at a time (unless the consumer parallelises internally, see [Ordering](ordering.md)).
- Scaling consumers up or down, deploying, crashing or being too slow all trigger **rebalancing**.

## The group coordinator

Each group is managed by a **group coordinator**: the broker leading the `__consumer_offsets` partition for that group (chosen by hashing `group.id`). It tracks members, handles heartbeats, orchestrates rebalances and stores committed offsets.

## The poll loop

```java
try (KafkaConsumer<String, PaymentEvent> consumer = new KafkaConsumer<>(props)) {
    consumer.subscribe(List.of("payment-events"), rebalanceListener);
    while (running) {
        ConsumerRecords<String, PaymentEvent> records = consumer.poll(Duration.ofMillis(500));
        for (ConsumerRecord<String, PaymentEvent> r : records) {
            process(r);                                  // must finish all records before the next poll
        }
        consumer.commitSync();                           // at-least-once: commit after processing
    }
} catch (WakeupException e) {
    // shutdown requested via consumer.wakeup() from another thread
}
```

What `poll()` does:

1. Participates in group membership (joins or rejoins, triggers rebalance callbacks) with the classic protocol.
2. Sends **fetch** requests to the partition leaders (prefetching in the background), returning up to **`max.poll.records`** (default 500) records.
3. Commits offsets automatically if `enable.auto.commit=true` and the interval has passed.

Key consumer configs:

| Config | Default | Role |
|---|---|---|
| `group.id` | — | Group membership |
| `max.poll.records` | 500 | Max records returned per poll |
| **`max.poll.interval.ms`** | **300,000 (5 min)** | Max time between polls. Exceeding it means the consumer is considered **stuck** and is removed from the group |
| **`session.timeout.ms`** | **45,000** (since 3.0, previously 10 s) | Max time without heartbeats before the consumer is considered **dead** |
| `heartbeat.interval.ms` | 3,000 | How often the background thread sends heartbeats (typically ≤ 1/3 of the session timeout) |
| `fetch.min.bytes` / `fetch.max.wait.ms` | 1 byte / 500 ms | Broker waits for this much data or this long before responding (long polling) |
| `auto.offset.reset` | `latest` | Where to start when the group has no committed offset (or it's out of range): `latest`, `earliest`, `none` (throw) |
| `enable.auto.commit` | `true` (plain client). **Spring Kafka sets it false** | Periodic automatic commits every `auto.commit.interval.ms` (5 s) |
| `isolation.level` | `read_uncommitted` | Set `read_committed` to hide aborted transactional records (see [Transactions](transactions-eos.md)) |
| `partition.assignment.strategy` | `[RangeAssignor, CooperativeStickyAssignor]` (3.x) | Assignor(s) for the classic protocol |

`KafkaConsumer` is **not thread-safe**: use it from one thread only. The only cross-thread method is `wakeup()`.

## Two kinds of failure detection

| Mechanism | Detects | Timeout | Thread |
|---|---|---|---|
| **Heartbeats** | Process crashed, network partition, JVM frozen (heartbeat thread stopped) | `session.timeout.ms` (45 s) | Background heartbeat thread |
| **Poll interval** | Process alive but **processing is stuck or too slow** (the main thread isn't calling `poll`) | `max.poll.interval.ms` (5 min) | Checked by the heartbeat thread, which sends a LeaveGroup when exceeded |

Since KIP-62 (Kafka 0.10.1), heartbeats come from a background thread, so long processing doesn't kill the session. But processing a single poll's batch longer than `max.poll.interval.ms` still gets the consumer kicked out. The classic symptom:

```
CommitFailedException: Commit cannot be completed since the group has already rebalanced
and assigned the partitions to another member. This means that the time between subsequent
calls to poll() was longer than the configured max.poll.interval.ms ...
```

Common causes: slow downstream calls per record, large batches (`max.poll.records` × per-record time), blocking retries in an error handler, long GC pauses, a deadlock in processing.

## What happens during a rebalance (classic protocol)

A rebalance redistributes partitions when group membership or subscriptions change: a consumer joins (scale-up, deploy), leaves (graceful shutdown), dies (session timeout), gets stuck (poll interval exceeded), or topic partitions change.

### Eager rebalancing (stop-the-world)

The original protocol, used by `RangeAssignor`, `RoundRobinAssignor` and `StickyAssignor`.

```mermaid
sequenceDiagram
    participant C1 as Consumer 1 (P0,P1)
    participant C2 as Consumer 2 (P2,P3)
    participant GC as Group coordinator
    participant C3 as Consumer 3 (new)
    C3->>GC: JoinGroup
    GC-->>C1: rebalance in progress (via heartbeat response)
    GC-->>C2: rebalance in progress
    C1->>C1: onPartitionsRevoked(P0,P1): commit offsets, stop processing
    C2->>C2: onPartitionsRevoked(P2,P3): commit offsets
    C1->>GC: JoinGroup
    C2->>GC: JoinGroup
    GC-->>C1: you are the group leader, here are all members
    C1->>C1: compute assignment (assignor runs on the client)
    C1->>GC: SyncGroup (assignment)
    C2->>GC: SyncGroup
    C3->>GC: SyncGroup
    GC-->>C1: P0,P1
    GC-->>C2: P2,P3
    GC-->>C3: P4,P5
    Note over C1,C3: onPartitionsAssigned, resume fetching from committed offsets
```

1. The coordinator signals a rebalance (in heartbeat responses).
2. **Every member revokes all its partitions** (`onPartitionsRevoked`), commits offsets, and stops processing.
3. All members send `JoinGroup`. The coordinator waits for all known members (up to the rebalance timeout, which is `max.poll.interval.ms`).
4. One member (the group **leader**) receives the membership list and runs the **assignor** on the client side.
5. Members send `SyncGroup`. The coordinator distributes the assignment.
6. Members start fetching their partitions from the **last committed offsets** (`onPartitionsAssigned`).

**The whole group stops consuming during the rebalance**, even members whose partitions don't change. With many members or slow processing, rebalances take seconds to minutes, and frequent rebalances ("rebalance storms") stall consumption.

### Cooperative incremental rebalancing (KIP-429)

With `CooperativeStickyAssignor` (Kafka 2.4+):

- Members **keep their partitions** during the rebalance and continue processing them.
- Only the partitions that need to move are revoked, in a **second, follow-up rebalance**: members first report ownership, the assignor decides which partitions must move, those are revoked, and a second round assigns them to their new owners.
- Consumers whose assignment doesn't change are never interrupted.

```mermaid
sequenceDiagram
    participant C1 as Consumer 1 (P0,P1,P2)
    participant C2 as Consumer 2 (P3,P4,P5)
    participant C3 as Consumer 3 (joins)
    Note over C1,C3: Round 1: everyone keeps processing.<br/>Assignor decides P2 and P5 should move to C3
    C1->>C1: revoke only P2 (commit its offset)
    C2->>C2: revoke only P5
    Note over C1,C3: Round 2: assign P2 and P5 to C3
    C3->>C3: onPartitionsAssigned(P2,P5)
```

The default `partition.assignment.strategy` in Kafka 3.x is `[RangeAssignor, CooperativeStickyAssignor]`, meaning range is used unless all members support cooperative. Migrating a running group to cooperative-only requires a **two-step rolling bounce** (first add the cooperative assignor to the list, then remove the eager one).

### Assignors

| Assignor | Strategy | Notes |
|---|---|---|
| `RangeAssignor` | Per topic, contiguous ranges of partitions to consumers | Co-partitioned topics get the same consumer for the same partition number (useful for joins). Can be uneven across many topics |
| `RoundRobinAssignor` | Round-robin across all partitions | Even, but moves many partitions on change |
| `StickyAssignor` | Balanced, minimises movement | Eager protocol |
| `CooperativeStickyAssignor` | Sticky + cooperative protocol | Recommended for the classic protocol |

### Static membership (KIP-345)

Setting `group.instance.id` (a stable id per instance, such as the pod name in a StatefulSet) makes a member **static**:

- When a static member restarts within `session.timeout.ms`, it rejoins with the same id and **gets its old partitions back without a rebalance**.
- Graceful shutdowns of static members don't send LeaveGroup, so a rolling restart doesn't trigger a rebalance per pod.
- The trade-off: a genuinely dead static member is only detected after the session timeout, so its partitions sit unprocessed until then. Size `session.timeout.ms` to slightly exceed the typical restart time.

### The new consumer group protocol (KIP-848)

Kafka 4.0 made the **next-generation consumer rebalance protocol** generally available (`group.protocol=consumer` on the client):

- **Assignment moves to the broker** (the group coordinator runs server-side assignors such as `uniform` and `range`).
- Rebalancing is **fully incremental and per member**: no global synchronisation barrier. Each member reconciles toward its target assignment via heartbeats, revoking and acquiring partitions independently.
- No stop-the-world, much faster convergence, and simpler clients.
- Client-side assignors and some classic configurations (`partition.assignment.strategy`, `session.timeout.ms` and `heartbeat.interval.ms` on the client, which become broker-side group configs) don't apply. **Verify** client support (Java client 4.0+, other clients vary) and framework support (Spring Kafka version) before adopting.

## What happens when a consumer fails: walkthroughs

### Scenario 1: consumer crashes mid-batch (at-least-once commits)

```mermaid
sequenceDiagram
    participant C1 as Consumer 1 (P0)
    participant K as Partition P0
    participant GC as Coordinator
    participant C2 as Consumer 2
    C1->>K: poll → offsets 100-149
    C1->>C1: process 100-129, side effects done (DB writes)
    Note over C1: crash before commit (last committed = 100)
    GC->>GC: no heartbeat for session.timeout.ms (45 s)
    GC->>C2: rebalance → assign P0
    C2->>K: fetch from committed offset 100
    C2->>C2: re-process 100-129 (DUPLICATES), then 130-149
```

Effects: **P0 isn't consumed for up to `session.timeout.ms`** (lag builds), then records since the last commit are **redelivered**. Processing must be idempotent (see [Retries, DLQs and Idempotent Consumers](retries-dlq-idempotency.md)).

### Scenario 2: consumer too slow (poll interval exceeded)

1. Processing a batch of 500 records at 1 s each takes about 8 minutes, longer than `max.poll.interval.ms` (5 min).
2. The heartbeat thread notices and leaves the group. The coordinator rebalances. P0 goes to C2, which starts from the last committed offset.
3. C1 finishes its batch, tries to commit, and gets `CommitFailedException`. Its work on records after the last commit will be **repeated by C2**.
4. If C1 then polls again, it rejoins, triggering another rebalance. A cycle of rebalances and duplicates follows ("rebalance storm").

Fixes: reduce `max.poll.records`, speed up processing (batch DB writes, timeouts on remote calls), increase `max.poll.interval.ms` if processing is legitimately long, move heavy work to a pipeline that pauses partitions (`consumer.pause()`) while workers process, and keep error-handler retries short.

### Scenario 3: graceful shutdown during a deploy

1. On SIGTERM, the application stops the poll loop (Spring stops the listener container), finishes the current records, **commits offsets**, and calls `close()`, which sends LeaveGroup.
2. The coordinator rebalances immediately (no waiting for the session timeout). With cooperative or KIP-848 rebalancing, other members keep processing. With static membership, there may be no rebalance at all.
3. No duplicates if offsets were committed for everything processed.

In Kubernetes, the shutdown must fit within `terminationGracePeriodSeconds`. Otherwise SIGKILL turns a graceful shutdown into a crash (scenario 1).

### Scenario 4: a zombie consumer

C1 is paused (long GC, network partition) longer than the session timeout. Its partitions are reassigned to C2. C1 wakes up and, before it notices it lost the partitions, finishes processing its in-memory batch and writes side effects. Both C1 and C2 processed the same records. Its commit will fail (generation is stale), but **the side effects already happened**. Kafka's group generation protects offset commits, not your database. Idempotent processing (or fencing via transactions for Kafka outputs) is the defence.

## Rebalance listeners: committing at the right moment

```java
class CommitOnRevoke implements ConsumerRebalanceListener {
    private final KafkaConsumer<?, ?> consumer;
    private final Map<TopicPartition, OffsetAndMetadata> processed;   // offsets of fully processed records + 1

    CommitOnRevoke(KafkaConsumer<?, ?> consumer, Map<TopicPartition, OffsetAndMetadata> processed) {
        this.consumer = consumer;
        this.processed = processed;
    }

    @Override
    public void onPartitionsRevoked(Collection<TopicPartition> partitions) {
        // Called before losing ownership (still owned): commit what we finished so the next owner doesn't redo it
        Map<TopicPartition, OffsetAndMetadata> toCommit = new HashMap<>();
        for (TopicPartition tp : partitions) {
            OffsetAndMetadata o = processed.remove(tp);
            if (o != null) toCommit.put(tp, o);
        }
        if (!toCommit.isEmpty()) consumer.commitSync(toCommit);
    }

    @Override
    public void onPartitionsAssigned(Collection<TopicPartition> partitions) {
        // Initialise per-partition state; optionally seek to offsets stored externally (DB)
    }

    @Override
    public void onPartitionsLost(Collection<TopicPartition> partitions) {
        // Ownership already lost (session expired): do NOT commit; discard in-flight state
        partitions.forEach(processed::remove);
    }
}
```

Spring Kafka's listener containers do this for you (committing pending offsets on revocation according to the ack mode), and expose `ConsumerAwareRebalanceListener` for custom logic.

## Consumer lag

**Lag** = log end offset − committed offset, per partition. It's the most important consumer health metric.

- Monitor per group and partition (`kafka-consumer-groups.sh --describe --group ledger-service`, Burrow, Kafka exporter, Micrometer's `records-lag-max`).
- Alert on **growing lag** and on **lag in time** (age of the oldest unconsumed record), not just a static count.
- Growing lag on one partition only suggests a hot key or a poison message. Growing lag on all suggests insufficient consumers or a slow dependency.

## Scaling consumers

1. Add consumers up to the partition count (Kubernetes HPA on lag via KEDA is common).
2. Beyond that, increase partitions (with ordering implications) or parallelise inside the consumer while preserving per-key order (for example Confluent's Parallel Consumer, or hashing records by key into worker queues and committing only contiguous completed offsets).
3. Make processing faster: batch writes, async I/O, reduce per-record remote calls.

## Real-world backend examples

- **Ledger service:** 24 partitions, 6 pods with `concurrency=4` in Spring Kafka (24 consumers), cooperative sticky assignor, static membership via StatefulSet pod names, idempotent processing with an `processed_events` table.
- **A deploy causing 20 minutes of lag:** each pod restart triggered an eager rebalance that stopped all 24 consumers, and slow startup made it worse. Fixed with cooperative rebalancing, static membership and readiness tied to partition assignment.
- **Rebalance storm during a DB slowdown:** per-record DB calls with long blocking retries exceeded `max.poll.interval.ms`. Fixed with shorter retries, a smaller `max.poll.records`, pausing the container when the DB circuit breaker opened, and a DLT for persistent failures.

## Failure scenarios summary

| Event | Detection | Effect | Mitigation |
|---|---|---|---|
| Consumer process crash | Session timeout (45 s) | Partitions idle until detection, then redelivery since last commit | Idempotent processing, shorter session timeout if fast failover matters |
| Slow processing | `max.poll.interval.ms` | Kicked out, `CommitFailedException`, duplicates, possible storm | Smaller batches, faster processing, short retries, pause/resume |
| Graceful shutdown | LeaveGroup | Immediate rebalance, no duplicates if committed | Commit on revoke, cooperative rebalancing, static membership |
| Rolling deploy | Repeated join/leave | Many rebalances | Static membership, cooperative or KIP-848 protocol |
| Long GC pause | Session or poll timeout | Zombie processing | Idempotency, GC tuning |
| Partition count increased | Metadata refresh | Rebalance, new partitions consumed from `auto.offset.reset` position | Set `auto.offset.reset=earliest` for new partitions to avoid skipping records produced before the consumer noticed them |

## Common mistakes and misconceptions

- **"More consumers always means more throughput."** Not beyond the partition count.
- **"Heartbeats keep a slow consumer alive."** Not past `max.poll.interval.ms`.
- **Doing long blocking work between polls** without adjusting settings.
- **Committing in `onPartitionsLost`.**
- **Sharing a `KafkaConsumer` across threads.**
- **Assuming rebalances are rare.** Every deploy, scale event and slow batch triggers one.
- **Ignoring duplicates after rebalances.**

## Interview questions

<details>
<summary>1. How does a consumer group distribute partitions?</summary>

Consumers with the same `group.id` register with the group coordinator, and each partition of the subscribed topics is assigned to exactly one member. With the classic protocol a client-side leader runs the assignor (range, round-robin, sticky, cooperative sticky). With the KIP-848 protocol the broker computes assignments. Different groups consume independently with their own offsets. The number of active consumers is capped by the number of partitions.
</details>

<details>
<summary>2. What triggers a rebalance?</summary>

A member joining (new instance or restart), leaving (graceful shutdown sends LeaveGroup), being declared dead (no heartbeats within `session.timeout.ms`), being declared stuck (no poll within `max.poll.interval.ms`), subscription changes, and partition count changes for subscribed topics.
</details>

<details>
<summary>3. Walk through what happens during an eager rebalance.</summary>

The coordinator signals a rebalance. Every member revokes all its partitions (committing offsets in `onPartitionsRevoked`) and stops processing, then sends JoinGroup. Once all members have joined, the coordinator picks a leader and sends it the member list. The leader computes an assignment with the assignor and sends it in SyncGroup. Each member receives its partitions and resumes from the committed offsets. The whole group is paused for the duration.
</details>

<details>
<summary>4. How does cooperative rebalancing improve on eager?</summary>

Members keep their current partitions and keep processing during the rebalance. The assignor computes the target assignment, only partitions that must move are revoked from their current owners, and a follow-up rebalance assigns them to their new owners. Consumers whose partitions don't move are never interrupted, which drastically reduces pauses during scaling and deploys.
</details>

<details>
<summary>5. session.timeout.ms vs max.poll.interval.ms?</summary>

`session.timeout.ms` (45 s default) bounds how long the coordinator waits for heartbeats from the background thread, which detects crashed or partitioned consumers. `max.poll.interval.ms` (5 min default) bounds the time between `poll()` calls by the application thread, which detects consumers that are alive but stuck or too slow. Exceeding either removes the consumer from the group and triggers a rebalance.
</details>

<details>
<summary>6. Why do rebalances cause duplicate processing?</summary>

Partitions move to a new owner, which resumes from the last committed offset. Any records the previous owner processed after its last commit are processed again. A consumer that was kicked out for being slow may also finish its batch and write side effects after losing ownership. Committing on revocation narrows the window, but processing must be idempotent.
</details>

<details>
<summary>7. What is static membership?</summary>

Giving each consumer instance a persistent `group.instance.id`. When a static member restarts within the session timeout, it reclaims its previous assignment without triggering a rebalance, and graceful shutdowns don't send LeaveGroup. This prevents rebalance churn during rolling restarts, at the cost of slower detection of permanently failed members.
</details>

<details>
<summary>8. What does KIP-848 change?</summary>

It introduces a new consumer group protocol (GA in Kafka 4.0, `group.protocol=consumer`) where the broker computes assignments and each member reconciles incrementally through heartbeats, without the global JoinGroup/SyncGroup barrier. Rebalances no longer stop the world, converge faster and are simpler for clients. Client-side assignors no longer apply.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: After every deployment, consumer lag spikes for 15 minutes and duplicates appear in the ledger.</summary>

Each pod restart triggers eager rebalances that stop the whole group. Pods may also be killed before committing (grace period too short), causing redelivery. Fix: cooperative sticky assignor (or the KIP-848 protocol), static membership with pod-stable ids, graceful shutdown that commits within the termination grace period, readiness gates, and idempotent ledger writes so duplicates are harmless.
</details>

<details>
<summary>Scenario B: The consumer logs CommitFailedException repeatedly, and the group rebalances every few minutes.</summary>

Processing each poll batch exceeds `max.poll.interval.ms`. Measure per-record time and batch size. Reduce `max.poll.records`, make processing faster (batch DB operations, timeouts on remote calls), shorten blocking retries, and only then consider raising `max.poll.interval.ms`. If processing time varies widely, pause partitions while a worker processes and keep polling.
</details>

<details>
<summary>Scenario C: One partition's lag keeps growing while others are fine.</summary>

Either a hot key concentrates traffic on that partition, or a poison message is being retried forever, or the consumer for that partition is stuck on a slow dependency. Inspect the stuck offset (consumer group describe, logs), add a DLT and bounded retries for poison messages, and for hot keys consider re-keying or splitting the merchant's traffic.
</details>

## What an SDE-2 should know

- Group semantics: one consumer per partition per group, independent groups, partition count caps parallelism.
- The poll loop, key configs and the two failure detectors.
- Eager vs cooperative rebalancing step by step, assignors, static membership, KIP-848.
- Exactly what happens to offsets and side effects when consumers crash, slow down, shut down or become zombies.
- Rebalance listeners and committing on revoke vs lost.
- Lag monitoring and scaling strategies.

## Quick revision summary

- One partition → one consumer per group. Max parallelism = partitions.
- `poll()` returns ≤ 500 records. Process them within `max.poll.interval.ms` (5 min). Heartbeats from a background thread, `session.timeout.ms` 45 s.
- Eager: everyone revokes, JoinGroup, leader assigns, SyncGroup. Stop-the-world.
- Cooperative sticky: only moved partitions revoked, two rounds, no global pause.
- Static membership: restart without rebalance. KIP-848 (Kafka 4.0): broker-side, incremental.
- Crash → partitions idle until session timeout → redelivery from last commit. Slow → kicked out → `CommitFailedException` → duplicates.
- Commit in `onPartitionsRevoked`, never in `onPartitionsLost`. Processing must be idempotent.

## Sources

- Apache Kafka documentation, Consumer configs: https://kafka.apache.org/documentation/#consumerconfigs
- `KafkaConsumer` Javadoc (poll loop, threading, rebalance listeners, failure detection): https://kafka.apache.org/39/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html
- `ConsumerRebalanceListener` Javadoc: https://kafka.apache.org/39/javadoc/org/apache/kafka/clients/consumer/ConsumerRebalanceListener.html
- KIP-62, Allow consumer to send heartbeats from a background thread: https://cwiki.apache.org/confluence/display/KAFKA/KIP-62%3A+Allow+consumer+to+send+heartbeats+from+a+background+thread
- KIP-429, Kafka consumer incremental rebalance protocol: https://cwiki.apache.org/confluence/display/KAFKA/KIP-429%3A+Kafka+Consumer+Incremental+Rebalance+Protocol
- KIP-345, Introduce static membership protocol: https://cwiki.apache.org/confluence/display/KAFKA/KIP-345%3A+Introduce+static+membership+protocol+to+reduce+consumer+rebalances
- KIP-735, Increase default consumer session timeout: https://cwiki.apache.org/confluence/display/KAFKA/KIP-735%3A+Increase+default+consumer+session+timeout
- KIP-848, The next generation of the consumer rebalance protocol: https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol
- Apache Kafka documentation, Consumer rebalance protocol (operations, Kafka 4.0): https://kafka.apache.org/documentation/#consumer_rebalance_protocol
- Spring for Apache Kafka reference, Rebalance listeners: https://docs.spring.io/spring-kafka/reference/kafka/receiving-messages/rebalance-listeners.html
