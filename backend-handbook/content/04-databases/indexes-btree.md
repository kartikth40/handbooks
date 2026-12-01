# Indexes and B+Trees

**Priority: Must know.** "Add an index" is not an answer. Interviewers expect you to explain the B+tree structure, how a lookup and a range scan traverse it, why column order in a composite index matters, what selectivity is, what an index costs on writes, and when the database ignores your index. Engine internals referenced here are in [Relational Database Internals](relational-internals.md).

## What an index is and why it exists

Without an index, finding rows that match a predicate means reading every page of the table (a **sequential scan**): O(n) page reads. An index is a separate, ordered data structure that maps column values to row locations, so the database can find matching rows by reading a handful of pages: O(log n) plus the matches.

Trade-off in one line: **indexes make reads that match their structure faster, and make every write, and storage, more expensive.**

## The B+tree

Both PostgreSQL's default index and InnoDB's indexes are **B+trees** (PostgreSQL's implementation is a Lehman-Yao B-link tree variant, the documentation calls it "B-tree").

```mermaid
flowchart TB
    R["Root: [ 400 | 800 ]"]
    I1["Internal: [ 100 | 250 ]"]
    I2["Internal: [ 500 | 650 ]"]
    I3["Internal: [ 900 | 1200 ]"]
    L1["Leaf: 1..99"]
    L2["Leaf: 100..249"]
    L3["Leaf: 250..399"]
    L4["Leaf: 400..499"]
    L5["Leaf: ..."]
    R --> I1 & I2 & I3
    I1 --> L1 & L2 & L3
    I2 --> L4 & L5
    L1 -. next .-> L2 -. next .-> L3 -. next .-> L4 -. next .-> L5
```

Properties:

- **Balanced:** every leaf is at the same depth.
- **Internal nodes** hold only separator keys and child pointers. **Leaves** hold the indexed keys plus a row pointer (PostgreSQL: TID into the heap; InnoDB secondary: primary key value; InnoDB clustered: the whole row).
- **Leaves are linked** (doubly linked in both engines), so a range scan finds the start once and then walks sideways.
- **High fan-out:** each node is a page (8 KB or 16 KB) holding hundreds of keys. With fan-out of ~300, three levels address about 27 million entries and four levels about 8 billion. **Lookups touch 3–4 pages**, and the upper levels are almost always cached in memory, so a point lookup typically costs one or two actual disk reads at most.

### Why B+trees and not binary trees or hash tables?

- Binary trees have fan-out 2, so depth is ~30 for a billion keys, meaning ~30 random page reads.
- Hash indexes give O(1) equality but no ordering, so no range queries, no `ORDER BY`, no prefix matching. (PostgreSQL has hash indexes, WAL-logged since version 10, but B-tree is nearly always preferred. InnoDB has an internal adaptive hash index layered on top of B+trees automatically.)
- B+trees support equality, ranges, sorting, prefix matching and min/max, with predictable O(log n) cost.

### Operations

**Point lookup** `WHERE id = 42`: start at the root, binary-search the separator keys in each node to choose a child, descend to the leaf, find the key, follow the row pointer.

**Range scan** `WHERE created_at BETWEEN '2025-01-01' AND '2025-01-31'`: descend to the first leaf entry `>= 2025-01-01`, then follow leaf links forward until the key exceeds the upper bound. Cost is O(log n + k) for k matching entries, plus fetching k rows.

**Insert:** descend to the correct leaf and insert in order. If the leaf is full, **split** it in two and push a separator into the parent (which can cascade up, occasionally growing the tree by one level). Monotonically increasing keys always insert at the rightmost leaf, which is efficient (engines optimise this case). Random keys split pages all over the tree.

**Delete:** remove the entry. Pages may become sparse. Merging is engine-specific, and in PostgreSQL dead index entries are cleaned by vacuum (and by "bottom-up deletion" since PostgreSQL 14).

## Clustered vs secondary indexes, and the extra hop

| | PostgreSQL | InnoDB |
|---|---|---|
| Table storage | Heap (unordered) | Clustered by primary key |
| Index leaf contains | Key + TID | Secondary: key + PK value. Clustered: key + full row |
| Lookup via index | Index → heap page | Secondary → clustered index (a second B+tree descent) |
| Covering reads | **Index-only scan** if all needed columns are in the index *and* the visibility map marks the page all-visible | **Covering index** if all needed columns are in the secondary index (which implicitly includes the PK) |

Because each matching row costs a random heap or clustered-index lookup, an index scan returning many rows can be slower than a sequential scan. That is the root of "why didn't it use my index".

## Selectivity and cardinality

- **Cardinality:** number of distinct values in a column (`status` has 5, `payment_id` has millions).
- **Selectivity:** fraction of rows a predicate returns. `WHERE payment_id = ?` is highly selective (1 row). `WHERE status = 'SUCCEEDED'` might return 95% of rows: very unselective.

The optimizer estimates selectivity from statistics and compares plan costs:

- Few rows: **index scan** (random lookups for a few rows are cheap).
- Moderate number of rows: PostgreSQL often uses a **bitmap index scan** (collect matching TIDs, sort by page, then read each heap page once). This turns random I/O into near-sequential I/O.
- Large fraction of the table: **sequential scan**, because reading pages sequentially beats random lookups of most of them.

There is no fixed threshold. It depends on table size, row width, caching, physical correlation of the column with table order, and cost settings (`random_page_cost` in PostgreSQL defaults to 4.0 vs `seq_page_cost` 1.0, which many teams lower on SSDs).

**Low-cardinality columns** (status, boolean flags) are poor standalone indexes. They are useful as part of a composite index, or as a **partial index** for a rare value: `CREATE INDEX ON payments (created_at) WHERE status = 'PENDING'`.

## Composite indexes

An index on `(a, b, c)` is sorted by `a`, then `b` within equal `a`, then `c` within equal `(a, b)`, like a phone book sorted by last name then first name.

### The leftmost prefix rule

The index can be used efficiently for predicates on a **leftmost prefix** of its columns:

| Query predicate | Uses `(merchant_id, status, created_at)` efficiently? |
|---|---|
| `merchant_id = ?` | Yes |
| `merchant_id = ? AND status = ?` | Yes |
| `merchant_id = ? AND status = ? AND created_at > ?` | Yes, all three |
| `merchant_id = ? AND created_at > ?` | Partly: seeks on `merchant_id`, then filters `created_at` within that range (scans all statuses) |
| `status = ?` | Not as a seek (PostgreSQL may still scan the whole index. MySQL 8.0.13+ has a "skip scan" for some cases) |
| `created_at > ?` | No seek |

### Ordering columns: equality first, then range

Once the index hits a **range** condition on a column, later columns can no longer narrow the seek, because within a range of `created_at` values the following column is not sorted globally.

```sql
-- Query
SELECT * FROM payments
WHERE merchant_id = ? AND status = 'CAPTURED' AND created_at >= ?
ORDER BY created_at DESC
LIMIT 50;

-- Good: equality columns first, then the range/sort column
CREATE INDEX idx_pay_merchant_status_created
    ON payments (merchant_id, status, created_at DESC);
```

This one index serves the filter **and** the `ORDER BY` **and** lets the `LIMIT` stop after 50 entries. No sort step is needed. Putting `created_at` first would force scanning all merchants' rows in the date range.

The MongoDB community formulates the same rule as **ESR: Equality, Sort, Range** (see [MongoDB](mongodb.md)).

### Sorting with indexes

An index can satisfy `ORDER BY` if the sort columns match the index order (or its exact reverse) after the equality-filtered prefix. Mixed directions (`ORDER BY a ASC, b DESC`) need an index declared with matching directions. Otherwise the database sorts: PostgreSQL shows a `Sort` node, MySQL shows `Using filesort`. Sorting large result sets spills to disk when it exceeds `work_mem` (PostgreSQL) or the sort buffer (MySQL).

## Covering indexes

If the index contains every column the query needs, the table lookup can be skipped entirely.

```sql
-- PostgreSQL 11+: key columns plus non-key INCLUDE columns stored in leaves only
CREATE INDEX idx_pay_merchant_created_cov
    ON payments (merchant_id, created_at DESC) INCLUDE (amount_minor, status);

-- MySQL: add columns to the key; the PK is implicitly included in every secondary index
CREATE INDEX idx_pay_merchant_created_cov
    ON payments (merchant_id, created_at, amount_minor, status);
```

PostgreSQL index-only scans also depend on the visibility map. On a heavily updated table whose pages are not marked all-visible, it still visits the heap. Check `Heap Fetches` in `EXPLAIN ANALYZE`.

## When an index is not used

| Cause | Example | Fix |
|---|---|---|
| Function or expression on the column | `WHERE lower(email) = ?`, `WHERE date(created_at) = ?` | Expression index (`CREATE INDEX ON users (lower(email))`; MySQL 8.0.13+ functional key parts), or rewrite as a range: `created_at >= ? AND created_at < ?` |
| Implicit type conversion | Comparing a `varchar` column with a number (MySQL casts the column, so no index), or a PostgreSQL `bigint` column with a `numeric` parameter | Match types in the query and in JDBC parameters |
| Leading wildcard | `LIKE '%abc'` | Trigram index (`pg_trgm` GIN), full-text search, or reverse-string index |
| Not a leftmost prefix | Index `(a, b)`, query on `b` only | Different index or reorder |
| Low selectivity | `WHERE status = 'SUCCEEDED'` matching 90% | Sequential scan is correct. Use a partial or composite index if the query is common |
| `OR` across columns | `WHERE a = ? OR b = ?` | PostgreSQL can combine with BitmapOr. Otherwise rewrite as `UNION ALL` with separate indexes |
| Negation | `WHERE status <> 'X'`, `NOT IN` | Usually unselective. Rethink |
| Stale or missing statistics | After a bulk load | `ANALYZE` |
| Collation mismatch | `LIKE 'abc%'` in PostgreSQL with a non-C collation | `text_pattern_ops` operator class |
| `NULL` handling | `WHERE col IS NULL` | PostgreSQL B-trees index NULLs and support `IS NULL`. Check engine behaviour |
| Small table | A few pages | Sequential scan is cheaper. Not a problem |
| Planner estimate wrong | Correlated columns underestimated | PostgreSQL extended statistics (`CREATE STATISTICS`), better histograms in MySQL 8.0 |

## The cost of indexes

Every index:

1. **Slows writes:** each `INSERT` updates every index. An `UPDATE` touching an indexed column updates that index (and in PostgreSQL, any non-HOT update inserts entries in every index). `DELETE` leaves work for vacuum or purge.
2. **Uses storage and memory:** indexes compete with table data for the buffer pool.
3. **Adds planning work** and potential for a wrong choice.
4. **Locking:** in MySQL, locking reads and updates lock **index records** (including gaps), so index design affects locking behaviour (see [Locks, Deadlocks and MVCC](locks-mvcc.md)).

A write-heavy table with ten indexes may spend most of its write time maintaining them. Remove unused indexes: PostgreSQL `pg_stat_user_indexes.idx_scan = 0` over a long period, MySQL `sys.schema_unused_indexes`. MySQL 8 **invisible indexes** let you test the impact of dropping one safely.

## Other index types (awareness)

| Type | Engine | Use |
|---|---|---|
| Unique index | Both | Enforces uniqueness (idempotency keys, external references). The correct way to prevent duplicates under concurrency |
| Partial index | PostgreSQL (`WHERE` clause) | Index only interesting rows: pending payments, active records. Smaller and faster |
| Expression / functional index | PG, MySQL 8.0.13+ | Index `lower(email)`, JSON fields |
| GIN | PostgreSQL | JSONB containment, arrays, full-text search, trigram search |
| GiST / SP-GiST | PostgreSQL | Geospatial, ranges, exclusion constraints (no overlapping bookings) |
| BRIN | PostgreSQL | Tiny index for huge, naturally ordered tables (append-only events by time) |
| Hash | PostgreSQL | Equality only. Rarely worth it |
| Full-text | MySQL, PG (GIN on tsvector) | Text search. Large-scale search belongs in a search engine |
| Descending indexes | Both (MySQL 8.0+ honours DESC) | Mixed-direction sorts |

## Creating indexes safely in production

- **PostgreSQL:** `CREATE INDEX` blocks writes on the table for the duration. Use **`CREATE INDEX CONCURRENTLY`**, which avoids blocking writes but takes longer, cannot run inside a transaction block, and can leave an `INVALID` index on failure (drop and retry). Flyway and Liquibase migrations need special handling for this (non-transactional migration).
- **MySQL 8 InnoDB:** most index additions are **online DDL** (`ALGORITHM=INPLACE, LOCK=NONE`), but they still consume I/O and can cause replica lag. Large tables are often changed with `gh-ost` or `pt-online-schema-change`.
- Always watch for lock queues: a DDL statement waiting for a lock can block every query behind it (see [Locks, Deadlocks and MVCC](locks-mvcc.md)). Set `lock_timeout` in PostgreSQL migrations.

## Real-world backend examples

```sql
-- Idempotency: the database enforces "process once" even with concurrent retries
CREATE UNIQUE INDEX uq_payments_idem ON payments (merchant_id, idempotency_key);

-- Merchant dashboard: recent payments per merchant, filtered by status, newest first
CREATE INDEX idx_pay_m_s_c ON payments (merchant_id, status, created_at DESC);

-- Outbox relay polls only unpublished rows: tiny partial index (PostgreSQL)
CREATE INDEX idx_outbox_unpublished ON outbox (created_at) WHERE published_at IS NULL;

-- Case-insensitive login lookups
CREATE UNIQUE INDEX uq_users_email_lower ON users (lower(email));
```

In JPA you can declare indexes with `@Table(indexes = @Index(...))`, but manage production schemas with migrations (Flyway/Liquibase), not `ddl-auto`.

## Failure scenarios and edge cases

| Scenario | Effect | Mitigation |
|---|---|---|
| Missing index on a foreign key | Joins and cascaded deletes scan the child table. In PostgreSQL, deleting a parent row scans the child to check references, and lock contention grows | Index foreign key columns (InnoDB requires/creates one automatically. PostgreSQL does not) |
| Too many indexes on a hot table | Insert latency up, replica lag | Audit and remove unused ones |
| `CREATE INDEX` without `CONCURRENTLY` on a big table | Writes blocked for minutes | Concurrent or online DDL |
| Random UUID keys | Index fragmentation and cache misses | Time-ordered ids |
| Index bloat (PG) after heavy updates | Larger, slower index | `REINDEX CONCURRENTLY` (PG 12+), better vacuum |
| Duplicate detection done in application code | Race condition creates duplicates | Unique index + handle the constraint violation |
| Query fast in dev, slow in prod | Different data distribution, plan differs | Test with production-like data, check `EXPLAIN` in prod |

## Performance and scalability considerations

- Design indexes **from your query patterns**, not from columns. List the top queries by frequency and cost (`pg_stat_statements`, slow query log) and design composite indexes for them.
- One well-designed composite index often replaces several single-column indexes.
- Narrow keys mean higher fan-out and smaller indexes.
- Index-only and covering scans can be an order of magnitude faster on hot paths.
- Keyset pagination is fast only with an index matching the sort key (see [API Design](../01-fundamentals/api-design.md)).

## Trade-offs

| Decision | Benefit | Cost |
|---|---|---|
| Add index | Faster matching reads | Slower writes, storage, memory |
| Composite vs separate indexes | One index serves filter + sort | Less flexible for other column orders |
| Covering index | Avoids table lookups | Bigger index, more write cost |
| Partial index | Small, targeted | Only usable when the query predicate implies the index predicate |
| Unique constraint | Correctness under concurrency | Insert must check uniqueness |

## Common mistakes and misconceptions

- "An index always makes queries faster." Not for unselective predicates, and never for writes.
- Indexing every column individually.
- Wrong column order in composite indexes (range column first).
- Wrapping indexed columns in functions.
- Not indexing foreign keys in PostgreSQL.
- Relying on application checks for uniqueness.
- Assuming `LIKE '%term%'` can use a B-tree.
- Believing "the database will figure it out" with stale statistics.

## Interview questions

<details>
<summary>1. How does a B+tree index work, and why is lookup fast?</summary>

It is a balanced tree of pages. Internal nodes hold separator keys and child pointers, and leaves hold the keys in sorted order plus row pointers, linked to their neighbours. A lookup binary-searches each node from the root down to a leaf. Because each page holds hundreds of keys, the tree is only 3–4 levels deep even for billions of rows, and the top levels stay in memory, so a lookup needs very few disk reads. Range scans find the first key and then walk the linked leaves.
</details>

<details>
<summary>2. Why is column order important in a composite index?</summary>

The index is sorted by the first column, then the second within it, and so on. It can only seek efficiently on a leftmost prefix. Once a column is used with a range condition, later columns can't narrow the search, and they only help as filters or for covering. Put equality columns first, then the column used for sorting or ranges. A well-ordered index can serve filtering, sorting and `LIMIT` together.
</details>

<details>
<summary>3. What is selectivity, and why might the database ignore an index?</summary>

Selectivity is the fraction of rows a predicate matches. When it is high (many rows), using the index means many random lookups into the table, which costs more than reading the table sequentially, so the planner picks a sequential or bitmap scan. Other reasons: functions or type casts on the column, a leading wildcard, not using the leftmost prefix, `OR` or negation, stale statistics, or a tiny table.
</details>

<details>
<summary>4. What is a covering index and an index-only scan?</summary>

An index containing every column a query needs, so the database answers from the index without visiting the table. In PostgreSQL that is an index-only scan, and it also needs the visibility map to mark pages all-visible, otherwise it fetches heap pages to check visibility. `INCLUDE` adds non-key payload columns. In InnoDB, secondary indexes include the PK, so a query needing only indexed columns plus the PK is covered.
</details>

<details>
<summary>5. What does an index cost?</summary>

Every insert writes to every index. Updates to indexed columns modify indexes (and non-HOT updates in PostgreSQL touch all indexes). Indexes consume disk and buffer memory, add vacuum or purge work, give the planner more choices, and in MySQL influence which records get locked. That's why unused and redundant indexes should be dropped.
</details>

<details>
<summary>6. How would you index a query like WHERE merchant_id = ? AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 50?</summary>

A composite index on `(merchant_id, created_at DESC)`, possibly with `INCLUDE` for the selected columns. The database seeks to the merchant, walks entries in the date range already sorted descending, and stops after 50, with no sort step and minimal reads.
</details>

<details>
<summary>7. How do you prevent duplicate payments when two retries arrive concurrently?</summary>

A unique index on the idempotency key (scoped by merchant or client). Both transactions try to insert. One succeeds, and the other gets a unique violation that the application maps to "already processed" and returns the stored result. Application-level "check then insert" races without the constraint.
</details>

<details>
<summary>8. Why might an index on a status column be useless, and what would you do instead?</summary>

A status with a few values has low selectivity. For common values the planner scans anyway, and the index only adds write cost. If queries target a rare value ("PENDING older than 10 minutes"), a partial index `WHERE status = 'PENDING'` on `created_at` is tiny and effective. Otherwise include status as a leading equality column in a composite index with a more selective column.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A query filtering WHERE date(created_at) = '2025-03-01' is slow even though created_at is indexed.</summary>

The function on the column prevents index use because the index stores `created_at` values, not `date(created_at)`. Rewrite as `created_at >= '2025-03-01' AND created_at < '2025-03-02'` (sargable), or add an expression index. Check the time zone handling too, since `date()` on a `timestamptz` depends on the session time zone.
</details>

<details>
<summary>Scenario B: After adding three indexes to support a new dashboard, the payment ingestion API's p99 rose by 40%.</summary>

Each insert now maintains three more indexes, increasing write I/O, WAL volume and lock time, and possibly replica lag. Options: consolidate into one composite index that serves the dashboard, serve the dashboard from a read replica or a separate read model (CQRS, populated via CDC), or use partial indexes to cover only the rows the dashboard needs.
</details>

<details>
<summary>Scenario C: EXPLAIN shows a Seq Scan on a 50-million-row table for WHERE customer_id = ?, even though an index exists.</summary>

Check whether the parameter type matches the column type (an implicit cast on the column disables the index), whether statistics are stale (a bulk load just happened), whether the value is extremely common (estimates say most rows match), and whether the index is valid (failed `CREATE INDEX CONCURRENTLY` leaves it invalid). Run `EXPLAIN (ANALYZE, BUFFERS)` with the real parameter value, compare estimated and actual rows, and run `ANALYZE` if estimates are off.
</details>

## What an SDE-2 should know

- B+tree structure, fan-out, depth, lookup, range scan and splits.
- Heap vs clustered organisation and the extra lookup each implies.
- Selectivity and the planner's choice between index, bitmap and sequential scans.
- Composite index ordering (equality, then sort or range) and the leftmost prefix rule.
- Covering indexes and index-only scans.
- The reasons an index is ignored and the fixes.
- Write overhead, unique constraints for correctness, and safe index creation in production.

## Quick revision summary

- B+tree: balanced, high fan-out, 3–4 levels, linked leaves for ranges.
- InnoDB: clustered PK; secondaries store PK (double lookup). PG: heap + TIDs; index-only needs visibility map.
- Selective predicate → index scan. Unselective → seq scan. In between → bitmap scan (PG).
- Composite: leftmost prefix; equality first, then sort/range. One good index can filter, sort and limit.
- Functions, casts, leading wildcards, stale stats defeat indexes.
- Every index costs writes. Drop unused ones. Use unique indexes for idempotency.
- PG: `CREATE INDEX CONCURRENTLY`. MySQL: online DDL / gh-ost.

## Sources

- PostgreSQL documentation, Indexes (types, multicolumn, index-only scans, partial, expression): https://www.postgresql.org/docs/current/indexes.html
- PostgreSQL documentation, B-tree implementation: https://www.postgresql.org/docs/current/btree.html
- PostgreSQL documentation, `CREATE INDEX` (CONCURRENTLY, INCLUDE): https://www.postgresql.org/docs/current/sql-createindex.html
- PostgreSQL documentation, Planner cost constants: https://www.postgresql.org/docs/current/runtime-config-query.html
- MySQL 8.0 reference, How MySQL uses indexes: https://dev.mysql.com/doc/refman/8.0/en/mysql-indexes.html
- MySQL 8.0 reference, Multiple-column indexes: https://dev.mysql.com/doc/refman/8.0/en/multiple-column-indexes.html
- MySQL 8.0 reference, Skip scan range access: https://dev.mysql.com/doc/refman/8.0/en/range-optimization.html#range-access-skip-scan
- MySQL 8.0 reference, Invisible indexes: https://dev.mysql.com/doc/refman/8.0/en/invisible-indexes.html
- MySQL 8.0 reference, Online DDL: https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl.html
- Markus Winand, *Use The Index, Luke*: https://use-the-index-luke.com/
- MongoDB documentation, the ESR rule: https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/
