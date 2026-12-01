# Relational Database Internals

**Priority: Should know.** You do not need to build a database, but SDE-2 interviews expect you to explain what happens when you run `UPDATE` and `COMMIT`: where the row lives, why commit is durable, why a crash doesn't corrupt data, and why PostgreSQL needs `VACUUM` while MySQL needs a primary key that isn't random. This chapter is the foundation for [Indexes](indexes-btree.md), [MVCC](locks-mvcc.md) and [Connection Pooling](connection-pooling.md).

The reference engines are **PostgreSQL** (16/17) and **MySQL 8 with InnoDB**. Differences are called out throughout.

## What a relational database does

A relational database stores data as tables (relations) of rows, enforces constraints, and executes declarative SQL while providing ACID transactions. Internally it is a set of cooperating components:

```mermaid
flowchart TB
    C[Client connection] --> P[Parser]
    P --> R[Analyzer / rewriter]
    R --> O[Planner / optimizer<br/>uses statistics]
    O --> E[Executor]
    E --> BM[Buffer manager<br/>shared buffers / buffer pool]
    E --> LM[Lock manager]
    E --> TM[Transaction manager<br/>MVCC snapshots]
    BM <--> DF[(Data files<br/>8 KB / 16 KB pages)]
    TM --> WAL[(Write-ahead log<br/>WAL / redo log)]
    BG[Background workers:<br/>checkpointer, writer,<br/>autovacuum / purge] --> DF
```

## Process and connection model

| | PostgreSQL | MySQL |
|---|---|---|
| Model | **Process per connection**: the postmaster forks a backend process for each client connection | **Thread per connection** inside one `mysqld` process (a thread pool plugin exists in some editions) |
| Cost per connection | Several MB of memory, fork overhead, per-process caches | Lighter, but still memory for buffers and thread stacks |
| Default `max_connections` | 100 | 151 |
| Consequence | Thousands of connections hurt badly. Use an application pool and often PgBouncer | Handles more connections, but contention still rises with count |

This is why connection pools are mandatory, and why "just increase `max_connections`" is usually wrong. See [Connection Pooling](connection-pooling.md).

## Storage: pages and tuples

Databases read and write fixed-size **pages** (PostgreSQL: 8 KB, InnoDB: 16 KB by default). A page holds a header, an array of item pointers, and row data. Every disk read fetches at least a whole page, which is why "how many pages does this query touch?" is the real cost question.

### PostgreSQL: heap tables

- A table is a **heap**: rows (**tuples**) are stored in no particular order, wherever there is free space (tracked by the free space map).
- Each tuple has a hidden header containing **`xmin`** (the transaction that created it) and **`xmax`** (the transaction that deleted or replaced it), used for MVCC visibility.
- Each tuple is addressed by a **TID / `ctid`**: (page number, item index).
- **All indexes, including the primary key, are secondary**: they map keys to TIDs pointing into the heap.
- An `UPDATE` writes a **new tuple version** and marks the old one with `xmax`. The old version becomes a **dead tuple** that `VACUUM` later reclaims.
- **HOT (heap-only tuple) updates:** if no indexed column changes and the new version fits on the same page, PostgreSQL chains the versions on that page and does not touch the indexes. This makes updates of non-indexed columns much cheaper. Leave some free space on hot tables (`fillfactor`) to help it.
- Large values are moved out of line into a **TOAST** table (compressed and chunked) once a row exceeds about 2 KB.

### InnoDB: clustered index

- Every InnoDB table **is** a B+tree ordered by the **primary key** (the **clustered index**). Leaf pages contain the full rows.
- If you don't declare a primary key, InnoDB uses the first `UNIQUE NOT NULL` index, or generates a hidden 6-byte row id.
- **Secondary indexes store the primary key value** as the row pointer. A secondary-index lookup therefore does a second B+tree search on the clustered index (unless the secondary index covers the query).
- Updates happen **in place** in the clustered index. The previous version is written to the **undo log**, which serves both rollback and MVCC reads.

Consequences:

