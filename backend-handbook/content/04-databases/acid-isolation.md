# ACID and Transaction Isolation

**Priority: Must know.** Isolation levels are among the most-asked database topics, and the most often answered wrongly. You should be able to define each anomaly with a concrete example, map each level to the anomalies it prevents **in PostgreSQL and MySQL specifically** (they differ from the SQL standard and from each other), and choose the right technique to prevent lost updates and write skew in payment systems. Locking and MVCC mechanics are in [Locks, Deadlocks and MVCC](locks-mvcc.md).

## ACID

| Property | Meaning | Mechanism |
|---|---|---|
| **Atomicity** | All of a transaction's changes happen, or none do | Undo information (InnoDB undo log, PostgreSQL's MVCC versions). Rollback on error or crash |
| **Consistency** | A transaction moves the database from one valid state to another, as defined by constraints (PK, FK, unique, check) and application invariants | Constraints enforced by the DB, plus correct application logic. The "C" is partly the application's job |
| **Isolation** | Concurrent transactions don't interfere beyond what the isolation level allows | Locks, MVCC snapshots, serialization checks |
| **Durability** | Once committed, changes survive crashes | WAL / redo log flushed at commit (see [Relational Internals](relational-internals.md)) |

"Consistency" in ACID is different from "consistency" in CAP, which means linearizability across replicas (see [CAP and Consistency Models](../07-distributed-systems/cap-consistency.md)). Mixing them up is a common interview slip.

## Why isolation levels exist

Perfect isolation (serializability: every concurrent execution equals some serial order) costs concurrency. Databases offer weaker levels that permit specific anomalies in exchange for throughput. Your job is to know which anomalies your logic can tolerate.

## The anomalies

Use a bank-account example. Account A has balance 100.

### Dirty read

T2 reads data written by T1 that is not yet committed. T1 then rolls back, so T2 acted on data that never existed.

### Non-repeatable read (fuzzy read)

T1 reads A = 100. T2 updates A to 50 and commits. T1 reads A again and gets 50. The same row returned different values within one transaction.

### Phantom read

T1 runs `SELECT count(*) FROM payments WHERE merchant_id = 'm1' AND status = 'PENDING'` and gets 3. T2 inserts a new pending payment and commits. T1 repeats the query and gets 4. The *set* of rows matching a predicate changed.

### Lost update

Two transactions read the same value, modify it in the application, and write it back. One overwrites the other.

```mermaid
sequenceDiagram
    participant T1
    participant DB as balance = 100
    participant T2
    T1->>DB: SELECT balance (100)
    T2->>DB: SELECT balance (100)
    T1->>DB: UPDATE balance = 100 - 30 = 70, COMMIT
    T2->>DB: UPDATE balance = 100 - 50 = 50, COMMIT
    Note over DB: Final 50. The 30 debit is lost.<br/>Correct result: 20
```

This is **the most important anomaly for payments**, and it occurs at the default level of both PostgreSQL and MySQL when code does read-modify-write in the application.

### Read skew

T1 reads account A (100). T2 transfers 50 from A to B and commits. T1 reads B (now 150). T1 sees a total of 250 instead of 200, an inconsistent view across rows.

### Write skew

Two transactions read an overlapping set of rows, make decisions based on it, and write *different* rows, so each write is fine alone but together they violate an invariant.

Classic example: "at least one doctor must be on call". Two doctors on call, each requests leave at the same time. Each transaction checks "are at least 2 on call?" (yes), and each updates its own row to off-call. Both commit, and nobody is on call.

Payments example: a rule "total pending payouts per merchant must not exceed the available balance". Two payout requests each check the sum, each insert a new payout row. Both pass the check, and the total exceeds the balance.

Snapshot isolation (PostgreSQL Repeatable Read, MySQL Repeatable Read with plain reads) **does not prevent write skew**, because the two transactions write different rows and never conflict.

## SQL standard levels

| Level | Dirty read | Non-repeatable read | Phantom |
|---|---|---|---|
| Read Uncommitted | Possible | Possible | Possible |
| Read Committed | Prevented | Possible | Possible |
| Repeatable Read | Prevented | Prevented | Possible |
| Serializable | Prevented | Prevented | Prevented |

The standard's definitions are based on these three phenomena and are known to be incomplete (Berenson et al., "A Critique of ANSI SQL Isolation Levels", 1995, which defined snapshot isolation, lost update and write skew precisely). **Real engines implement these levels differently. In interviews, answer per engine.**

