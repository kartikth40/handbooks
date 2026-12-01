# Consensus, Clocks and Leader Election

**Priority: Advanced.** You won't implement Raft, but knowing why consensus is needed, how Raft elects leaders and replicates a log, why majority quorums prevent split brain, and why wall clocks can't order events lets you reason about ZooKeeper, etcd, KRaft, MongoDB elections and distributed locks. It also explains several earlier chapters: [Kafka's KRaft](../06-kafka/kraft-compaction-streams.md), [MongoDB elections](../04-databases/mongodb.md), and [fencing tokens](../05-redis-caching/distributed-locks.md).

## Why consensus

Many problems reduce to getting several nodes to **agree on one value or one sequence of values** despite failures:

- **Leader election:** exactly one primary for a database, partition or job.
- **Atomic commit:** all participants commit or all abort.
- **Linearizable storage:** a replicated register or log that behaves like a single copy.
- **Membership and configuration:** which nodes are in the cluster, who owns which shard.
- **Locks and leases** with fencing.

Consensus properties: **agreement** (no two nodes decide differently), **validity** (the decided value was proposed), **termination** (non-failed nodes eventually decide), and integrity (decide once).

### FLP impossibility

Fischer, Lynch and Paterson (1985) proved that in a fully **asynchronous** system (no bounds on message delay or processing time), no deterministic algorithm can guarantee consensus if even **one process may crash**. Practical algorithms escape it by assuming **partial synchrony**: the network is eventually timely enough. They use timeouts for liveness, while staying **safe** (never deciding inconsistently) even when timing assumptions fail. Raft and Paxos are always safe and are live when the network behaves.

### Quorums and fault tolerance

With `n = 2f + 1` nodes, a majority quorum of `f + 1` tolerates `f` failures. Any two majorities overlap in at least one node, which is how decisions survive leader changes and why **split brain** is prevented: two partitions can't both have a majority.

| Cluster size | Majority | Tolerated failures |
|---|---|---|
| 3 | 2 | 1 |
| 4 | 3 | 1 (no gain over 3) |
| 5 | 3 | 2 |
| 7 | 4 | 3 |

Odd sizes are standard. Larger clusters tolerate more failures but make every write wait for more acknowledgements.

## Raft

Raft (Ongaro and Ousterhout, 2014) was designed to be understandable. It's used by etcd, Consul, CockroachDB, TiKV, Kafka's KRaft, RabbitMQ quorum queues, and others. MongoDB's replication protocol is Raft-like.

### Roles and terms

- Each node is a **follower**, **candidate** or **leader**.
- Time is divided into **terms**, numbered increasingly. Each term has at most one leader. Terms act as a logical clock: messages from an older term are rejected.

### Leader election

```mermaid
sequenceDiagram
    participant A as Node A (follower)
    participant B as Node B (follower)
    participant C as Node C (follower)
    Note over A,C: Leader of term 4 crashed. No heartbeats.
    A->>A: election timeout fires (randomised, e.g. 150–300 ms)
    A->>A: term = 5, become candidate, vote for self
    A->>B: RequestVote(term 5, lastLogIndex, lastLogTerm)
    A->>C: RequestVote(term 5, ...)
    B-->>A: vote granted (A's log is at least as up to date)
    Note over A: 2 of 3 votes = majority → leader for term 5
    A->>B: AppendEntries (heartbeat)
    A->>C: AppendEntries (heartbeat)
```

- Followers expect periodic heartbeats from the leader. If an **election timeout** elapses without one, a follower becomes a candidate, increments the term, votes for itself and requests votes.
- A node grants at most **one vote per term**, and only to a candidate whose log is **at least as up to date** as its own (the election restriction). This guarantees the new leader contains every committed entry.
- **Randomised timeouts** make split votes rare. If a vote splits, a new term and election follow.

### Log replication

```mermaid
sequenceDiagram
    participant Cl as Client
    participant L as Leader
    participant F1 as Follower 1
    participant F2 as Follower 2
    Cl->>L: command: SET x=5
    L->>L: append entry (term 5, index 42) to its log
    L->>F1: AppendEntries(index 42, prevIndex 41, prevTerm 5)
    L->>F2: AppendEntries(...)
    F1-->>L: success
    Note over L: replicated on a majority (L + F1) → entry 42 committed
    L->>L: apply to state machine
    L-->>Cl: OK
    L->>F2: (later) commit index = 42 in next AppendEntries
```

- The leader appends client commands to its log and replicates them with `AppendEntries`.
- An entry is **committed** once stored on a majority. Committed entries are durable across leader changes and are applied to each node's state machine in log order.
- `AppendEntries` includes the previous entry's index and term. Followers reject mismatches, and the leader backs up to find the point where logs agree, overwriting divergent uncommitted follower entries.

### Reads

A leader might be deposed without knowing it (network partition), so serving reads from local state could be stale. **Linearizable reads** need either a round of heartbeats confirming leadership (ReadIndex), or a **leader lease** (assuming bounded clock drift). etcd provides linearizable reads by default, with an option for faster "serializable" (possibly stale) reads. ZooKeeper reads are sequentially consistent by default and can be preceded by `sync()`.

### Membership changes

Changing the set of nodes safely requires joint consensus or single-server changes so that two disjoint majorities can never exist during the transition.

## Paxos and Zab (awareness)

- **Paxos** (Lamport): the classic consensus protocol, with proposers, acceptors and learners, in two phases (prepare/promise, accept/accepted). **Multi-Paxos** elects a stable leader to decide a sequence of values efficiently. It's proven and widely used (Google Chubby, Spanner), but notoriously hard to understand and implement fully.
- **Zab** (ZooKeeper Atomic Broadcast): ZooKeeper's protocol, similar in spirit to Raft (leader-based, epochs, majority acknowledgements).

## Leader election in applications

You rarely implement consensus. You **use** a system built on it:

| Mechanism | How |
|---|---|
| **ZooKeeper** | Ephemeral sequential znodes: the lowest sequence number is leader. Others watch their predecessor. The session expiring removes the znode (Apache Curator's `LeaderLatch`/`LeaderSelector` recipes) |
| **etcd** | Leases + campaign API. Leadership tied to a lease kept alive by the leader |
| **Kubernetes Lease objects** | Used by controllers and by client-go leader election. A holder renews the lease. Spring Cloud Kubernetes offers leader election on top |
| **Database** | A row with holder and expiry updated with conditional updates, or advisory locks (simpler, single point of the DB) |
| **Kafka consumer group** | A topic with one partition and a consumer group: only one consumer at a time owns it |

**Leases are time-based**, so a paused former leader can still act after its lease expired. Protected resources need **fencing tokens** (lease revision, term, epoch) to reject stale leaders, exactly like distributed locks (see [Distributed Locks](../05-redis-caching/distributed-locks.md)). Kafka's controller and producer epochs, Raft terms and MongoDB terms are all fencing mechanisms.

## Time and clocks

### Physical clocks are unreliable

- **Time-of-day clocks** (`System.currentTimeMillis()`, `Instant.now()`) are synchronised by NTP, can **jump** backwards or forwards on correction, and drift between corrections. Skew of milliseconds is typical in data centres, more across regions or with misconfigured NTP. Leap seconds have historically caused outages.
- **Monotonic clocks** (`System.nanoTime()`) only move forward and are right for **measuring durations** (timeouts, elapsed time), but are meaningless across machines.

Consequences:

- Never use wall-clock timestamps from different machines to decide **which event happened first** (last-write-wins with skewed clocks drops newer writes).
- Use monotonic time for timeouts, rate limiting windows and lease durations within a process.
- Lease-based protocols assume bounded drift, which must be configured conservatively.

### Logical clocks

**Lamport clocks** (1978): each process keeps a counter, increments it on each event, attaches it to messages, and on receipt sets `counter = max(local, received) + 1`. If A happened-before B, then `L(A) < L(B)`. The converse isn't true: Lamport timestamps give a total order consistent with causality (with a tie-breaker) but can't detect concurrency.

**Vector clocks:** each process keeps a vector of counters, one per process. Comparing vectors tells you whether one event happened-before another or whether they're **concurrent**. Used for conflict detection (Dynamo-style stores, version vectors). They grow with the number of participants.

**Hybrid logical clocks (HLC):** combine physical time with a logical counter, staying close to wall time while preserving causality. Used by CockroachDB, YugabyteDB and MongoDB's cluster time.

### TrueTime (Spanner)

Google Spanner's **TrueTime** API returns an interval `[earliest, latest]` guaranteed to contain the true time, using GPS and atomic clocks in every data centre, with uncertainty of a few milliseconds. A transaction **waits out the uncertainty** ("commit wait") before reporting commit, so commit timestamps reflect real-time order globally, giving external consistency (strict serializability). It's the PC/EC trade-off from [CAP and PACELC](cap-consistency.md) made concrete: consistency paid for in latency and special hardware.

## Real-world backend examples

- **KRaft controller quorum** of 3 nodes elects the active controller with Raft and replicates the metadata log (see [KRaft](../06-kafka/kraft-compaction-streams.md)).
- **MongoDB replica set** elections use terms and majorities. `w: majority` writes are committed in the Raft sense and survive elections.
- **Patroni** uses etcd (or Consul or ZooKeeper) to hold the PostgreSQL leader key with a TTL, so only the node holding it acts as primary.
- **Singleton outbox relay** using a Kubernetes Lease, with the relay still idempotent because leases can overlap briefly.
- **Event ordering across services:** using a per-aggregate version (a logical clock) instead of timestamps to order updates.

## Interview questions

<details>
<summary>1. Why do distributed systems need consensus?</summary>

To make multiple nodes agree on a single value or sequence despite crashes and unreliable networks: electing exactly one leader, committing transactions atomically, keeping replicated state machines consistent, managing membership and configuration, and implementing locks with fencing. Without it, failover can produce two leaders or lose committed data.
</details>

<details>
<summary>2. How does Raft elect a leader and replicate the log?</summary>

Followers expect heartbeats from the leader. When a randomised election timeout passes without one, a follower becomes a candidate, increments the term and requests votes. Nodes vote once per term and only for candidates whose logs are at least as up to date as theirs, and a majority makes it leader. The leader appends client commands to its log and replicates them via AppendEntries with consistency checks. An entry is committed once a majority stores it, then it's applied in order to every node's state machine.
</details>

<details>
<summary>3. Why do quorum-based systems use an odd number of nodes?</summary>

A majority of `2f + 1` nodes tolerates `f` failures, and adding one more node to make an even number doesn't increase the failures tolerated (4 nodes still tolerate only 1) while increasing the quorum size. Majorities also prevent split brain, because two disjoint partitions can't both hold a majority.
</details>

<details>
<summary>4. What does the FLP result say, and how do real systems cope?</summary>

In a fully asynchronous system with even one possible crash, no deterministic algorithm can guarantee that consensus terminates. Real systems assume partial synchrony: they use timeouts and randomisation for progress (liveness) when the network is reasonably timely, while guaranteeing safety at all times.
</details>

<details>
<summary>5. Why can't you order events with wall-clock timestamps?</summary>

Clocks on different machines drift and get corrected by NTP, sometimes jumping backward, so skew of milliseconds or more is normal. An event with a lower timestamp may actually have happened later, so last-write-wins with timestamps can discard newer data. Use logical clocks (Lamport, vector, hybrid), per-aggregate version numbers, or a single sequencer. Use monotonic clocks for measuring durations.
</details>

<details>
<summary>6. Lamport clocks vs vector clocks?</summary>

Lamport clocks give each event a number consistent with causality (if A happened-before B, A's number is smaller), producing a total order, but they can't tell whether two events were concurrent. Vector clocks keep a counter per node and can determine whether one event causally precedes another or whether they're concurrent, at the cost of size proportional to the number of nodes.
</details>

<details>
<summary>7. How do leader leases go wrong, and what prevents damage?</summary>

A leader paused longer than its lease (GC, VM freeze) may resume and act as leader after another node took over, or clock drift may make leases overlap. Prevent damage with fencing: every leadership term carries a monotonically increasing token (term, epoch, lease revision), and resources reject operations with older tokens.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Two instances of the settlement scheduler both believed they were leader and ran the nightly payout job twice.</summary>

Leader election with leases can produce two leaders when the old leader pauses (GC, network) past its lease and keeps acting. Fixes: use a consensus-backed lock (etcd, ZooKeeper, Kubernetes Lease) with **fencing tokens** checked by the resource (the payout table rejects writes with an older epoch), make the job idempotent (payout batch keyed by date and merchant with a unique constraint), and have the leader verify its lease before each side effect.
</details>

<details>
<summary>Scenario B: An audit view sorts events from several services by timestamp, and a refund appears before the payment it refunds.</summary>

Clocks on different machines are skewed by milliseconds or more, so wall-clock timestamps from different services don't give causal order. Order by causality instead: a per-entity sequence number assigned by the owner (payment version), Kafka offsets within a partition keyed by payment ID, or hybrid logical clocks. Display timestamps for humans, but don't use them for correctness.
</details>

## What an SDE-2 should know

- What consensus provides and where it's used (elections, metadata, locks).
- Majority quorums, odd cluster sizes and split-brain prevention.
- Raft at the level of terms, elections, the election restriction, log replication and commit.
- FLP in one sentence, and how partial synchrony is assumed.
- Using ZooKeeper, etcd or Kubernetes Leases for leader election, plus fencing.
- Wall vs monotonic clocks, Lamport and vector clocks, HLC, TrueTime.

## Quick revision summary

- Consensus = agreement despite failures. Used for leaders, metadata, atomic commit, locks.
- `2f + 1` nodes tolerate `f` failures. Majorities overlap, so no split brain.
- Raft: terms, randomised election timeouts, one vote per term, most up-to-date log wins, commit on majority.
- FLP: no guaranteed termination in pure asynchrony. Real systems use timeouts and stay safe.
- Leases need fencing tokens (terms, epochs).
- Wall clocks drift and jump. Monotonic for durations. Lamport/vector/HLC for ordering. TrueTime waits out uncertainty.

## Sources

- Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm (Raft)" (USENIX ATC 2014): https://raft.github.io/raft.pdf
- The Raft consensus algorithm website (visualisation and resources): https://raft.github.io/
- Fischer, Lynch and Paterson, "Impossibility of Distributed Consensus with One Faulty Process" (1985): https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf
- Leslie Lamport, "Time, Clocks, and the Ordering of Events in a Distributed System" (1978): https://lamport.azurewebsites.net/pubs/time-clocks.pdf
- Leslie Lamport, "Paxos Made Simple" (2001): https://lamport.azurewebsites.net/pubs/paxos-simple.pdf
- Corbett et al., "Spanner: Google's Globally-Distributed Database" (OSDI 2012): https://research.google/pubs/spanner-googles-globally-distributed-database-2/
- Kulkarni et al., "Logical Physical Clocks" (hybrid logical clocks): https://cse.buffalo.edu/tech-reports/2014-04.pdf
- etcd documentation, API guarantees (linearizable reads): https://etcd.io/docs/latest/learning/api_guarantees/
- Apache Curator, Leader election recipes: https://curator.apache.org/docs/recipes-leader-election/
- Kubernetes documentation, Leases: https://kubernetes.io/docs/concepts/architecture/leases/
