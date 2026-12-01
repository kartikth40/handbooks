# CAP, PACELC and Consistency Models

**Priority: Must know.** CAP is the most quoted and most misquoted theorem in backend interviews. You should state it precisely, explain why "pick two of three" is misleading, extend it with PACELC, and, more usefully, describe the spectrum of consistency models (linearizable, causal, read-your-writes, eventual) and which ones your systems actually provide. Database-specific replication is in [Replication, Partitioning and Sharding](../04-databases/replication-sharding.md), and isolation levels (a different axis) in [ACID and Isolation](../04-databases/acid-isolation.md).

## Why distributed systems are hard

Once data lives on more than one machine, you face:

- **Unreliable networks:** messages can be delayed, lost, duplicated or reordered. A timeout doesn't tell you whether the other side processed the request.
- **Partial failures:** some nodes fail while others continue. You can't distinguish a slow node from a dead one.
- **Unreliable clocks:** machines disagree about the time (see [Consensus, Clocks and Leader Election](consensus-time.md)).
- **No global state:** every node sees a possibly outdated view.

Consistency models describe what guarantees you get about reads and writes despite all this.

## The CAP theorem

Formulated by Eric Brewer (2000) and proved by Gilbert and Lynch (2002). For a replicated data store:

| Property | Precise meaning in the theorem |
|---|---|
| **C**onsistency | **Linearizability**: every read returns the most recent completed write, as if there were a single copy |
| **A**vailability | Every request received by a **non-failing node** must get a **non-error response** (eventually) |
| **P**artition tolerance | The system keeps operating despite arbitrary message loss between nodes |

**The theorem:** in the presence of a network partition, a system must choose between consistency and availability.

```mermaid
flowchart LR
    subgraph Side A
      N1[(Node 1)]
      CA[Client A]
    end
    subgraph Side B
      N2[(Node 2)]
      CB[Client B]
    end
    N1 x--x|partition| N2
    CA -->|write balance = 50| N1
    CB -->|read balance?| N2
```

Client A writes to node 1. Node 2 can't receive it. When client B reads from node 2:

- **Choose C (CP):** node 2 refuses or blocks (error or timeout), sacrificing availability.
- **Choose A (AP):** node 2 answers with the old value, sacrificing consistency.

### Why "pick two out of three" is misleading

- **Partitions are not optional.** Networks fail, so P isn't something you give up. A "CA" system is just one that hasn't decided what to do when a partition happens (or runs on a single node).
- The choice applies **only during a partition**, and can be made **per operation** (strong reads for balances, eventual reads for a product catalogue).
- CAP's C is **linearizability only**, and its A is a very strong definition (every non-failing node responds). Most real systems are neither perfectly CP nor perfectly AP in CAP's formal sense.
- CAP says nothing about **latency**, which dominates real design decisions.

Brewer himself wrote "CAP Twelve Years Later" (2012) to correct the "two of three" reading.

### Classifying real systems (loosely)

| System | Under partition | Notes |
|---|---|---|
| ZooKeeper, etcd, Consul (Raft/ZAB) | **CP**: the minority side can't serve writes (and etcd can't serve linearizable reads) | Majority quorum required |
| Relational primary + synchronous replica | CP-ish: writes block if the sync replica is unreachable (unless configured to fall back to async) | |
| Relational primary + async replicas | Writes on the primary side. Replica reads stay available but stale | Failover can lose acknowledged writes |
| MongoDB (majority write concern, primary reads) | CP-ish: the minority side has no primary | Secondary reads trade consistency for availability |
| Cassandra, DynamoDB (default reads) | **AP**: tunable. `QUORUM` reads and writes behave more consistently | |
| Redis Cluster | Neither: can lose acknowledged writes | See [Redis persistence and replication](../05-redis-caching/persistence-replication.md) |
| Kafka (acks=all, min ISR 2) | CP-ish per partition: writes fail if the ISR shrinks below min | See [Kafka Architecture](../06-kafka/architecture.md) |