## PostgreSQL behaviour

PostgreSQL uses MVCC for all levels. Default: **Read Committed**.

| Level | Snapshot | Behaviour |
|---|---|---|
| Read Uncommitted | Same as Read Committed | PostgreSQL never allows dirty reads |
| **Read Committed** (default) | **New snapshot per statement** | Each statement sees data committed before it began. Non-repeatable reads, phantoms, read skew and **lost updates via read-modify-write in the app** are possible. An `UPDATE` that finds a row changed by a concurrent committed transaction re-evaluates its `WHERE` on the new version and proceeds |
| **Repeatable Read** | **One snapshot for the whole transaction** (snapshot isolation) | No non-repeatable reads, **no phantoms** (stronger than the standard requires). If you update or delete a row that a concurrent transaction modified and committed after your snapshot, you get `ERROR: could not serialize access due to concurrent update` and must **retry**. That prevents lost updates. **Write skew is still possible** |
| **Serializable** | Snapshot + **Serializable Snapshot Isolation (SSI)** | Tracks read/write dependencies between transactions and aborts one when a dangerous cycle could produce a non-serializable outcome (`could not serialize access due to read/write dependencies among transactions`, SQLSTATE `40001`). Prevents write skew. Requires retry logic. False positives are possible, and it costs some overhead |

## MySQL InnoDB behaviour

Default: **Repeatable Read**. InnoDB distinguishes two kinds of reads:

- **Consistent (non-locking) reads:** plain `SELECT` reads from a snapshot (read view) via undo logs.
- **Locking (current) reads:** `SELECT ... FOR UPDATE`, `SELECT ... FOR SHARE`, `UPDATE`, `DELETE` read the **latest committed version** and lock it, using **next-key locks** (record + gap) in Repeatable Read to block inserts into scanned ranges.

| Level | Behaviour |
|---|---|
| Read Uncommitted | Plain reads may see uncommitted data (dirty reads) |
| Read Committed | Fresh read view per statement. Locking reads use record locks only (no gap locks, except for FK and duplicate-key checks) |
| **Repeatable Read** (default) | **Read view created at the first consistent read** in the transaction and reused, so plain `SELECT`s are repeatable and don't see phantoms. Locking reads and writes see the latest committed data and take next-key locks, preventing phantom inserts into locked ranges. **But:** a plain read followed by an `UPDATE` does not detect that the row changed since the snapshot. The update applies to the latest version, so **lost updates via app-side read-modify-write are possible**, unlike PostgreSQL Repeatable Read |
| Serializable | Like Repeatable Read, but plain `SELECT`s become `SELECT ... FOR SHARE` when autocommit is off. Achieved with locking, so it causes more blocking and deadlocks rather than serialization-failure aborts |

A subtle MySQL Repeatable Read quirk: because plain reads use the snapshot but writes operate on the latest data, a transaction can update rows it cannot "see" in its snapshot, after which those rows become visible to it. This mixing of snapshot reads and current writes surprises people.

## Comparison: what actually prevents what

| Anomaly | PG Read Committed | PG Repeatable Read | PG Serializable | MySQL Read Committed | MySQL Repeatable Read | MySQL Serializable |
|---|---|---|---|---|---|---|
| Dirty read | No | No | No | No | No | No |
| Non-repeatable read | Yes | No | No | Yes | No (plain reads) | No |
| Phantom | Yes | No | No | Yes | No for plain reads; locking reads block inserts via gap locks | No |
| Lost update (app read-modify-write) | **Yes** | No (serialization error) | No | **Yes** | **Yes** | No (shared locks then deadlock or block) |
| Write skew | Yes | **Yes** | No | Yes | **Yes** | No |

("Yes" means the anomaly can occur.)

## Preventing lost updates: the techniques

In practice you rarely raise the isolation level globally. You choose a targeted technique.

### 1. Atomic update in SQL (best when possible)

```sql
UPDATE accounts
SET balance = balance - :amount, version = version + 1
WHERE id = :id AND balance >= :amount;
-- check affected rows: 0 means insufficient funds (or not found)
```

The read and the write happen in one statement under a row lock. No anomaly is possible, at any isolation level. Use this pattern whenever the logic can be expressed in SQL.

### 2. Pessimistic locking: SELECT ... FOR UPDATE