| Concern | PostgreSQL | InnoDB |
|---|---|---|
| Primary key choice | Matters less for physical layout | **Matters a lot**: a random key (UUID v4) inserts into random leaf pages, causing page splits, fragmentation and poor buffer pool locality. Sequential or time-ordered keys (auto-increment, UUID v7, ULID) append at the right edge |
| Wide primary key | Affects only the PK index | Copied into **every** secondary index. Keep it small |
| Range scan by PK | Index scan plus random heap fetches | Sequential leaf scan, rows already there |
| Update cost | New tuple version, possibly index updates (unless HOT) | In place plus undo record. Secondary index updates only if indexed columns change |
| Space reclamation | `VACUUM` (autovacuum) | Purge threads clean the undo log |

## The buffer pool

Reading from memory is orders of magnitude faster than reading from disk, so databases cache pages.

- **PostgreSQL:** `shared_buffers` (commonly about 25% of RAM as a starting point) plus the **OS page cache**, which PostgreSQL relies on heavily (double buffering is normal).
- **InnoDB:** `innodb_buffer_pool_size`, often 50–75% of RAM on a dedicated server. InnoDB uses `O_DIRECT` commonly to avoid double caching. Its LRU uses **midpoint insertion** (new pages go into an "old" sublist first) so that one large table scan doesn't evict the hot working set.

Modified pages in memory are **dirty**. They are written back to data files later, not at commit time. The **write-ahead log** is what makes that safe.

## Write-ahead logging (WAL / redo log)

**Rule:** before a change to a data page reaches disk, the log record describing that change must reach durable storage first.

```mermaid
sequenceDiagram
    participant App
    participant DB as Executor
    participant BP as Buffer pool (memory)
    participant LOG as WAL / redo log (disk)
    participant DF as Data files (disk)
    App->>DB: UPDATE accounts SET balance = balance - 100 WHERE id = 7
    DB->>BP: Modify page in memory (page becomes dirty)
    DB->>LOG: Append WAL record (buffered)
    App->>DB: COMMIT
    DB->>LOG: Flush WAL up to commit record (fsync)
    DB-->>App: COMMIT OK (durable now)
    Note over BP,DF: Later: checkpoint / background writer<br/>flushes dirty pages to data files
```

Why it works:

- **Commit only needs a sequential append and one fsync** of the log, not random writes of every changed page. Sequential writes are fast, and many commits can share one flush (**group commit**).
- **Crash recovery:** on restart, the database replays the log from the last **checkpoint** (redo), reapplying changes that hadn't reached the data files. InnoDB also uses undo logs to roll back transactions that were in flight at the crash.
- **Checkpoints** flush all dirty pages and record a point from which recovery can start, which bounds recovery time. Frequent checkpoints shorten recovery but increase write I/O.
- **Torn pages:** a crash in the middle of writing a page could leave it half old, half new. PostgreSQL writes a full page image to the WAL after each checkpoint the first time a page is modified (`full_page_writes`). InnoDB uses a **doublewrite buffer**.
- **The log also feeds replication:** PostgreSQL streaming replication ships WAL. MySQL replication uses a separate logical log, the **binary log (binlog)**. InnoDB coordinates redo log and binlog with an internal two-phase commit so they agree after a crash.

### Durability settings and their trade-offs

| Setting | Engine | Durable default | Faster, less safe options |
|---|---|---|---|
| `fsync`, `synchronous_commit` | PostgreSQL | `on` | `synchronous_commit = off` acknowledges commits before the WAL flush. A crash can lose the last few hundred milliseconds of commits, but never corrupts data |
| `innodb_flush_log_at_trx_commit` | InnoDB | `1` (flush on every commit) | `2` writes to the OS at commit and flushes about once per second (survives a MySQL crash, not an OS crash). `0` writes and flushes about once per second |
| `sync_binlog` | MySQL | `1` | Higher values batch binlog fsyncs |

For payments and ledgers, keep the durable defaults. Relaxing them trades acknowledged-but-lost transactions for throughput, which is only acceptable for data you can regenerate.

## Query lifecycle

1. **Parse:** SQL text to a parse tree. Syntax errors here.
2. **Analyze / rewrite:** resolve tables and columns, apply views and rules.
3. **Plan / optimize:** enumerate access paths (sequential scan, index scans), join orders and join algorithms, estimate costs using **statistics**, and choose the cheapest plan. See [Query Execution and Optimization](query-optimization.md).
4. **Execute:** the plan is a tree of operators pulling rows from children (the iterator or "Volcano" model).

