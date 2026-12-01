# Query Execution and Optimization

**Priority: Must know.** "This endpoint is slow, the DB is involved, what do you do?" You should be able to find the slow query, read an execution plan in PostgreSQL and MySQL, explain join algorithms, spot estimate errors, and fix the common anti-patterns that ORMs produce. Index design is in [Indexes and B+Trees](indexes-btree.md).

## How the optimizer works

SQL is declarative: you say *what*, the database decides *how*. The **cost-based optimizer** (CBO):

1. Enumerates candidate plans: access paths for each table (sequential scan, index scan, index-only scan, bitmap scan), join orders, join algorithms, and where to sort or aggregate.
2. Estimates the number of rows flowing out of each step (**cardinality estimation**) using statistics.
3. Converts that into a **cost** (abstract units combining I/O and CPU) and picks the cheapest plan.

The weakest link is almost always **row estimates**. A plan that is optimal for an estimated 10 rows can be terrible for an actual 2 million. Most "the database chose a stupid plan" incidents are estimation failures.

### Statistics

| | PostgreSQL | MySQL 8 |
|---|---|---|
| Collected by | `ANALYZE` (autovacuum runs it automatically) | Persistent InnoDB statistics, recalculated after ~10% of rows change, or `ANALYZE TABLE` |
| Contents | Null fraction, distinct count (`n_distinct`), most common values and frequencies, histogram, physical correlation | Index cardinality estimates, optional column histograms (`ANALYZE TABLE ... UPDATE HISTOGRAM`) |
| Inspect | `pg_stats` view | `information_schema.STATISTICS`, `column_statistics` |
| Correlated columns | `CREATE STATISTICS` (extended statistics: dependencies, ndistinct, MCV across columns) | Limited |

By default the planner assumes columns are **independent**. For `WHERE city = 'Mumbai' AND state = 'Maharashtra'`, it multiplies the selectivities and badly underestimates the rows, because city implies state. Extended statistics fix this in PostgreSQL.

## Reading execution plans

### PostgreSQL

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT p.id, p.amount_minor
FROM payments p
WHERE p.merchant_id = 'm_42'
  AND p.created_at >= now() - interval '1 day'
ORDER BY p.created_at DESC
LIMIT 50;
```

```
Limit  (cost=0.56..48.10 rows=50 width=24) (actual time=0.041..0.212 rows=50 loops=1)
  Buffers: shared hit=54
  ->  Index Scan using idx_pay_merchant_created on payments p
        (cost=0.56..2210.33 rows=2321 width=24) (actual time=0.040..0.205 rows=50 loops=1)
        Index Cond: ((merchant_id = 'm_42') AND (created_at >= (now() - '1 day'::interval)))
        Buffers: shared hit=54
Planning Time: 0.180 ms
Execution Time: 0.240 ms
```

How to read it:

- The plan is a **tree**. Read from the most-indented node outward. Each node feeds rows to its parent.
- `cost=startup..total`: estimated cost before the first row and for all rows.
- `rows=` (estimated) vs `actual ... rows=` (measured). **A large gap (10x or more) is the first thing to look for.**
- `loops=`: how many times the node ran (inside nested loops). Multiply per-loop numbers by loops.
- `Buffers: shared hit` (from cache) vs `read` (from disk or OS cache). This shows actual I/O.
- `Index Cond` is used to seek. `Filter` is applied after reading rows, and `Rows Removed by Filter` shows wasted work.
- **`EXPLAIN ANALYZE` executes the statement.** For `INSERT`/`UPDATE`/`DELETE`, wrap it in `BEGIN; ... ROLLBACK;`.

Common nodes:

| Node | Meaning |
|---|---|
| Seq Scan | Reads the whole table |
| Index Scan | Walks the index, fetches each row from the heap |
| Index Only Scan | Reads the index only (watch `Heap Fetches`) |
| Bitmap Index Scan + Bitmap Heap Scan | Collects matching TIDs, then reads heap pages in physical order |
| Nested Loop | For each outer row, look up inner rows |
| Hash Join | Builds a hash table on one input, probes with the other |
| Merge Join | Merges two inputs sorted on the join key |
| Sort | Sorts rows. `Sort Method: external merge Disk` means it spilled past `work_mem` |
| HashAggregate / GroupAggregate | Grouping |
| Gather / Parallel Seq Scan | Parallel query |
| Memoize (14+) | Caches inner-side results in nested loops |

### MySQL

```sql
EXPLAIN FORMAT=TREE
SELECT id, amount_minor FROM payments
WHERE merchant_id = 'm_42' AND created_at >= NOW() - INTERVAL 1 DAY
ORDER BY created_at DESC LIMIT 50;