```sql
BEGIN;
SELECT balance FROM accounts WHERE id = :id FOR UPDATE;   -- blocks other writers and FOR UPDATE readers
-- application logic
UPDATE accounts SET balance = :newBalance WHERE id = :id;
COMMIT;
```

Concurrent transactions wait for the lock. Good under high contention when conflicts are likely. Costs: blocking, deadlock risk with multiple rows (lock in a consistent order), and held connections. In JPA: `@Lock(LockModeType.PESSIMISTIC_WRITE)`.

### 3. Optimistic locking: version column

```sql
UPDATE accounts SET balance = :newBalance, version = version + 1
WHERE id = :id AND version = :expectedVersion;
-- 0 rows updated means someone else changed it: reload and retry, or fail
```

No locks while the user or code "thinks", and conflicts are detected at write time. Good when conflicts are rare. JPA's `@Version` does this automatically and throws `OptimisticLockException` (Spring translates it to `ObjectOptimisticLockingFailureException`). Pair with a bounded retry.

### 4. Raise isolation for that transaction

PostgreSQL Repeatable Read turns lost updates into serialization errors that you retry. It's useful when logic is complex, but retry handling is mandatory.

## Preventing write skew

Write skew involves *different* rows, so row-level version checks don't catch it.

| Technique | How |
|---|---|
| **Serializable isolation** (PostgreSQL SSI) | The database detects the dependency cycle and aborts one transaction. Retry |
| **Lock the rows you read** | `SELECT ... FOR UPDATE` on the rows the decision depends on (all on-call doctors, the merchant's balance row) |
| **Materialise the conflict** | Introduce a single row that every conflicting transaction must update or lock, such as a `merchant_balances` row locked `FOR UPDATE` by every payout. This turns write skew into a simple row conflict |
| **Constraints** | Unique, check or exclusion constraints (PostgreSQL exclusion constraints prevent overlapping bookings) enforce the invariant in the database |

For a payouts invariant, the robust design is a balance row (or ledger account) updated atomically with a condition, so every payout must take the same row lock.

## Choosing an isolation level

| Situation | Recommendation |
|---|---|
| Typical OLTP service | Default level (PG Read Committed, MySQL Repeatable Read) plus atomic updates, optimistic or pessimistic locking where needed |
| Balance or inventory decrement | Atomic conditional `UPDATE`, or pessimistic lock |
| Edit forms, user-facing concurrent edits | Optimistic locking (`@Version`, `ETag`/`If-Match`) |
| Complex invariants across rows (limits, quotas) | PostgreSQL Serializable with retries, or materialise the conflict |
| Consistent multi-query read (reports, exports) | Repeatable Read (read-only) for one snapshot. Run on a replica if heavy |
| Migrations or batch jobs | Usually Read Committed with chunking, to avoid long snapshots |

## Retrying serialization failures

Serialization failures (SQLSTATE `40001`) and deadlocks (`40P01` in PostgreSQL, MySQL error 1213) are **expected** under higher isolation and contention. The **whole transaction** must be retried, not just the last statement:

```java
@Retryable(retryFor = {CannotAcquireLockException.class, ConcurrencyFailureException.class},
           maxAttempts = 3, backoff = @Backoff(delay = 50, multiplier = 2, random = true))
@Transactional(isolation = Isolation.SERIALIZABLE)
public void schedulePayout(PayoutRequest req) { ... }
```

The retry must wrap the transactional proxy (be outside it). Spring Retry's interceptor ordering handles this when both annotations sit on the same method, but **verify** the advice order in your configuration, or put the retry in a calling bean. Ensure side effects (HTTP calls, Kafka publishes) are not repeated on retry: keep them out of the transaction or make them idempotent. See [Transaction Management](../03-spring-boot/transactions.md).

## Real-world backend examples

- **Wallet debit:** `UPDATE wallets SET balance = balance - ? WHERE id = ? AND balance >= ?`, check the affected rows, and insert a ledger entry in the same transaction.
- **Order status transitions:** `UPDATE orders SET status = 'SHIPPED' WHERE id = ? AND status = 'PAID'`, a conditional transition that is safe under concurrency and idempotent for retries.
- **Seat or inventory reservation:** `SELECT ... FOR UPDATE SKIP LOCKED` to pick available units without contention (see [Locks, Deadlocks and MVCC](locks-mvcc.md)).
- **Daily limit check** ("total transfers today ≤ limit"): a write-skew risk. Lock a per-customer limits row, or keep a running total updated atomically with a check.

## Failure scenarios and edge cases

| Scenario | Cause | Fix |
|---|---|---|
| Balances drift under load | Lost updates from read-modify-write at default isolation | Atomic update, locking, or version checks |
| Limit exceeded by concurrent requests | Write skew | Lock the decision row, Serializable, or constraint |
| Spike of `40001` errors after enabling Serializable | Expected under contention | Retries with backoff, shorter transactions |
| Deadlocks under pessimistic locking | Inconsistent lock order | Lock rows in id order, keep transactions short |
| "Repeatable Read" report shows inconsistent totals in MySQL | Mixed locking and non-locking reads | Use only consistent reads in a read-only transaction |
| External call inside a serializable transaction is retried | Retry repeats the side effect | Move side effects out, make them idempotent |

## Performance considerations

- Higher isolation means more aborts (PostgreSQL SSI) or more blocking (MySQL Serializable).
- Long transactions at Repeatable Read hold old snapshots and cause bloat or history growth.
- Pessimistic locks hold connections while waiting. Under contention, pool exhaustion follows.
- Optimistic locking is cheap when conflicts are rare and expensive (retries) when they're common.

## Common mistakes and misconceptions

- **"Repeatable Read prevents phantoms" or "doesn't" as a general statement.** Depends on the engine (PostgreSQL prevents them, the standard doesn't require it, MySQL prevents them for consistent reads and uses gap locks for locking reads).
- **"Default isolation prevents lost updates."** Not in either engine for app-side read-modify-write.
- **"Serializable means no concurrency."** PostgreSQL's SSI is optimistic and allows concurrency, but aborts conflicting transactions.
- **"MySQL Repeatable Read is snapshot isolation."** Only for plain reads. Writes see current data.
- **Confusing ACID consistency with CAP consistency.**
- **Retrying only the failed statement instead of the transaction.**
- **Using `@Transactional(isolation = SERIALIZABLE)` without retries.**

## Interview questions

<details>
<summary>1. Explain dirty read, non-repeatable read and phantom read.</summary>

A dirty read is reading another transaction's uncommitted changes. A non-repeatable read is reading the same row twice in one transaction and getting different values because another transaction committed an update in between. A phantom is re-running a predicate query and getting a different set of rows because another transaction inserted or deleted matching rows.
</details>

<details>
<summary>2. What is a lost update, and does the default isolation level prevent it?</summary>

Two transactions read the same value, compute new values in the application, and write back. The second write overwrites the first. Neither PostgreSQL Read Committed nor MySQL Repeatable Read prevents it for this pattern. PostgreSQL Repeatable Read does, by aborting the second writer with a serialization error. Common fixes: atomic SQL updates, `SELECT ... FOR UPDATE`, or optimistic locking with a version column.
</details>

<details>
<summary>3. What is write skew and how do you prevent it?</summary>

Two transactions read overlapping data, each decides its write is safe based on what it read, and each writes a different row, so together they violate an invariant (both on-call doctors go off call). Snapshot isolation doesn't detect it because there is no write-write conflict. Prevent it with Serializable isolation (PostgreSQL SSI), by locking the rows the decision depends on, by materialising the conflict into a single row everyone updates, or with a database constraint.
</details>

<details>
<summary>4. How do PostgreSQL and MySQL differ at Repeatable Read?</summary>

PostgreSQL Repeatable Read is snapshot isolation: one snapshot for the whole transaction, no phantoms, and a serialization error if you update a row changed concurrently, which prevents lost updates. Write skew is still possible. MySQL Repeatable Read gives a snapshot for plain `SELECT`s, but locking reads and writes operate on the latest committed rows with next-key locks. It does not raise errors for concurrent modifications, so lost updates through read-then-write in application code are possible.
</details>

<details>
<summary>5. Optimistic vs pessimistic locking: when do you use each?</summary>

Pessimistic locking (`SELECT ... FOR UPDATE`) blocks competing writers up front and suits high contention, short transactions, and cases where a failed attempt is expensive. Optimistic locking (a version check at update time) doesn't block, suits low contention and long "think time" such as user edits, and requires handling conflicts by retrying or reporting. For counters and balances, an atomic conditional `UPDATE` is often better than both.
</details>

<details>
<summary>6. What does Serializable mean in PostgreSQL and how should applications handle it?</summary>

It guarantees the outcome equals some serial order of the committed transactions, implemented with SSI: snapshot isolation plus tracking of read/write dependencies, aborting a transaction when a dangerous structure appears. Applications must catch serialization failures (SQLSTATE 40001) and retry the whole transaction, keep transactions short, and avoid non-repeatable side effects inside them.
</details>

<details>
<summary>7. What does Consistency mean in ACID vs CAP?</summary>

In ACID, it means transactions preserve the database's integrity rules and invariants (constraints plus application logic). In CAP, it means linearizability: every read sees the most recent write across replicas. They are unrelated concepts.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Two concurrent refunds against the same payment both succeed, refunding more than the captured amount.</summary>

Each refund read the refundable amount, checked it, and inserted a refund row: a write-skew or lost-update pattern. Fix by serialising refunds per payment: `SELECT ... FOR UPDATE` on the payment row before computing the refundable amount, or keep a `refunded_amount` column updated atomically with `UPDATE payments SET refunded = refunded + ? WHERE id = ? AND refunded + ? <= captured`, checking the affected rows. Add idempotency keys for retries.
</details>

<details>
<summary>Scenario B: You enable PostgreSQL Serializable for transfers and see 5% of requests failing with serialization errors.</summary>

That's expected behaviour under contention. Add automatic retries of the whole transaction with jittered backoff, keep transactions short, make sure reads in the transaction use indexes (SSI tracks predicate locks at a coarser granularity on sequential scans, increasing false positives), and consider narrower techniques (atomic updates, row locks) for the hottest paths.
</details>

<details>
<summary>Scenario C: A nightly report in MySQL shows totals that don't add up when run during business hours.</summary>

If it runs multiple statements in autocommit mode, each sees a different state. Run it in a single read-only transaction at Repeatable Read using only consistent (non-locking) reads (`START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`), preferably on a replica to avoid long-lived snapshots affecting the primary.
</details>

## What an SDE-2 should know

- ACID properties and their mechanisms. ACID consistency vs CAP consistency.
- All six anomalies, with examples: dirty read, non-repeatable read, phantom, lost update, read skew, write skew.
- PostgreSQL and MySQL behaviour at each level, including defaults.
- Techniques for lost updates (atomic SQL, `FOR UPDATE`, version column) and write skew (Serializable, locking decision rows, materialised conflicts, constraints).
- Retrying serialization failures and deadlocks correctly.

## Quick revision summary

- Defaults: **PostgreSQL Read Committed**, **MySQL InnoDB Repeatable Read**.
- PG RR = snapshot isolation: no phantoms, lost updates become errors, write skew possible. PG Serializable = SSI, retry on 40001.
- MySQL RR: snapshot for plain reads, latest data + next-key locks for locking reads and writes. Lost updates possible.
- Lost update fixes: `UPDATE ... SET x = x - ? WHERE ... AND x >= ?`, `FOR UPDATE`, `@Version`.
- Write skew fixes: Serializable, lock what you read, materialise the conflict, constraints.
- Retry the whole transaction. Keep side effects out.

## Sources

- PostgreSQL documentation, Transaction isolation: https://www.postgresql.org/docs/current/transaction-iso.html
- PostgreSQL documentation, Explicit locking (`FOR UPDATE`): https://www.postgresql.org/docs/current/explicit-locking.html
- PostgreSQL wiki, Serializable Snapshot Isolation: https://wiki.postgresql.org/wiki/SSI
- MySQL 8.0 reference, Transaction isolation levels: https://dev.mysql.com/doc/refman/8.0/en/innodb-transaction-isolation-levels.html
- MySQL 8.0 reference, Consistent nonlocking reads: https://dev.mysql.com/doc/refman/8.0/en/innodb-consistent-read.html
- MySQL 8.0 reference, Locking reads: https://dev.mysql.com/doc/refman/8.0/en/innodb-locking-reads.html
- Berenson et al., "A Critique of ANSI SQL Isolation Levels" (1995): https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/
- Ports and Grittner, "Serializable Snapshot Isolation in PostgreSQL" (VLDB 2012): https://drkp.net/papers/ssi-vldb12.pdf
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 7 "Transactions" (book).
- Spring Framework reference, transaction isolation and propagation: https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/tx-propagation.html