**Prepared statements** let the database skip parsing (and sometimes planning) on repeated execution. With JDBC `PreparedStatement`, PgJDBC switches to server-side prepared statements after the statement is executed `prepareThreshold` times (default 5). PostgreSQL may then use a **generic plan** instead of planning for each parameter value, which occasionally produces worse plans for skewed data (`plan_cache_mode` controls this). MySQL Connector/J uses client-side prepared statements by default unless `useServerPrepStmts=true`.

## Maintenance processes

### PostgreSQL VACUUM

Because updates and deletes leave dead tuples, PostgreSQL needs **vacuum**:

- Marks dead tuple space reusable and updates the **visibility map** (which also enables index-only scans) and free space map.
- **Freezes** old tuples to prevent **transaction ID wraparound**. Transaction ids are 32-bit, so without freezing, very old rows would eventually appear to be "in the future". If autovacuum falls far behind, PostgreSQL forces aggressive anti-wraparound vacuums and ultimately refuses new writes to protect data.
- **Autovacuum** runs automatically based on how many rows changed.
- `VACUUM FULL` rewrites the table to reclaim disk space but takes an exclusive lock. Avoid it on live tables (use `pg_repack` instead).

**Long-running transactions block cleanup**: dead tuples that an old snapshot might still need cannot be removed. One forgotten open transaction (an idle-in-transaction session, a stuck batch) causes **table and index bloat** across the database, and queries slow down as they read more dead data. Monitor `pg_stat_activity` for `idle in transaction` sessions and set `idle_in_transaction_session_timeout`.

### InnoDB purge and history list

InnoDB's purge threads remove undo records once no read view needs them. Long-running transactions make the **history list length** grow, so reads must walk long undo chains to reconstruct old versions, and the undo tablespace grows. The cause and fix are the same as for PostgreSQL bloat: keep transactions short.

### Statistics

The planner relies on statistics (row counts, distinct values, most common values, histograms). PostgreSQL's autovacuum also runs `ANALYZE`. In InnoDB, persistent statistics are recalculated after enough changes. **Stale statistics after a bulk load are a classic cause of terrible plans**. Run `ANALYZE` (PostgreSQL) or `ANALYZE TABLE` (MySQL) after large data changes.

## Real-world backend examples

- **Ledger table with UUID v4 primary keys in MySQL** showed falling insert throughput as the table grew: random inserts caused page splits and buffer pool misses. Switching to time-ordered UUID v7 (stored as `BINARY(16)`) restored append-only inserts.
- **Payments database on PostgreSQL** slowed over weeks. The root cause was a reporting job holding a transaction open for hours, blocking vacuum and bloating hot tables. Fix: run the report on a replica, add `idle_in_transaction_session_timeout`, and monitor the age of the oldest transaction.
- **Status updates on an orders table** became cheaper after removing an index on `updated_at` that nobody used, because updates qualified for HOT.
- **"Durability" settings in a load test environment** (`synchronous_commit=off`) produced impressive numbers that production, correctly configured, could not match.

## Failure scenarios and edge cases

| Scenario | What happens | Protection |
|---|---|---|
| Crash right after `COMMIT` returns | Committed data is in the flushed WAL and is recovered on restart | WAL + fsync |
| Crash with dirty pages not yet written | Replayed from WAL | Redo recovery from the last checkpoint |
| Crash mid page write | Torn page | Full page writes (PG) / doublewrite buffer (InnoDB) |
| Disk lies about fsync (write cache without battery) | Committed data lost after power failure | Enterprise storage, cloud volumes with durable semantics |
| Long-running transaction | Bloat (PG), history list growth (InnoDB), slow queries | Short transactions, timeouts, monitoring |
| Transaction ID wraparound risk (PG) | Forced vacuum, eventually write refusal | Healthy autovacuum, monitor `age(datfrozenxid)` |
| Too many connections | Memory pressure, context switching, `FATAL: too many connections` | Pools, PgBouncer |
| Stale statistics | Bad plans, sudden slowness | `ANALYZE` after bulk loads |