## PACELC

Daniel Abadi's extension (2010, published 2012): **if** there is a **P**artition, choose between **A**vailability and **C**onsistency; **E**lse (normal operation), choose between **L**atency and **C**onsistency.

The "else" half is the everyday trade-off: synchronous replication to a quorum (or across regions) adds latency to every write. Asynchronous replication is fast but readers can see stale data.

| System | PACELC | Meaning |
|---|---|---|
| DynamoDB, Cassandra (default) | PA/EL | Favour availability and latency |
| Spanner, CockroachDB | PC/EC | Consistency always, paying latency (consensus per write, TrueTime waits in Spanner) |
| MongoDB (majority, primary reads) | PC/EC (tunable) | |
| PostgreSQL with async replicas | Partition: depends on failover. Else: EL for replica reads, EC for primary reads | |

## Consistency models

CAP's binary C vs A hides a spectrum. From strongest to weakest:

```mermaid
flowchart TB
    SS[Strict serializability<br/>serializable + linearizable] --> L[Linearizability]
    SS --> S[Serializability]
    L --> SC[Sequential consistency]
    SC --> CC[Causal consistency]
    CC --> RYW[Read-your-writes]
    CC --> MR[Monotonic reads]
    CC --> MW[Monotonic writes]
    CC --> WFR[Writes-follow-reads]
    RYW & MR & MW & WFR --> EC[Eventual consistency]
```

### Linearizability (strong consistency, atomic consistency)