EXPLAIN ANALYZE SELECT ...;   -- 8.0.18+: executes and reports actual timings and rows
```

Classic tabular `EXPLAIN` columns:

| Column | Key values |
|---|---|
| `type` (access type, best to worst) | `const`/`system` (single row by PK or unique), `eq_ref` (one row per join row via unique index), `ref` (non-unique index lookup), `range` (index range), `index` (full index scan), **`ALL` (full table scan)** |
| `key` | Index actually chosen (`possible_keys` lists candidates) |
| `rows`, `filtered` | Estimated rows examined and percentage remaining after conditions |
| `Extra` | `Using index` (covering, good), `Using where` (filter after read), `Using index condition` (index condition pushdown), **`Using filesort`** (extra sort step), **`Using temporary`** (temporary table, often for GROUP BY or DISTINCT) |

## Join algorithms

| Algorithm | How | Best when | Cost |
|---|---|---|---|
| **Nested loop** | For each row of the outer input, find matching inner rows (ideally via an index) | Outer side small, inner side indexed on the join key | O(outer × inner lookup). Disastrous if the outer is large and the inner is not indexed |
| **Hash join** | Build a hash table from the smaller input on the join key, then scan the other input and probe | Large unsorted inputs, equality joins | O(n + m). Needs memory (`work_mem`). Spills to disk if too large |
| **Merge join** | Both inputs sorted on the join key, walk them together | Inputs already sorted (from indexes), large inputs, range-capable | O(n + m) plus sorting if needed |

MySQL historically only had nested-loop variants (with block nested loop buffering). **Hash join arrived in MySQL 8.0.18** and replaced block nested loop for equi-joins in 8.0.20. PostgreSQL has had all three for a long time.

**Join order matters:** the optimizer chooses it, and with many tables the search space explodes (PostgreSQL switches to a genetic optimizer above `geqo_threshold`, 12 tables by default). Bad estimates early in the plan multiply through every join.

## Finding the slow queries

You can't optimise what you haven't measured:

| Tool | Engine | What it gives |
|---|---|---|
| `pg_stat_statements` | PostgreSQL | Normalised queries with total time, calls, mean time, rows and buffer usage. **Sort by total time**, not mean: a 2 ms query called 10 million times matters more than one 5-second report |
| `auto_explain` | PostgreSQL | Logs plans of queries slower than a threshold |
| `log_min_duration_statement` | PostgreSQL | Logs slow statements |
| Slow query log (`long_query_time`) | MySQL | Slow statements, rows examined |
| Performance Schema / `sys` schema | MySQL | Statement digests, waits, unused indexes |
| APM / distributed tracing | Both | Which endpoint ran which query, how often per request (spots N+1) |
| Hibernate statistics, `datasource-proxy`, p6spy | App side | Query counts per request in tests |

## Common performance anti-patterns and fixes

### N+1 queries

```java
List<Order> orders = orderRepository.findByCustomerId(customerId);  // 1 query
for (Order o : orders) {
    o.getItems().size();                                             // +1 query per order (lazy load)
}
```

One query for the list, then one per row. With 200 orders, 201 round trips. Fixes: `JOIN FETCH`, `@EntityGraph`, batch fetching (`hibernate.default_batch_fetch_size`), or a DTO projection query. Detailed in [Spring Data JPA and Hibernate](../03-spring-boot/jpa-hibernate.md). Detect with query-count assertions in tests.

### SELECT *

Fetches unnecessary columns, defeats covering indexes, increases network and memory use, and drags in TOASTed large values. Select what you need, or use projections.

### Deep OFFSET pagination

`LIMIT 20 OFFSET 200000` reads and discards 200,000 rows. Use keyset pagination (see [API Design](../01-fundamentals/api-design.md)).

### Non-sargable predicates

A predicate is **sargable** (Search ARGument ABLE) if it can use an index seek. `WHERE amount_minor / 100 > 50`, `WHERE date(created_at) = ?`, `WHERE coalesce(status, 'X') = 'Y'` are not. Rewrite so the bare column is compared to an expression.

### Large IN lists and ORM batch loading

`WHERE id IN (...10,000 ids...)` produces huge statements, plan cache churn, and may hit parameter limits (PostgreSQL's protocol limits bind parameters to 65,535). Batch into chunks of a few hundred, or use `= ANY(?)` with an array in PostgreSQL, or a temporary table join.

### Counting everything

`SELECT COUNT(*) FROM payments WHERE ...` on large tables is expensive in both engines (MVCC means rows must be checked for visibility). Use estimates (`pg_class.reltuples`), maintain counters, or avoid totals in APIs.

### Unbatched writes

Inserting 10,000 rows with 10,000 round trips is slow. Use JDBC batching:

```properties
# Hibernate batching
spring.jpa.properties.hibernate.jdbc.batch_size=50
spring.jpa.properties.hibernate.order_inserts=true
spring.jpa.properties.hibernate.order_updates=true
# Driver-level rewriting of batches into multi-row statements
# PostgreSQL JDBC URL: ?reWriteBatchedInserts=true
# MySQL Connector/J URL: ?rewriteBatchedStatements=true
```

Hibernate **cannot batch inserts for entities using `GenerationType.IDENTITY`**, because it must execute each insert immediately to get the generated id. Use `SEQUENCE` (PostgreSQL) with a pooled optimizer, or assign ids in the application (UUID v7).

### Long transactions and locks

A query can be slow because it waits for a lock, not because it computes. Check `pg_stat_activity.wait_event_type = 'Lock'` and `pg_locks`, or MySQL `performance_schema.data_lock_waits`. See [Locks, Deadlocks and MVCC](locks-mvcc.md).

### Generic plan surprises with prepared statements

PostgreSQL may switch a prepared statement to a **generic plan** (not tailored to parameter values) after five executions if it estimates no loss. With skewed data (one merchant with 40% of the rows), a generic plan can be bad for the big merchant. Symptoms: a query that is fast in `psql` with literals is slow from the application. Investigate with `EXPLAIN` on a prepared statement executed more than five times, and consider `plan_cache_mode = force_custom_plan` for that statement or session.

## A systematic optimization workflow

```mermaid
flowchart TD
    A[Slow endpoint or alert] --> B[Find the query:<br/>traces, pg_stat_statements, slow log]
    B --> C{Frequent cheap query<br/>or rare expensive one?}
    C -- frequent --> D[Reduce calls:<br/>N+1, caching, batching]
    C -- expensive --> E[EXPLAIN ANALYZE with real parameters]
    E --> F{Estimates far from actuals?}
    F -- yes --> G[ANALYZE, extended stats,<br/>rewrite predicates]
    F -- no --> H{Where is the time?}
    H --> I[Seq scan on large table: index]
    H --> J[Sort spilling: index for ORDER BY, work_mem]
    H --> K[Nested loop with many loops: index inner side or hash join]
    H --> L[Waiting on locks: transaction design]
    I & J & K & L & G & D --> M[Verify with the same measurement]