## Performance considerations

- Think in **pages touched** and **random vs sequential I/O**.
- The working set should fit in memory. Watch buffer cache hit ratio and disk reads.
- Write throughput is bounded by WAL flush latency. Group commit and batching help, and so does fast storage for the log.
- Index count multiplies write cost. Every index must be updated on insert and on changes to its columns.

## Trade-offs: PostgreSQL vs MySQL/InnoDB (engine level)

| Aspect | PostgreSQL | MySQL/InnoDB |
|---|---|---|
| Table organisation | Heap + secondary indexes | Clustered by PK |
| MVCC storage | Old versions in the table (needs vacuum) | Old versions in undo log (needs purge) |
| PK lookup | Index then heap | Single B+tree traversal |
| Secondary lookup | Index then heap via TID | Secondary then clustered via PK |
| Connections | Process per connection | Thread per connection |
| Replication log | Physical WAL (plus logical decoding) | Logical binlog |
| Extensibility | Rich types (JSONB, arrays, ranges), extensions (PostGIS), many index types | Simpler, very widely deployed, strong replication ecosystem |

## Common mistakes and misconceptions

- **"Commit writes the data to the table files."** Commit flushes the log. Data pages are written later.
- **"PostgreSQL updates rows in place."** It writes new versions.
- **"Primary key type doesn't matter."** It matters a lot in InnoDB.
- **"VACUUM FULL is routine maintenance."** It locks the table. Autovacuum is the routine.
- **"More connections means more throughput."** Beyond a small multiple of cores, throughput drops.
- **"`synchronous_commit=off` risks corruption."** It risks losing recent commits, not corruption.

## Interview questions

<details>
<summary>1. What happens internally when you run an UPDATE and COMMIT?</summary>

The executor finds the row (via an index or scan), takes a row lock, and modifies the page in the buffer pool. PostgreSQL writes a new tuple version and marks the old one with `xmax`. InnoDB updates the row in place and writes the old version to the undo log. A WAL or redo record describing the change is appended to the log buffer. At `COMMIT`, the log is flushed to disk up to the commit record, and only then is success returned. The dirty data page is written to the data file later by the checkpointer or background writer. If the server crashes, recovery replays the log.
</details>

<details>
<summary>2. What is write-ahead logging and why does it improve both durability and performance?</summary>

Log records describing a change are made durable before the changed pages. Durability comes from being able to replay the log after a crash. Performance comes from turning commit into a sequential log append plus one fsync, shared across concurrent commits by group commit, instead of random writes to every modified page. Data pages can be written lazily and in batches.
</details>

<details>
<summary>3. Clustered index in InnoDB vs heap table in PostgreSQL?</summary>

InnoDB stores rows in the primary key B+tree's leaves, so the table is physically ordered by PK. Secondary indexes store PK values and need a second lookup. PostgreSQL stores rows unordered in a heap, and every index (including the PK) points to physical tuple locations, so lookups go index then heap. This affects PK choice (random keys hurt InnoDB), secondary index size (PK copied into each in InnoDB), and update behaviour.
</details>

<details>
<summary>4. Why does PostgreSQL need VACUUM?</summary>

Its MVCC keeps old row versions in the table. Updates and deletes leave dead tuples that must be cleaned to reuse space and keep indexes and tables from bloating. Vacuum also updates the visibility map (enabling index-only scans) and freezes old tuples to prevent transaction id wraparound. Autovacuum does this automatically, but long-running transactions prevent cleanup.
</details>

<details>
<summary>5. Why are random UUID primary keys a problem in MySQL?</summary>

Because the clustered index is ordered by PK, random keys insert into random leaf pages throughout the tree, causing page splits, fragmentation, half-full pages, and a working set larger than the buffer pool, so inserts become I/O-bound as the table grows. The 16-byte (or 36-character string) key is also copied into every secondary index. Use auto-increment or time-ordered ids (UUID v7, ULID) stored as `BINARY(16)`.
</details>

<details>
<summary>6. What do innodb_flush_log_at_trx_commit and synchronous_commit control?</summary>