- Every operation appears to take effect **atomically at a single point** between its invocation and its response, consistent with real time.
- Once a write completes, every later read (by anyone) sees it or a newer value. No going back in time.
- Needed for: leader election, locks, uniqueness constraints (two users can't both claim the same username), account balances checked before debit, "compare-and-set" operations.
- Cost: coordination (consensus or a single leader on the critical path), which means latency and unavailability during partitions.

### Serializability (a different axis)

- A property of **transactions over multiple objects**: the outcome equals some serial order of transactions. It says nothing about real-time order.
- Linearizability is about **single objects** and real time.
- **Strict serializability** combines both (Spanner calls it external consistency).

Confusing these two is a common interview mistake.

### Sequential consistency

All nodes see all operations in the **same order**, consistent with each client's program order, but not necessarily real-time order. ZooKeeper provides sequential consistency for reads by default (a client may read from a lagging follower, but in order). `sync()` forces it to catch up.

### Causal consistency

Operations that are **causally related** (one could have influenced the other: reading a value then writing based on it, a reply after a post) are seen by everyone in that order. Concurrent, unrelated operations can be seen in different orders. It's the strongest model that remains available during partitions, which makes it attractive. Implemented with dependency tracking (version vectors, causal tokens). MongoDB's causally consistent sessions are an example.

### Session guarantees

Practical guarantees for one client's session, often all an application needs:

| Guarantee | Meaning | Violation example | Typical implementation |
|---|---|---|---|
| **Read-your-writes** | A client sees its own writes | User updates their address, refreshes, sees the old one (read from a lagging replica) | Read from the primary after a write, or route the session to a replica that has caught up to the write's position (LSN, GTID, cluster time) |
| **Monotonic reads** | Reads never go backwards in time | Refresh shows a newer value, the next refresh an older one (different replicas) | Sticky replica per session, or position tokens |
| **Monotonic writes** | A client's writes apply in the order issued | Two updates applied out of order | Single leader, sequence numbers |
| **Writes-follow-reads** | A write made after reading a value is ordered after that value's write | A reply is visible before the comment it answers | Causal tracking |

### Eventual consistency

If no new writes occur, all replicas **eventually converge** to the same value. No guarantee about what you read in the meantime: stale, out of order, possibly different on each read. It's very weak alone but cheap and highly available. **Strong eventual consistency** (CRDTs) adds: replicas that received the same updates are in the same state, without coordination or conflicts.

## Choosing consistency per use case (payments example)

| Data / operation | Required model | Why |
|---|---|---|
| Debit account balance, check limits | Linearizable (single leader, transactional, locked or conditional update) | Overdrafts and double spending otherwise |
| Idempotency key check | Linearizable uniqueness (DB unique constraint) | Duplicate charges otherwise |
| User viewing their own recent payment | Read-your-writes | Confusion and support tickets otherwise |
| Transaction history listing | Monotonic reads + eventual | Small staleness acceptable |
| Merchant analytics dashboard | Eventual | Minutes of staleness fine |
| Product catalogue, FX display rates | Eventual with bounded staleness | |
| Notification counters, likes | Eventual / CRDT | |

The principle: **pay for strong consistency where an invariant would otherwise break, and use weaker models elsewhere for latency, availability and cost.**

## Real-world backend examples

- **Payment API after write:** after `POST /payments`, the client immediately calls `GET /payments/{id}`. If GETs are served from replicas, route reads for recently written ids (or for the same session, for a few seconds) to the primary to provide read-your-writes.
- **Ledger:** strongly consistent single-leader PostgreSQL with synchronous standby. Projections for dashboards are eventually consistent via Kafka.
- **Global user profile service:** multi-region, eventually consistent replication with last-write-wins on fields, acceptable because conflicting concurrent edits are rare and low-stakes.
- **Username or merchant handle registration:** must be linearizable (unique constraint in a single database, or a consensus store), never a check-then-insert on replicas.

## Failure scenarios and edge cases

| Scenario | What breaks | Mitigation |
|---|---|---|
| Read from replica right after write | Read-your-writes | Primary reads for fresh writes, position-aware routing |
| Load balancer spreads a user across replicas | Monotonic reads | Session stickiness |
| Async failover | Acknowledged writes lost: linearizability violated | Sync or quorum replication for critical data |
| Network partition between regions | Either errors (CP) or divergent data (AP) | Decide per operation. Conflict resolution for AP data |
| Clock-based "latest wins" across nodes | Lost updates due to clock skew | Logical versions, CRDTs, single writer |

## Common mistakes and misconceptions

- **"Pick any two of C, A, P."** P is mandatory in distributed systems.
- **"CAP consistency = ACID consistency."** CAP C is linearizability. ACID C is invariant preservation.
- **"Serializable means linearizable."** Different properties.
- **"Eventual consistency means data will be wrong."** It means temporarily stale. Many features are fine with it.
- **"NoSQL is AP, SQL is CP."** Configuration and topology decide, not the category.
- **Ignoring latency (PACELC's "else")**, which matters every day, not just during partitions.

## Interview questions

<details>
<summary>1. State the CAP theorem precisely.</summary>

For a replicated data store, when a network partition occurs, the system cannot guarantee both linearizable consistency (every read sees the latest completed write) and availability (every request to a non-failing node gets a non-error response). It must either refuse some requests to stay consistent, or answer with possibly stale data to stay available. When there's no partition, both can be provided. The trade-off then shifts to latency vs consistency (PACELC).
</details>

<details>
<summary>2. Why is "choose two of three" misleading?</summary>

Partitions happen whether you like it or not, so partition tolerance isn't a choice. The real choice is C vs A during a partition, and it can be made per operation and tuned rather than being a fixed label for the system. CAP's definitions are also narrow (linearizability, total availability) and ignore latency, which drives most design decisions.
</details>

<details>
<summary>3. What is PACELC?</summary>

An extension of CAP: if there's a Partition, choose Availability or Consistency; Else, choose Latency or Consistency. It captures that even without failures, stronger consistency (synchronous or quorum replication, consensus) costs latency on every operation. DynamoDB and Cassandra are typically PA/EL. Spanner and CockroachDB are PC/EC.
</details>

<details>
<summary>4. Linearizability vs serializability?</summary>

Linearizability is a recency guarantee on single objects: operations appear atomic at a point between start and end, consistent with real-time order. Serializability is an isolation guarantee on multi-object transactions: the result equals some serial execution, not necessarily matching real time. Strict serializability provides both.
</details>

<details>
<summary>5. What is read-your-writes consistency and how do you provide it with read replicas?</summary>

A guarantee that a client always sees its own previous writes. With asynchronous replicas you provide it by reading from the primary for a short time after a client's write (or for data the client just wrote), by tracking the write's log position (LSN, GTID, cluster time) and reading only from replicas that have reached it, or by sticking the session to the primary.
</details>

<details>
<summary>6. Where in a payment system do you need strong consistency?</summary>

Balance checks and debits, credit or limit enforcement, idempotency key uniqueness, payment state transitions (no double capture), and anything with an invariant across concurrent writers. Histories, dashboards, notifications and search can be eventually consistent.
</details>

<details>
<summary>7. What is causal consistency and why is it interesting?</summary>

It guarantees that causally related operations are seen in the same order by all nodes, while unrelated concurrent operations may be seen in different orders. It's the strongest consistency model that can remain available during network partitions, so it offers intuitive behaviour (replies after posts, reads reflecting writes they depend on) without the availability cost of linearizability.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Users report that after changing their payout bank account, the app sometimes shows the old account for a few seconds, and once a payout went to the old account.</summary>

Two problems. Display staleness: reads go to async replicas, so provide read-your-writes (primary reads after updates, or position-aware routing). The payout using the old account is a correctness bug: the payout service read the bank account from a replica or a cache. Decisions with financial impact must read from the primary (or the source of truth with appropriate locking) at execution time, and ideally the payout should snapshot the account details with a version in the same transaction that schedules it.
</details>

<details>
<summary>Scenario B: The team is deciding whether a multi-region active-active setup for the wallet service is possible.</summary>

Active-active means accepting writes in multiple regions. During a cross-region partition, that's the AP side: both regions accept debits and the same balance can be spent twice. Options: a single write region per wallet (home region, with failover), or a globally consistent database (Spanner, CockroachDB) paying cross-region consensus latency on each write. For wallets, the invariant (no overspending) usually forces CP for writes, with eventually consistent read replicas in other regions.
</details>

## What an SDE-2 should know

- CAP stated precisely, its limits, and PACELC.
- The consistency models, especially linearizability, causal, session guarantees and eventual consistency.
- Linearizability vs serializability.
- How to choose consistency per operation, with payment examples.
- How replicas break session guarantees and how to restore them.

## Quick revision summary

- CAP: during a partition, choose linearizable consistency or availability. P is not optional.
- PACELC: else, latency vs consistency.
- Linearizable = single-copy, real-time recency. Serializable = transactions in some serial order. Strict = both.
- Causal = related ops ordered. Strongest model available under partition.
- Session guarantees: read-your-writes, monotonic reads, monotonic writes, writes-follow-reads.
- Eventual = converge when writes stop.
- Strong consistency for money invariants. Eventual for views.

## Sources

- Gilbert and Lynch, "Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services" (2002): https://users.ece.cmu.edu/~adrian/731-sp04/readings/GL-cap.pdf
- Eric Brewer, "CAP Twelve Years Later: How the 'Rules' Have Changed" (2012): https://www.infoq.com/articles/cap-twelve-years-later-how-the-rules-have-changed/
- Daniel Abadi, "Consistency Tradeoffs in Modern Distributed Database System Design" (IEEE Computer, 2012): https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf
- Herlihy and Wing, "Linearizability: A Correctness Condition for Concurrent Objects" (1990): https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf
- Terry et al., "Session Guarantees for Weakly Consistent Replicated Data" (1994): https://www.cs.utexas.edu/users/dahlin/Classes/GradOS/papers/SessionGuaranteesPDIS.pdf
- Jepsen, Consistency models: https://jepsen.io/consistency
- Martin Kleppmann, "Please stop calling databases CP or AP": https://martin.kleppmann.com/2015/05/11/please-stop-calling-databases-cp-or-ap.html
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 9 (book).