```

## Real-world backend examples

- **Merchant settlement report** ran a nested loop over 3 million transactions with a per-row subquery for fees. Rewriting the subquery as a join with a pre-aggregated CTE turned it into a hash join, from 14 minutes to 40 seconds.
- **Order history API** with 21 queries per request (N+1 on items and shipments) dropped to 2 queries with `@EntityGraph` and batch fetching. p99 fell from 450 ms to 60 ms.
- **Search by email** used `WHERE lower(email) = lower(?)` without an expression index, so it ran sequential scans at login. An expression index fixed it.
- **Daily reconciliation** inserted 2 million rows using `IDENTITY` ids, so batching was silently disabled. Switching to sequence ids with `allocationSize = 50` and `reWriteBatchedInserts=true` cut load time by about 10x.

## Failure scenarios and edge cases

| Scenario | Cause | Mitigation |
|---|---|---|
| Query suddenly slow after a deploy with no SQL change | Plan flip from changed statistics or data growth | Compare plans, `ANALYZE`, extended stats, consider plan stability tooling |
| Slow only from the app, fast in psql | Generic plan, different parameter types, different session settings | Reproduce with prepared statements, match types |
| Temporary disk usage spikes | Sorts and hashes spilling past `work_mem` | Indexes for ordering, raise `work_mem` per session for reports |
| Report kills OLTP latency | Shared resources | Run on a replica or separate analytics store |
| Runaway query | Missing timeout | `statement_timeout` (PG), `max_execution_time` (MySQL SELECTs), JDBC `setQueryTimeout`, Spring `@Transactional(timeout=...)` |

## Performance and scalability considerations

- **Round trips** often matter more than single-query speed. Fewer, well-shaped queries beat many tiny ones.
- **Timeouts are part of the design:** set a statement timeout so one bad query cannot hold connections indefinitely.
- **Separate OLTP and analytics:** heavy aggregations belong on replicas, a warehouse, or materialised views.
- **Materialised views** (PostgreSQL) or summary tables trade freshness for speed.
- **Parallel query** in PostgreSQL helps large scans and aggregations, not OLTP point queries.

## Trade-offs

| Approach | Benefit | Cost |
|---|---|---|
| New index | Faster reads | Write overhead |
| Denormalisation / summary table | Fast reads | Consistency maintenance |
| Caching results | Removes load | Staleness and invalidation (see [Caching Strategies](../05-redis-caching/caching-strategies.md)) |
| Query hints (MySQL optimizer hints, `pg_hint_plan` extension) | Force a plan | Brittle as data changes |
| ORM convenience vs handwritten SQL | Productivity | Hidden query patterns. Measure query counts |

## Common mistakes and misconceptions

- Reading `EXPLAIN` without `ANALYZE` and trusting estimates.
- Forgetting that `EXPLAIN ANALYZE` runs the statement.
- Optimising by mean time instead of total time.
- Assuming the ORM issues "one query".
- Using `IDENTITY` ids and expecting batch inserts.
- Adding indexes for every slow query without checking write impact.
- No statement timeouts.

## Interview questions

<details>
<summary>1. How do you troubleshoot a slow query?</summary>

Find it (tracing, `pg_stat_statements` or slow query log), and check whether it's slow per call or called too often. Run `EXPLAIN (ANALYZE, BUFFERS)` with realistic parameters. Compare estimated and actual rows at each node: large mismatches point to statistics or predicate problems. Look for sequential scans on big tables, filters removing most rows, sorts spilling to disk, nested loops with huge loop counts, and lock waits. Fix with indexes, query rewrites, statistics, or reducing calls, then verify with the same measurements.
</details>

<details>
<summary>2. Explain nested loop, hash and merge joins.</summary>

A nested loop looks up matching inner rows for each outer row. It's ideal when the outer side is small and the inner join key is indexed. A hash join builds a hash table from the smaller input and probes it with the larger, which is good for large unsorted equi-joins but needs memory. A merge join walks two inputs sorted on the join key, which is efficient when both are already sorted, typically via indexes. The optimizer chooses based on estimated sizes, indexes and memory.
</details>

<details>
<summary>3. What does it mean when estimated rows differ greatly from actual rows?</summary>

The planner's model is wrong. Statistics may be stale, columns may be correlated (independence assumption fails), predicates may be non-sargable or use functions, or data may be skewed with a generic plan. Wrong estimates lead to wrong join algorithms and orders. Fix with `ANALYZE`, extended statistics, query rewrites, or plan-mode changes.
</details>

<details>
<summary>4. What do "Using filesort" and "Using temporary" mean in MySQL?</summary>

`Using filesort` means MySQL must sort rows itself because no index provides the required order. It may sort in memory or on disk. `Using temporary` means it builds an internal temporary table, commonly for `GROUP BY`, `DISTINCT` or some `UNION`s. Both suggest an index matching the filter plus sort columns, or a reshaped query, might help.
</details>

<details>
<summary>5. What is the N+1 problem and how do you detect it?</summary>

Loading a list with one query, then lazily loading an association for each element with one query each. It's detected by counting queries per request: Hibernate statistics, datasource-proxy assertions in tests, or traces showing repeated identical queries. Fixes: fetch joins, entity graphs, batch fetching or DTO projections.
</details>

<details>
<summary>6. Why can't Hibernate batch inserts with IDENTITY?</summary>

With `IDENTITY`, the id is generated by the database during the insert, and Hibernate needs it immediately to manage the entity in the persistence context, so it executes each insert right away instead of queueing it in a JDBC batch. Sequences (with a pooled allocation) or application-assigned ids let Hibernate know ids in advance and batch.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The transactions list API is fine for most merchants but times out for the largest one.</summary>

Data skew. For the big merchant, the plan (maybe a generic plan, or an index on `merchant_id` alone followed by a big sort) reads millions of rows. Check `EXPLAIN ANALYZE` for that merchant id with the app's prepared statement path. Fix with a composite index matching filter plus sort (`merchant_id, created_at DESC`), keyset pagination with `LIMIT`, and possibly forcing custom plans. Also add a statement timeout so one merchant cannot exhaust connections.
</details>

<details>
<summary>Scenario B: A nightly job's DB time grew from 10 minutes to 3 hours after data doubled.</summary>

Non-linear growth suggests a plan that is quadratic in effect: a nested loop without an index on the inner side, a correlated subquery per row, or an N+1 pattern in the job. Analyse the job's top statements in `pg_stat_statements`, inspect plans, add the missing index or rewrite as a set-based join, batch writes, and process in chunks with keyset iteration.
</details>

## What an SDE-2 should know

- How a cost-based optimizer uses statistics, and why estimates are the weak point.
- Reading PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` and MySQL `EXPLAIN`/`EXPLAIN ANALYZE`.
- Join algorithms and when each is chosen.
- Tools to find slow and frequent queries, and optimising by total time.
- The ORM-driven anti-patterns (N+1, `SELECT *`, unbatched writes, IDENTITY) and fixes.
- Statement timeouts and separating analytics from OLTP.

