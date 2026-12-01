# Locks, Deadlocks and MVCC

**Priority: Must know.** This chapter explains the machinery behind [isolation levels](acid-isolation.md): how MVCC lets readers and writers avoid blocking each other, which locks writers take, why MySQL locks gaps, how deadlocks form and get resolved, and the lock-related production incidents you should be able to diagnose (DDL lock queues, hot rows, idle transactions).

## MVCC: multi-version concurrency control

### What it is and why it exists

With pure locking, a reader takes a shared lock and blocks writers, and a writer takes an exclusive lock and blocks readers. Throughput collapses under mixed workloads. **MVCC keeps multiple versions of a row** so a reader can see a consistent snapshot of committed data while writers create new versions. The headline property:

> **Readers don't block writers, and writers don't block readers.** Writers still block other writers on the same row.

### Snapshots and visibility

A **snapshot** records which transactions had committed at a point in time. When a transaction reads a row, the engine picks the newest version that is visible to its snapshot: created by a transaction committed before the snapshot, and not deleted by one committed before it.

When the snapshot is taken depends on the isolation level: per statement in Read Committed, once per transaction in Repeatable Read (PostgreSQL: at the first statement; InnoDB: at the first consistent read). Details in [ACID and Isolation](acid-isolation.md).

### PostgreSQL implementation

```mermaid
flowchart LR
    subgraph Heap page
      V1["Tuple v1<br/>balance=100<br/>xmin=500 xmax=610"]
      V2["Tuple v2<br/>balance=70<br/>xmin=610 xmax=0"]
    end
    V1 -- "t_ctid points to newer version" --> V2
```

- Every tuple has `xmin` (creating transaction id) and `xmax` (deleting or updating transaction id, 0 if live).
- `UPDATE` = mark the old tuple's `xmax` and insert a new tuple with `xmin` = current transaction. `DELETE` = set `xmax`.
- A snapshot contains `xmin`/`xmax` boundaries and the list of in-progress transaction ids. Visibility is computed per tuple, using commit status from the commit log (`pg_xact`) and hint bits cached on tuples.
- Old versions stay in the table until **VACUUM** removes them once no snapshot can see them. Long-running transactions hold back that horizon, causing **bloat** (see [Relational Internals](relational-internals.md)).
- 32-bit transaction ids wrap around, hence **freezing**.

### InnoDB implementation

- The clustered index holds the **latest** version of each row, with hidden columns `DB_TRX_ID` (last modifying transaction) and `DB_ROLL_PTR` (pointer into the undo log).
- `UPDATE` modifies the row in place and writes the previous version into the **undo log**, forming a version chain.
- A **read view** lists active transactions at creation. A consistent read walks the undo chain backwards until it finds a version visible to the read view.
- **Purge** threads discard undo records no longer needed by any read view. Long transactions increase the **history list length** and make reads walk longer chains.

| | PostgreSQL | InnoDB |
|---|---|---|
| Where old versions live | In the table (heap) | In the undo log |
| Latest version location | Anywhere (newest tuple in the chain) | Always in the clustered index |
| Cleanup | VACUUM / autovacuum | Purge threads |
| Cost of long transactions | Table and index bloat | Undo growth, slower reads |
| Index entries per version | New version may need new index entries (unless HOT) | Secondary indexes are updated when indexed columns change, with delete-marking |

## Lock types

MVCC handles reads. Writes still need locks.

### Row-level locks

**PostgreSQL** row lock modes (strongest to weakest):

| Clause | Lock | Blocks | Used by |
|---|---|---|---|
| `FOR UPDATE` | Exclusive row lock | All other row locks | `DELETE`, `UPDATE` of key columns, explicit locking |
| `FOR NO KEY UPDATE` | Slightly weaker | `FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE` | Ordinary `UPDATE` of non-key columns |
| `FOR SHARE` | Shared | Writers | Explicit |
| `FOR KEY SHARE` | Weakest | Only `FOR UPDATE` (key changes, deletes) | **Foreign key checks** on the referenced row |