Whether the commit waits for the log to be flushed to durable storage. The durable defaults (`1` and `on`) guarantee a committed transaction survives a crash. Relaxed settings acknowledge before flushing, improving throughput at the risk of losing the last moments of committed transactions on a crash (InnoDB `2` survives a mysqld crash but not an OS crash). Neither causes corruption.
</details>

<details>
<summary>7. How does a long-running transaction hurt the whole database?</summary>

Its snapshot keeps old row versions alive: PostgreSQL vacuum cannot remove dead tuples newer than its snapshot, and InnoDB purge cannot clear undo records it may need. Tables and indexes bloat, reads walk more versions or dead tuples, and performance degrades for everyone. It may also hold locks that block others. Keep transactions short and use timeouts for idle transactions.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Insert throughput on a MySQL payments table drops steadily as it grows past 200 million rows.</summary>

Check the primary key type. If it is a random UUID, inserts land in random pages and the working set no longer fits the buffer pool. Confirm with buffer pool hit rate and disk reads. Also check secondary index count (each insert updates each index, also random for random-valued columns). Fixes: time-ordered PK, fewer or narrower indexes, larger buffer pool, partitioning older data.
</details>

<details>
<summary>Scenario B: PostgreSQL queries on the orders table get 3x slower over a month while data volume grew only 10%.</summary>

Suspect bloat. Check `pg_stat_user_tables` for `n_dead_tup` and last autovacuum time, and `pg_stat_activity` for long-running or idle-in-transaction sessions holding back the xmin horizon. Fix the blocker, tune autovacuum for the hot table (lower scale factor), and use `pg_repack` to reclaim space without long locks. Add monitoring for oldest transaction age.
</details>

## What an SDE-2 should know

- Pages, buffer pool, dirty pages and checkpoints.
- WAL: why commit is durable and fast, crash recovery, and durability settings.
- Heap vs clustered organisation and its effect on PK choice and lookups.
- MVCC storage differences and why vacuum or purge exist, and the damage done by long transactions.
- Process vs thread connection models and why pooling matters.

## Quick revision summary

- Data lives in pages (PG 8 KB, InnoDB 16 KB). Pages are cached in the buffer pool.
- WAL first, data pages later. Commit = log flush. Recovery = replay from checkpoint.
- PG: heap + TID indexes, new version per update, VACUUM, HOT updates.
- InnoDB: clustered PK B+tree, secondaries hold PK, undo log for old versions, purge.
- Random PKs hurt InnoDB. Long transactions hurt both.
- Keep durable defaults for financial data.

## Sources

- PostgreSQL documentation, Write-Ahead Logging: https://www.postgresql.org/docs/current/wal-intro.html
- PostgreSQL documentation, Database page layout: https://www.postgresql.org/docs/current/storage-page-layout.html
- PostgreSQL documentation, Routine vacuuming (wraparound): https://www.postgresql.org/docs/current/routine-vacuuming.html
- PostgreSQL documentation, Heap-only tuples (HOT): https://www.postgresql.org/docs/current/storage-hot.html
- PostgreSQL documentation, TOAST: https://www.postgresql.org/docs/current/storage-toast.html
- PostgreSQL documentation, `synchronous_commit`: https://www.postgresql.org/docs/current/runtime-config-wal.html
- MySQL 8.0 reference, InnoDB architecture: https://dev.mysql.com/doc/refman/8.0/en/innodb-architecture.html
- MySQL 8.0 reference, Clustered and secondary indexes: https://dev.mysql.com/doc/refman/8.0/en/innodb-index-types.html
- MySQL 8.0 reference, Buffer pool: https://dev.mysql.com/doc/refman/8.0/en/innodb-buffer-pool.html
- MySQL 8.0 reference, `innodb_flush_log_at_trx_commit`: https://dev.mysql.com/doc/refman/8.0/en/innodb-parameters.html#sysvar_innodb_flush_log_at_trx_commit
- MySQL 8.0 reference, Doublewrite buffer: https://dev.mysql.com/doc/refman/8.0/en/innodb-doublewrite-buffer.html
- PgJDBC documentation, server-side prepared statements (`prepareThreshold`): https://jdbc.postgresql.org/documentation/server-prepare/