## Quick revision summary

- CBO: candidate plans, estimates from statistics, lowest cost wins. Bad estimates → bad plans.
- PG: compare `rows` vs `actual rows`. Check `Buffers`, `loops`, `Rows Removed by Filter`, Sort spills. `EXPLAIN ANALYZE` executes!
- MySQL: `type` (const > eq_ref > ref > range > index > ALL), `key`, `rows`, Extra (`Using index`, `filesort`, `temporary`).
- Nested loop (small outer + indexed inner), hash (big equi-joins), merge (sorted inputs).
- `pg_stat_statements` sorted by total time. N+1, deep OFFSET, non-sargable predicates, IDENTITY batching.
- Always set statement timeouts.

## Sources

- PostgreSQL documentation, Using EXPLAIN: https://www.postgresql.org/docs/current/using-explain.html
- PostgreSQL documentation, Statistics used by the planner (including extended statistics): https://www.postgresql.org/docs/current/planner-stats.html
- PostgreSQL documentation, `pg_stat_statements`: https://www.postgresql.org/docs/current/pgstatstatements.html
- PostgreSQL documentation, `auto_explain`: https://www.postgresql.org/docs/current/auto-explain.html
- PostgreSQL documentation, `plan_cache_mode` and `PREPARE`: https://www.postgresql.org/docs/current/sql-prepare.html
- MySQL 8.0 reference, EXPLAIN output format: https://dev.mysql.com/doc/refman/8.0/en/explain-output.html
- MySQL 8.0 reference, EXPLAIN ANALYZE: https://dev.mysql.com/doc/refman/8.0/en/explain.html#explain-analyze
- MySQL 8.0 reference, Hash join optimization: https://dev.mysql.com/doc/refman/8.0/en/hash-joins.html
- MySQL 8.0 reference, Optimizer statistics and histograms: https://dev.mysql.com/doc/refman/8.0/en/optimizer-statistics.html
- Hibernate ORM user guide, batching: https://docs.jboss.org/hibernate/orm/6.4/userguide/html_single/Hibernate_User_Guide.html#batch
- PgJDBC connection parameters (`reWriteBatchedInserts`): https://jdbc.postgresql.org/documentation/use/