The `KEY SHARE` / `NO KEY UPDATE` split exists so that inserting a child row (which locks the parent `FOR KEY SHARE`) doesn't block ordinary updates of the parent. PostgreSQL stores row locks in the tuple header (and multixacts when several transactions share a lock), not in a lock table, so locking millions of rows doesn't exhaust memory.

**InnoDB** locks **index records**, not rows as such:

| Lock | What it covers | Purpose |
|---|---|---|
| Record lock | One index record | Lock an existing row |
| **Gap lock** | The gap between index records (not the records themselves) | Prevent inserts into a range |
| **Next-key lock** | Record lock + gap lock before it | Default for locking reads and writes in Repeatable Read. Prevents phantoms |
| Insert intention lock | A special gap lock taken by `INSERT` | Allows concurrent inserts into the same gap at different positions |
| Shared (S) / exclusive (X) | Mode of any of the above | |

Consequences of InnoDB's index-based locking:

- An `UPDATE ... WHERE non_indexed_column = ?` must scan, and **locks every row it scans** (in Repeatable Read effectively the whole table) until commit. **Indexes affect locking**, not just speed.
- A `SELECT ... FOR UPDATE WHERE id BETWEEN 10 AND 20` in Repeatable Read also locks gaps, blocking inserts in that range.
- `SELECT ... FOR UPDATE WHERE id = 999` on a non-existent row takes a **gap lock**. Two transactions can both take the gap lock (gap locks don't conflict with each other) and then both try to insert, which blocks each on the other's gap lock: **deadlock**. This is a classic "check if exists, then insert" deadlock in MySQL.
- Read Committed in InnoDB disables most gap locking, which reduces deadlocks at the cost of allowing phantoms for locking reads.

### Table-level and DDL locks

**PostgreSQL** has eight table lock modes. The important ones:

| Mode | Taken by | Conflicts with |
|---|---|---|
| `ACCESS SHARE` | `SELECT` | Only `ACCESS EXCLUSIVE` |
| `ROW EXCLUSIVE` | `INSERT`, `UPDATE`, `DELETE` | `SHARE` and stronger |
| `SHARE UPDATE EXCLUSIVE` | `VACUUM`, `CREATE INDEX CONCURRENTLY`, some `ALTER TABLE` | Itself and stronger |
| `SHARE` | `CREATE INDEX` (non-concurrent) | Writers |
| `ACCESS EXCLUSIVE` | Most `ALTER TABLE`, `DROP`, `TRUNCATE`, `VACUUM FULL` | **Everything, including plain SELECT** |

**MySQL** uses **metadata locks (MDL)**: any statement accessing a table holds a shared MDL until the transaction ends. DDL needs an exclusive MDL.

### The DDL lock queue incident

This is one of the most common real outages:

```mermaid
sequenceDiagram
    participant R as Long-running SELECT (report)
    participant M as Migration: ALTER TABLE payments ...
    participant A as App queries
    R->>R: Holds ACCESS SHARE for 10 min
    M->>M: Requests ACCESS EXCLUSIVE, waits behind R
    A->>A: New SELECT/INSERT requests ACCESS SHARE / ROW EXCLUSIVE
    Note over A: Queued behind M's pending exclusive request.<br/>All traffic to the table stalls.
```

Lock requests queue in order, so the waiting `ALTER TABLE` blocks every new query on the table even though the `ALTER` itself would be quick. Mitigations:

- `SET lock_timeout = '3s'` in migrations (PostgreSQL), and retry. MySQL: `lock_wait_timeout` for MDL.
- Kill or avoid long-running transactions before migrations.
- Use online schema change patterns: add nullable columns without defaults or with constant defaults (PostgreSQL 11+ makes `ADD COLUMN ... DEFAULT const` metadata-only), create indexes concurrently, backfill in batches, validate constraints separately (`NOT VALID` then `VALIDATE CONSTRAINT`).

### Advisory locks

Application-defined locks managed by the database: PostgreSQL `pg_advisory_lock(key)` / `pg_try_advisory_xact_lock(key)`, MySQL `GET_LOCK(name, timeout)`. Useful for "only one instance runs this job" or per-entity serialisation without a row to lock. Transaction-scoped variants release automatically at commit. Session-scoped ones survive until released, which is dangerous with connection pools (a lock can stay attached to a pooled connection). Also see [Distributed Locks](../05-redis-caching/distributed-locks.md).

## Deadlocks

### How they form

A cycle of transactions each waiting for a lock held by the next. The most common causes in backend systems:

1. **Inconsistent order**: T1 updates account A then B, T2 updates B then A.
2. **Lock upgrade**: two transactions hold shared locks (`FOR SHARE`, or MySQL Serializable plain reads) on a row and both try to upgrade to exclusive.
3. **Gap locks** in MySQL (check-then-insert as above).
4. **Foreign keys and implicit locks**: inserts into child tables lock parent rows. Concurrent updates of the parent plus inserts of children in different orders.
5. **Unindexed `UPDATE`/`DELETE`** in MySQL locking far more rows than intended.

### Detection and resolution

| | PostgreSQL | MySQL InnoDB |
|---|---|---|
| Detection | After waiting `deadlock_timeout` (default 1 s), the backend checks the wait graph | Immediate detection when a wait would create a cycle (`innodb_deadlock_detect`, on by default). Otherwise `innodb_lock_wait_timeout` (default 50 s) |
| Resolution | One transaction is aborted: `ERROR: deadlock detected` (SQLSTATE `40P01`) | One transaction (the "victim", generally the one with fewer changes) is rolled back: error 1213 `ER_LOCK_DEADLOCK` |
| Diagnose | Server log contains both statements. `log_lock_waits = on` logs long waits | `SHOW ENGINE INNODB STATUS` shows the latest deadlock. `innodb_print_all_deadlocks` logs every one |

Spring translates these into `CannotAcquireLockException` / `DeadlockLoserDataAccessException` (subclasses of `PessimisticLockingFailureException`). **Retry the whole transaction** with backoff.

### Prevention

- **Acquire locks in a consistent order** (by primary key) across all code paths, for example for transfers: lock `min(from, to)` first.
- **Keep transactions short.** Never wait for user input or remote calls while holding locks.
- **Touch fewer rows**: index the `WHERE` columns of updates and deletes, batch large updates in chunks.
- **Avoid lock upgrades**: take the strongest needed lock up front (`FOR UPDATE` instead of `FOR SHARE` then update).
- **Use `INSERT ... ON CONFLICT DO NOTHING`** (PostgreSQL) or `INSERT ... ON DUPLICATE KEY UPDATE` (MySQL) instead of check-then-insert.
- Use **NOWAIT** or **SKIP LOCKED** where appropriate.

```java
// Consistent lock order for a transfer (JPA)
@Transactional
public void transfer(long fromId, long toId, long amount) {
    long first = Math.min(fromId, toId), second = Math.max(fromId, toId);
    Account a = accounts.findByIdForUpdate(first);    // @Lock(PESSIMISTIC_WRITE)
    Account b = accounts.findByIdForUpdate(second);
    Account from = a.getId() == fromId ? a : b;
    Account to   = from == a ? b : a;
    from.debit(amount);
    to.credit(amount);
}
```

## NOWAIT and SKIP LOCKED

- `FOR UPDATE NOWAIT`: fail immediately if the row is locked, instead of waiting.
- **`FOR UPDATE SKIP LOCKED`**: skip rows that are locked and return the rest. Supported in PostgreSQL 9.5+ and MySQL 8.0+.

`SKIP LOCKED` turns a table into a **work queue** that many workers can poll without contention or duplicate processing:

```sql
-- Each worker claims up to 100 unpublished outbox rows that nobody else is processing
BEGIN;
SELECT id, payload FROM outbox
WHERE published_at IS NULL
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;
-- publish to Kafka, then
UPDATE outbox SET published_at = now() WHERE id = ANY(:ids);
COMMIT;
```

This is a common implementation of the outbox relay (see [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md)) and of job queues. Caveats: results are intentionally inconsistent (skipped rows are invisible), so don't use it for general queries. And if a worker publishes to Kafka and then fails before commit, the rows are published again later, so consumers must be idempotent.

## Hot rows

A single row updated by many concurrent transactions (a global counter, a merchant balance during a flash sale, a sequence table) serialises all writers: each waits for the previous commit. Throughput is limited to roughly `1 / (lock hold time)`.

Mitigations:

- Shorten the lock hold time (do work before locking, commit quickly).
- **Shard the row**: split a counter into N rows and sum them on read.
- Append instead of update: insert ledger entries and compute balances periodically or via a materialised running balance.
- Batch updates in the application (accumulate in memory or Redis, flush periodically) when slight staleness is acceptable.

## Monitoring lock problems

```sql
-- PostgreSQL: who is blocking whom
SELECT blocked.pid AS blocked_pid, blocked.query AS blocked_query,
       blocking.pid AS blocking_pid, blocking.query AS blocking_query,
       blocking.state, now() - blocking.xact_start AS blocking_tx_age
FROM pg_stat_activity blocked
JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) AS b(pid) ON true
JOIN pg_stat_activity blocking ON blocking.pid = b.pid;

-- PostgreSQL: idle-in-transaction sessions (hold locks and snapshots)
SELECT pid, state, now() - xact_start AS age, query
FROM pg_stat_activity WHERE state = 'idle in transaction' ORDER BY age DESC;
```

```sql
-- MySQL 8: lock waits
SELECT * FROM sys.innodb_lock_waits\G
SHOW ENGINE INNODB STATUS\G   -- LATEST DETECTED DEADLOCK section
```

Useful settings: PostgreSQL `log_lock_waits`, `lock_timeout`, `idle_in_transaction_session_timeout`, `statement_timeout`. MySQL `innodb_lock_wait_timeout`, `innodb_print_all_deadlocks`.

## Real-world backend examples

- **Ledger transfers** lock both accounts in id order, apply an atomic balance check, and insert two ledger entries in one short transaction.
- **Outbox relay and job workers** use `SKIP LOCKED` to scale horizontally.
- **Payment status webhook handler** uses a conditional update (`WHERE status = 'PENDING'`) instead of locking, so duplicate webhooks become no-ops.
- **Migration adding a column** to a 500-million-row table blocked checkout for 4 minutes because a reporting query held a lock and the `ALTER` queued behind it. Fixed by `lock_timeout` plus retries and moving reports to a replica.
- **Merchant balance hot row** during a sale: converted to an append-only ledger with periodic balance snapshots.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| All queries on a table hang during a deploy | DDL waiting for a lock, queue forms behind it | `lock_timeout`, avoid long transactions, online DDL |
| Periodic deadlock errors | Inconsistent lock order, gap locks, FK interactions | Consistent ordering, `ON CONFLICT`, Read Committed in MySQL, retries |
| Throughput plateaus on one endpoint | Hot row contention | Shard the row, append-only design |
| Connection pool exhausted, DB CPU low | Transactions waiting on locks while holding connections | Find blockers, shorten transactions, lock timeouts |
| Slow queries and growing disk | Idle-in-transaction session blocking vacuum/purge | Session timeouts, fix connection handling |
| Unexpected blocking in MySQL updates | Unindexed `WHERE` locks scanned rows | Index the predicate |
| Advisory lock never released | Session-level lock on a pooled connection | Transaction-level advisory locks |

## Trade-offs

| Technique | Benefit | Cost |
|---|---|---|
| MVCC | Non-blocking reads | Version cleanup (vacuum/purge), snapshot management |
| Pessimistic row locks | Simple correctness under contention | Blocking, deadlocks, held connections |
| Optimistic version checks | No blocking | Retries under contention |
| `SKIP LOCKED` queues | Contention-free parallel work | Skipped rows invisible. At-least-once processing |
| Gap locks (MySQL RR) | No phantoms for locking reads | More deadlocks, blocking inserts |
| Serializable | Strong correctness | Aborts or blocking |

## Common mistakes and misconceptions

- **"MVCC means no locks."** Writers still lock rows.
- **"Readers never block."** Plain reads don't block on row locks, but they do block behind `ACCESS EXCLUSIVE` DDL in PostgreSQL and behind exclusive MDL in MySQL.
- **"Deadlocks are a database bug."** They are an application-level ordering problem. The database just breaks the cycle.
- **"Just increase the lock timeout."** It hides contention and holds connections longer.
- **"InnoDB locks rows."** It locks index records, so unindexed predicates lock more.
- **Retrying only the failed statement after a deadlock.** The whole transaction was rolled back.

## Interview questions

<details>
<summary>1. How does MVCC work, and why don't readers block writers?</summary>

The database keeps multiple versions of rows. A writer creates a new version (PostgreSQL inserts a new tuple and marks the old one's `xmax`; InnoDB updates in place and stores the old version in the undo log). A reader uses a snapshot of which transactions had committed and reads the newest version visible to it, ignoring uncommitted or later changes, so it needs no lock on the row. Writers still lock rows against other writers. Old versions are cleaned by vacuum or purge once no snapshot needs them.
</details>

<details>
<summary>2. What are gap locks and next-key locks in InnoDB?</summary>

A gap lock locks the space between index records to prevent inserts there. A next-key lock is a record lock plus the gap before it. In Repeatable Read, InnoDB uses next-key locks for locking reads and writes, so a range scanned by `FOR UPDATE` cannot gain new rows, which prevents phantoms. The cost is more blocking and deadlocks, for example two transactions locking the same gap with `FOR UPDATE` on a missing key and then both inserting.
</details>

<details>
<summary>3. How does the database detect and resolve deadlocks?</summary>

It builds a waits-for graph of transactions waiting on locks. PostgreSQL checks it after waiting `deadlock_timeout` (1 s by default). InnoDB checks immediately when a wait is requested. When it finds a cycle, it aborts one transaction (PostgreSQL error 40P01, MySQL 1213), which releases its locks so the others continue. The application must retry the aborted transaction.
</details>

<details>
<summary>4. How do you prevent deadlocks?</summary>

Acquire locks in a consistent global order, keep transactions short and free of remote calls, lock the minimum number of rows (index the `WHERE` clauses), take the strongest lock you need up front instead of upgrading, replace check-then-insert with upserts, and consider `NOWAIT` or lock timeouts. Even so, design for occasional deadlocks with retries.
</details>

<details>
<summary>5. What is SELECT ... FOR UPDATE SKIP LOCKED used for?</summary>

It locks matching rows but skips rows already locked by other transactions, so multiple workers can claim different rows from the same table concurrently without blocking or claiming the same row twice. It's the standard way to build database-backed job queues and outbox relays. Processing remains at-least-once if a worker crashes after side effects but before commit.
</details>

<details>
<summary>6. A migration "hung the whole application". What happened?</summary>

Most likely the DDL needed an exclusive table lock (PostgreSQL `ACCESS EXCLUSIVE`, MySQL exclusive metadata lock) and waited behind a long-running query or idle transaction. Because lock requests queue, every new query on the table waited behind the DDL, stalling traffic. Prevent it with `lock_timeout`/`lock_wait_timeout` and retries, killing long transactions first, and using online schema change techniques.
</details>

<details>
<summary>7. Why does an UPDATE on an unindexed column lock so much in MySQL?</summary>

InnoDB locks the index records it scans. Without an index on the predicate, it scans the clustered index and locks every row examined (with next-key locks in Repeatable Read), effectively locking the table for the transaction's duration and blocking concurrent writers.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Under load, a "create payment if not exists" flow in MySQL produces frequent deadlocks.</summary>

The flow does `SELECT ... FOR UPDATE WHERE idempotency_key = ?` (row missing, so it takes a gap lock), then `INSERT`. Two concurrent requests both hold the gap lock and both insert, each waiting on the other's gap lock: deadlock. Replace with a unique index and `INSERT ... ON DUPLICATE KEY UPDATE` (or insert and catch the duplicate-key error, then read the existing row), or use Read Committed for this transaction to avoid gap locks.
</details>

<details>
<summary>Scenario B: The outbox relay runs on three instances and publishes some events twice.</summary>

Workers select unpublished rows without locking, so instances overlap. Use `FOR UPDATE SKIP LOCKED` with a `LIMIT` in a transaction, mark rows published in the same transaction, and accept that a crash between publish and commit causes redelivery. Consumers must be idempotent (dedupe by event id). Alternatively use CDC (Debezium) to read the outbox from the WAL or binlog.
</details>

<details>
<summary>Scenario C: Database CPU is low but the payments API's connection pool is exhausted and requests time out.</summary>

Transactions are waiting on locks while holding connections. Use `pg_blocking_pids` or `sys.innodb_lock_waits` to find the blocking session: often an idle-in-transaction session (app forgot to commit, or a remote call inside a transaction) or a hot row. Kill the blocker for mitigation, then fix the transaction scope, add `idle_in_transaction_session_timeout` and lock timeouts, and alert on lock wait time.
</details>

## What an SDE-2 should know

- MVCC mechanics in both engines, and the cost of long transactions.
- Row lock modes (PostgreSQL's four, InnoDB record/gap/next-key/insert-intention).
- That InnoDB locks index records, so indexing affects locking.
- Table/DDL locks and the lock-queue outage pattern.
- Deadlock causes, detection, resolution, prevention and retry.
- `NOWAIT`, `SKIP LOCKED` and hot-row mitigations.
- Queries for finding blockers.

## Quick revision summary

- MVCC: versions plus snapshots. Readers don't block writers. Writers block writers.
- PG: tuple versions in heap with xmin/xmax, VACUUM. InnoDB: in-place + undo chain, purge.
- PG row locks: UPDATE > NO KEY UPDATE > SHARE > KEY SHARE (FK checks).
- InnoDB: record, gap, next-key (RR default), insert intention. Unindexed predicates lock many rows.
- DDL waiting for `ACCESS EXCLUSIVE` blocks everything behind it. Use `lock_timeout`.
- Deadlock = cycle. DB aborts one. Retry the transaction. Prevent with consistent order, short transactions, upserts.
- `SKIP LOCKED` = work queues and outbox relays.

## Sources

- PostgreSQL documentation, Concurrency control and MVCC: https://www.postgresql.org/docs/current/mvcc.html
- PostgreSQL documentation, Explicit locking (table and row lock modes, deadlocks, advisory locks): https://www.postgresql.org/docs/current/explicit-locking.html
- PostgreSQL documentation, `SELECT` locking clause (NOWAIT, SKIP LOCKED): https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
- PostgreSQL documentation, Lock management settings (`deadlock_timeout`, `lock_timeout`): https://www.postgresql.org/docs/current/runtime-config-locks.html
- PostgreSQL documentation, Client connection defaults (`idle_in_transaction_session_timeout`): https://www.postgresql.org/docs/current/runtime-config-client.html
- MySQL 8.0 reference, InnoDB locking: https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html
- MySQL 8.0 reference, Locks set by different SQL statements: https://dev.mysql.com/doc/refman/8.0/en/innodb-locks-set.html
- MySQL 8.0 reference, Deadlocks in InnoDB: https://dev.mysql.com/doc/refman/8.0/en/innodb-deadlocks.html
- MySQL 8.0 reference, InnoDB multi-versioning: https://dev.mysql.com/doc/refman/8.0/en/innodb-multi-versioning.html
- MySQL 8.0 reference, Metadata locking: https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html
