# Spring Data JPA and Hibernate

**Priority: Must know.** JPA is where many performance and correctness bugs hide: N+1 queries, `LazyInitializationException`, unexpected updates from dirty checking, `save()` doing a `SELECT` first, broken `equals`/`hashCode`, and disabled batching. You should understand the persistence context well enough to predict what SQL Hibernate will run. Transactions are in [Transaction Management](transactions.md), database-side optimisation in [Query Optimization](../04-databases/query-optimization.md).

Versions: Spring Boot 3 ships **Hibernate ORM 6.x** and **Jakarta Persistence 3.x** (`jakarta.persistence.*`).

## The layers

```mermaid
flowchart TB
    R[Spring Data repository interface<br/>PaymentRepository extends JpaRepository] --> SJR[SimpleJpaRepository<br/>+ derived/@Query methods]
    SJR --> EM[EntityManager<br/>JPA API]
    EM --> H[Hibernate Session<br/>persistence context, dirty checking, flush]
    H --> J[JDBC]
    J --> P[HikariCP connection]
    P --> DB[(Database)]
```

- **JPA** is the specification. **Hibernate** is the implementation. **Spring Data JPA** generates repository implementations on top of the `EntityManager`.
- The `EntityManager` injected into Spring beans is a **shared, thread-safe proxy** that routes to the `EntityManager` bound to the current transaction (or creates one per operation outside a transaction).

## The persistence context

The **persistence context** is a per-`EntityManager` map of managed entities keyed by type and id. In Spring it normally lives **for the duration of a transaction** (transaction-scoped), or for the whole web request with Open Session in View.

It provides:

1. **Identity guarantee / first-level cache:** within one persistence context, `find(Payment.class, 42)` twice returns the **same instance**, and the second call doesn't hit the database.
2. **Automatic dirty checking:** Hibernate keeps a snapshot of each managed entity's loaded state. At **flush**, it compares current state to the snapshot and issues `UPDATE`s for changed entities. **You don't call `save()` to persist changes to a managed entity.**
3. **Write-behind:** inserts, updates and deletes are queued and executed at flush time, ordered and possibly batched.

### Entity states

```mermaid
stateDiagram-v2
    [*] --> Transient: new Payment()
    Transient --> Managed: persist()
    Managed --> Removed: remove()
    Managed --> Detached: transaction ends / clear() / detach()
    Detached --> Managed: merge() (returns a managed copy)
    Removed --> [*]: flush + commit (DELETE)
    Managed --> Managed: field changes tracked, UPDATE at flush
```

| State | In persistence context? | Has DB row? | Changes saved automatically? |
|---|---|---|---|
| Transient | No | No | No |
| Managed | Yes | Yes (or pending insert) | **Yes**, at flush |
| Detached | No | Yes | No. `merge()` copies its state onto a managed instance |
| Removed | Yes, scheduled for delete | Until flush | |

### Flush

Flush synchronises pending changes to the database (executes SQL) **without committing**. With the default `FlushModeType.AUTO`, Hibernate flushes:

- Before transaction commit.
- **Before executing a JPQL/HQL or native query** whose results could be affected by pending changes, so queries see your own uncommitted modifications.
- When you call `flush()` explicitly.

Consequences: an `UPDATE` may run at a surprising point (just before an unrelated query), and a constraint violation may surface at flush or commit rather than at the line that changed the entity. Call `flush()` explicitly when you need errors (like unique violations) to surface at a specific point.

## Spring Data's save(): persist or merge

```java
// SimpleJpaRepository.save (simplified)
public <S extends T> S save(S entity) {
    if (entityInformation.isNew(entity)) {
        em.persist(entity);
        return entity;
    } else {
        return em.merge(entity);
    }
}
```

`isNew()` is decided by:

1. A `@Version` attribute: new if the version is `null` (for wrapper types) or 0 for primitives in some cases.
2. Otherwise the id: new if the id is `null` (or 0 for primitive ids).
3. Or your entity implements `Persistable<ID>` with its own `isNew()`.

The trap: entities with **application-assigned ids** (UUIDs set in the constructor, natural keys) look "not new", so `save()` calls `merge()`, which first issues a **`SELECT`** to load the existing row, then an `INSERT`. That doubles the round trips for every insert. Fix with a `@Version` field, or implement `Persistable` (for example with a transient `isNew` flag set by `@PostLoad`/`@PostPersist`).

Also, **`save()` on a managed entity is redundant**: changes would be flushed anyway. And `merge()` returns a *different* instance: keep using the returned object.

## Fetching: lazy, eager and the N+1 problem

### Defaults

| Association | Default fetch type | Recommendation |
|---|---|---|
| `@ManyToOne`, `@OneToOne` | **EAGER** | Set **`fetch = FetchType.LAZY`** explicitly |
| `@OneToMany`, `@ManyToMany` | LAZY | Keep lazy |

Eager associations are loaded every time the entity is loaded, often with extra queries, and **you can't turn eager into lazy per query**. You can, however, turn lazy into eager per query (fetch joins, entity graphs). So make everything lazy and fetch what each use case needs.

Lazy associations are populated with **proxies** (for single-valued) or **persistent collections** (`PersistentBag`, `PersistentSet`) that load on first access, which requires an open persistence context.

### N+1

```java
@Transactional(readOnly = true)
public List<OrderDto> recentOrders(String customerId) {
    List<Order> orders = orderRepo.findTop50ByCustomerIdOrderByCreatedAtDesc(customerId); // 1 query
    return orders.stream()
            .map(o -> new OrderDto(o.getId(), o.getItems().size()))   // 1 query per order -> 50 more
            .toList();
}
```

Fixes:

| Technique | How | Notes |
|---|---|---|
| **Fetch join** | `@Query("select o from Order o join fetch o.items where o.customerId = :c")` | One query. Duplicates parent rows per child (Hibernate 6 deduplicates entity results automatically; older versions needed `distinct`). **Can't be combined safely with pagination** of the parent (see below) |
| **Entity graph** | `@EntityGraph(attributePaths = "items")` on the repository method | Declarative fetch join per method |
| **Batch fetching** | `@BatchSize(size = 50)` on the association, or `spring.jpa.properties.hibernate.default_batch_fetch_size=50` | Loads lazy collections for up to N parents in one `IN (...)` query: 1 + ceil(N/50) queries. Works well with pagination. A good global default |
| **DTO projection** | `select new com.acme.OrderSummary(o.id, count(i)) from Order o left join o.items i group by o.id`, or interface projections | Fetch only what you need, no entities managed. Best for read endpoints |
| Subselect fetching | `@Fetch(FetchMode.SUBSELECT)` | Loads collections for all parents of the previous query with a subquery |

### Pagination with fetch joins

Fetch-joining a **collection** and paginating (`Pageable`, `setMaxResults`) can't be done in SQL correctly (the limit would cut child rows), so Hibernate fetches **all** rows and paginates **in memory**, logging a warning (`HHH90003004: firstResult/maxResults specified with collection fetch; applying in memory`). On large tables that's a memory and performance disaster. Fixes: paginate ids first, then fetch entities with the collection for those ids, or use batch fetching. You can make Hibernate fail fast with `hibernate.query.fail_on_pagination_over_collection_fetch=true`.

Fetch-joining **two bag collections** (`List` without index) throws `MultipleBagFetchException`, and turning them into `Set`s "fixes" the exception but creates a Cartesian product. Fetch one collection per query, or use batch fetching for the others.

### LazyInitializationException

Accessing an unloaded lazy association after the persistence context has closed (the transaction ended, the entity is detached):

```
org.hibernate.LazyInitializationException: could not initialize proxy [Merchant#42] - no Session
```

Common causes: returning entities from a `@Transactional` service and serializing them in the controller (Jackson touches lazy fields), accessing associations in `@Async` code, or toString/logging of entities.

Fixes: fetch what you need inside the transaction (fetch join, entity graph), map to DTOs inside the service, or use projections. **Not** `FetchType.EAGER` everywhere, and not relying on Open Session in View (`spring.jpa.open-in-view`, true by default with a startup warning), which hides the problem by keeping the persistence context (and potentially a connection) for the whole request and lets views issue N+1 queries during rendering. Most teams set `spring.jpa.open-in-view=false`.

## Identifiers

| Strategy | How | Batching inserts? | Notes |
|---|---|---|---|
| `IDENTITY` | Database auto-increment / identity column | **No**: Hibernate must execute each insert immediately to get the id | Common with MySQL |
| **`SEQUENCE`** | Database sequence | **Yes** | Preferred on PostgreSQL. Hibernate's **pooled optimizer** fetches ids in blocks of `allocationSize` (default **50**), so one sequence call per 50 inserts. The sequence's `INCREMENT BY` must match `allocationSize` |
| `TABLE` | Emulated sequence in a table | Yes | Slow (row locks). Avoid |
| `UUID` (`@UuidGenerator` / `GenerationType.UUID`) | Generated in the application | Yes | Prefer time-ordered UUIDs (v7) for B-tree locality. See [Relational Internals](../04-databases/relational-internals.md) |

## equals and hashCode for entities

Entities have identity problems: the id is `null` before persist, Hibernate may hand you proxies (subclasses), and entities move through states. Rules that work:

- Don't use Lombok's `@Data`/`@EqualsAndHashCode` on entities (includes all fields and lazy associations, causing lazy loading, recursion and changing hash codes).
- Either rely on default object identity (fine within one persistence context), or implement `equals` on the id with a **constant `hashCode`** so the hash doesn't change when the id is assigned:

```java
@Override
public boolean equals(Object o) {
    if (this == o) return true;
    if (!(o instanceof Payment other)) return false;          // instanceof handles Hibernate proxies (subclasses)
    return id != null && id.equals(other.getId());           // getId() works on proxies without initialising
}

@Override
public int hashCode() {
    return getClass().hashCode();                             // stable across state transitions
}
```

- Or, with a natural business key that is immutable (an assigned UUID), base both on that key.
- Never include associations in `toString()`.

## Associations done right

```java
@Entity
public class Order {
    @Id @GeneratedValue(strategy = GenerationType.SEQUENCE)
    private Long id;

    @OneToMany(mappedBy = "order", cascade = CascadeType.ALL, orphanRemoval = true)
    private List<OrderItem> items = new ArrayList<>();

    @ManyToOne(fetch = FetchType.LAZY)            // override the EAGER default
    @JoinColumn(name = "customer_id")
    private Customer customer;

    @Version
    private long version;                          // optimistic locking

    public void addItem(OrderItem item) {          // keep both sides in sync
        items.add(item);
        item.setOrder(this);
    }
    public void removeItem(OrderItem item) {
        items.remove(item);
        item.setOrder(null);
    }
}
```

- The **owning side** is the side with the foreign key (`@ManyToOne` / `@JoinColumn`). The `mappedBy` side is the inverse: changes only to the inverse side are **not persisted**.
- Prefer **unidirectional `@ManyToOne`** plus queries over large bidirectional collections. A `@OneToMany` collection for "all payments of a merchant" loads unbounded data.
- `cascade = ALL` and `orphanRemoval = true` fit parent-owned children (order items). Don't cascade to shared entities (`Customer`).
- **Avoid `@ManyToMany`** with extra data. Model the join table as an entity.

## Locking

| Need | JPA | SQL |
|---|---|---|
| Optimistic concurrency | `@Version` field (long or timestamp) | `UPDATE ... SET version = version + 1 WHERE id = ? AND version = ?`. 0 rows → `OptimisticLockException` → Spring's `ObjectOptimisticLockingFailureException` |
| Pessimistic write lock | `@Lock(LockModeType.PESSIMISTIC_WRITE)` on a repository method | `SELECT ... FOR UPDATE` |
| Pessimistic read lock | `PESSIMISTIC_READ` | `FOR SHARE` |
| Lock timeout | `@QueryHints(@QueryHint(name = "jakarta.persistence.lock.timeout", value = "3000"))` | Engine-dependent (`NOWAIT`, `lock_timeout`) |

```java
public interface AccountRepository extends JpaRepository<Account, Long> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select a from Account a where a.id = :id")
    Optional<Account> findByIdForUpdate(@Param("id") Long id);
}
```

Theory and engine behaviour are in [ACID and Isolation](../04-databases/acid-isolation.md) and [Locks, Deadlocks and MVCC](../04-databases/locks-mvcc.md).

## Bulk operations and the persistence context

```java
@Modifying(clearAutomatically = true, flushAutomatically = true)
@Query("update Payment p set p.status = 'EXPIRED' where p.status = 'PENDING' and p.createdAt < :cutoff")
int expirePending(@Param("cutoff") Instant cutoff);
```

Bulk JPQL updates and deletes go **straight to the database, bypassing the persistence context**: managed entities in memory keep stale values, `@Version` isn't incremented automatically, lifecycle callbacks and cascades don't run. `clearAutomatically` clears the context afterwards. `flushAutomatically` flushes pending changes first.

**Derived delete methods** (`deleteByStatus`) load every entity and delete them one by one (to run cascades and callbacks), which is slow for large sets. Use a bulk `@Modifying` query when callbacks aren't needed.

### Large batch processing

For imports and jobs, keep the persistence context small:

```java
@Transactional
public void importLedger(Stream<LedgerRecord> records) {
    int i = 0;
    for (Iterator<LedgerRecord> it = records.iterator(); it.hasNext(); ) {
        em.persist(LedgerEntry.from(it.next()));
        if (++i % 50 == 0) {          // match hibernate.jdbc.batch_size
            em.flush();
            em.clear();               // release managed entities; otherwise memory and dirty checking grow
        }
    }
}
```

Enable JDBC batching (`hibernate.jdbc.batch_size`, `order_inserts`, `order_updates`, driver rewrite flags). See [Query Optimization](../04-databases/query-optimization.md). For very large jobs, split into chunked transactions (Spring Batch) rather than one huge transaction.

## Read-only transactions

`@Transactional(readOnly = true)` with JPA lets Spring set Hibernate's session to read-only and flush mode to `MANUAL`: Hibernate **skips dirty checking and snapshots**, saving memory and CPU for read-heavy operations, and the JDBC connection is marked read-only (which some drivers and routing data sources use). It is a performance and routing hint, not a security control. Make it the default on read services.

## Queries in Spring Data

| Style | Example | When |
|---|---|---|
| Derived query | `findByMerchantIdAndStatusOrderByCreatedAtDesc` | Simple predicates. Avoid long method names |
| `@Query` JPQL | `@Query("select p from Payment p where ...")` | Anything non-trivial |
| Native query | `@Query(value = "...", nativeQuery = true)` | Database-specific features (`FOR UPDATE SKIP LOCKED`, window functions, JSONB) |
| Projections | Interface projection `PaymentSummary { String getId(); BigDecimal getAmount(); }`, class/record DTOs | Read endpoints |
| Specifications / Criteria | `JpaSpecificationExecutor` | Dynamic filters (search screens) |
| Querydsl / jOOQ | Type-safe query builders | Complex reporting queries |
| Keyset scrolling | `Window<T>` with `ScrollPosition` | Large paginated reads (see [API Design](../01-fundamentals/api-design.md)) |

## Second-level cache (awareness)

Hibernate's optional **second-level cache** (per `EntityManagerFactory`, shared across sessions, via JCache providers such as Ehcache or Infinispan) caches entities by id. It suits read-mostly reference data (currencies, fee schedules). It adds staleness risks in multi-instance deployments unless using a distributed or invalidating cache, and it doesn't help most query patterns. Application-level caching with explicit control is usually preferable (see [Caching Strategies](../05-redis-caching/caching-strategies.md)).

## Observing what Hibernate does

```properties
# Log SQL with bind parameters (development only)
logging.level.org.hibernate.SQL=debug
logging.level.org.hibernate.orm.jdbc.bind=trace
# Statistics: queries, entity loads, flushes, cache hits
spring.jpa.properties.hibernate.generate_statistics=true
```

`spring.jpa.show-sql=true` prints to stdout without parameters. Prefer logger configuration or datasource-proxy / p6spy, and assert query counts in tests to catch N+1 regressions.

## Real-world backend examples

- **Order history endpoint:** paginate order ids with keyset pagination, then load those orders with items via batch fetching, and map to DTOs in a read-only transaction.
- **Payment state transition:** load the payment (managed), call `payment.capture()` which validates and changes state, and let dirty checking flush the update with a `@Version` check. No `save()` needed.
- **Nightly expiry:** a bulk `@Modifying` update for pending payments older than 30 minutes instead of loading thousands of entities.
- **Import of a settlement file:** sequence ids with `allocationSize=50`, JDBC batching, `flush`/`clear` every 50 records, chunked transactions.

## Failure scenarios and edge cases

| Symptom | Cause | Fix |
|---|---|---|
| Hundreds of queries per request | N+1 | Fetch joins, entity graphs, batch fetching, DTOs |
| `LazyInitializationException` | Access after the transaction | Fetch inside the transaction, DTOs, OSIV off |
| Unexpected `UPDATE`s | Dirty checking on entities modified in a transaction (even unintentionally, e.g. normalising a field in a getter or a mapper) | Don't mutate managed entities casually. Read-only transactions for reads |
| `SELECT` before every insert | `save()` calls `merge()` for assigned ids | `@Version` or `Persistable` |
| Batch inserts not batched | `IDENTITY` ids, batching disabled | `SEQUENCE`, `hibernate.jdbc.batch_size` |
| Memory grows in a batch job | Persistence context holding all entities | `flush()` + `clear()`, chunked transactions |
| `HHH90003004` warning, slow pagination | Collection fetch join with pagination | Two-step id query or batch fetching |
| `MultipleBagFetchException` | Fetch-joining two `List` collections | One collection per query, batch fetching |
| Stale data after bulk update | Bulk query bypasses the persistence context | `clearAutomatically = true` |
| `ObjectOptimisticLockingFailureException` | Concurrent modification | Retry or return 409 |
| Changes to a collection not saved | Updated only the inverse (`mappedBy`) side | Update the owning side via helper methods |

## Performance considerations

- Count queries per request in tests. It is the cheapest way to prevent N+1 regressions.
- Prefer projections for reads, entities for writes (where dirty checking and invariants help).
- Keep transactions and persistence contexts small. Dirty checking cost grows with managed entities.
- Default `hibernate.default_batch_fetch_size` (for example 16–100) is a low-risk global improvement.
- `hibernate.query.in_clause_parameter_padding=true` reduces plan cache churn for `IN` lists of varying size.

## Trade-offs

| Approach | Benefit | Cost |
|---|---|---|
| JPA entities | Productivity, dirty checking, rich domain model | Hidden SQL, learning curve, performance traps |
| DTO projections | Efficient reads | More query definitions |
| Native SQL / jOOQ | Full SQL power, predictable | Less portability, manual mapping |
| Spring Data JDBC | Simpler model, no lazy loading or persistence context | Fewer features, aggregate-oriented constraints |

## Common mistakes and misconceptions

- **Calling `save()` after modifying a managed entity** (harmless but shows misunderstanding) or expecting changes on a detached entity to persist without `merge`.
- **EAGER fetching** as a fix for lazy loading errors.
- **Returning entities from controllers.**
- **Lombok `@Data` on entities.**
- **Using `IDENTITY` and expecting batch inserts.**
- **Assuming a JPQL bulk update keeps managed entities in sync.**
- **Huge bidirectional collections** loaded by accident.
- **Thinking `readOnly = true` prevents writes at the database level.** It's a hint, and behaviour depends on driver and database.

## Interview questions

<details>
<summary>1. What is the persistence context and what does it give you?</summary>

A per-`EntityManager` (usually per-transaction) set of managed entity instances keyed by id. It guarantees one instance per row within the context (first-level cache), tracks changes by comparing entities against loaded snapshots (dirty checking) and writes them at flush, and queues inserts, updates and deletes until flush. Entities leave it when the transaction ends, becoming detached.
</details>

<details>
<summary>2. When does Hibernate flush?</summary>

With the default AUTO mode: before commit, before executing queries that might be affected by pending changes, and when `flush()` is called explicitly. Flushing executes SQL but doesn't commit. Constraint violations therefore may surface at flush or commit rather than where the entity was modified.
</details>

<details>
<summary>3. Explain the N+1 problem and its fixes.</summary>

Loading N parent entities with one query, then triggering one query per parent when accessing a lazy association, gives N+1 round trips. Fixes: a fetch join or entity graph to load the association in the same query, batch fetching (`@BatchSize` or `default_batch_fetch_size`) to load associations for many parents in one `IN` query, or DTO projections that select exactly what's needed. Detect via query-count assertions and SQL logs.
</details>

<details>
<summary>4. What causes LazyInitializationException and how do you fix it properly?</summary>

Accessing an uninitialised lazy association after its persistence context closed, typically when entities are serialized outside the transactional service or passed to async code. Fix it by loading what the use case needs inside the transaction (fetch join, entity graph, batch fetch) and mapping to DTOs before returning. Avoid making associations eager or relying on Open Session in View.
</details>

<details>
<summary>5. How does Spring Data decide between persist and merge in save()?</summary>

`SimpleJpaRepository.save` calls `persist` if the entity is new and `merge` otherwise. New is determined by a null (or 0) `@Version`, otherwise a null id, or a custom `Persistable.isNew()`. With application-assigned ids and no version, entities look not new, so `merge` runs a `SELECT` before inserting. Adding `@Version` or implementing `Persistable` avoids that.
</details>

<details>
<summary>6. Why can't Hibernate batch inserts with IDENTITY ids?</summary>

The id is generated by the database during the insert, and Hibernate needs it to place the entity in the persistence context, so it executes each insert immediately. With sequences (and the pooled optimizer) or application-generated ids, Hibernate knows ids in advance and can group inserts into JDBC batches.
</details>

<details>
<summary>7. Why is pagination with a collection fetch join dangerous?</summary>

SQL limits apply to joined rows, not parent entities, so Hibernate can't push the limit to the database correctly. It loads all matching rows and applies pagination in memory, logging HHH90003004. On large data this causes huge memory use and slow queries. Instead, fetch a page of ids, then load those parents with their collections, or use batch fetching.
</details>

<details>
<summary>8. How should equals and hashCode be implemented for entities?</summary>

Avoid all-fields implementations (Lombok `@Data`). Either use identity semantics, or base `equals` on the id (treating null ids as unequal) with a constant per-class `hashCode` so hashing stays stable as the id is assigned, or use an immutable natural key for both. Use `instanceof` and getters to cope with Hibernate proxies. Never include lazy associations.
</details>

<details>
<summary>9. What happens with a bulk JPQL update to entities already loaded?</summary>

The update runs directly in the database. Managed entities in the persistence context keep their old in-memory values, versions aren't bumped automatically, and callbacks and cascades don't run. Clear the persistence context afterwards (`@Modifying(clearAutomatically = true)`) or avoid mixing bulk updates with loaded entities.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The merchant dashboard API issues 400 SQL queries per request and p99 is 2 s.</summary>

Enable SQL logging or Hibernate statistics in a test to see the pattern. Likely N+1 over payments and their eager `@ManyToOne` associations (merchant, customer) plus lazy collections touched by DTO mapping or Jackson. Make all to-one associations lazy, fetch exactly what the dashboard needs with a DTO projection query (or entity graph plus batch fetching), set OSIV to false so lazy access outside the service fails fast, and add a query-count assertion to prevent regressions.
</details>

<details>
<summary>Scenario B: An import of 500,000 records takes 2 hours and the heap grows to the limit.</summary>

Probably one transaction with all entities managed (dirty checking and memory grow), `IDENTITY` ids preventing batching, and `save()` doing merge selects. Switch to sequence ids with a pooled optimizer, enable JDBC batching and driver rewrite, flush and clear every batch, and split into chunked transactions (Spring Batch). Consider plain JDBC (`JdbcTemplate.batchUpdate` or `COPY` in PostgreSQL) for pure bulk loads.
</details>

<details>
<summary>Scenario C: Two support agents update the same customer and one update is silently lost.</summary>

No concurrency control: last write wins. Add `@Version` to the entity so the second update fails with an optimistic locking exception, return 409 to the client with the latest version, and pass the version (or ETag) through the API so updates are conditional (`If-Match`). See [REST](../01-fundamentals/rest-http.md).
</details>

## What an SDE-2 should know

- Persistence context: identity map, dirty checking, write-behind, flush timing.
- Entity states and `persist` vs `merge`, including Spring Data's `isNew` logic.
- Fetch defaults, N+1 fixes, pagination with fetch joins, `MultipleBagFetchException`, `LazyInitializationException` and OSIV.
- Id strategies and their effect on batching.
- Entity `equals`/`hashCode`, owning side and cascades.
- Optimistic and pessimistic locking, bulk updates and batch processing.

## Quick revision summary

- Managed entities are saved automatically at flush. `save()` = persist if new, else merge (SELECT first).
- Flush: before commit, before affected queries, on demand. SQL ≠ commit.
- Make `@ManyToOne`/`@OneToOne` LAZY. Fix N+1 with fetch join, entity graph, batch fetching or DTOs.
- Collection fetch join + pagination = in-memory pagination (HHH90003004). Two bags = `MultipleBagFetchException`.
- `IDENTITY` disables insert batching. Use `SEQUENCE` (allocationSize 50) or UUIDv7.
- `@Version` for optimistic locking. `@Lock(PESSIMISTIC_WRITE)` for `FOR UPDATE`.
- Bulk `@Modifying` bypasses the persistence context. `flush()`+`clear()` in batches.
- `spring.jpa.open-in-view=false`. `readOnly = true` skips dirty checking.

## Sources

- Hibernate ORM 6 user guide: https://docs.jboss.org/hibernate/orm/6.4/userguide/html_single/Hibernate_User_Guide.html
- Hibernate ORM user guide, fetching (batch, subselect, fetch joins): https://docs.jboss.org/hibernate/orm/6.4/userguide/html_single/Hibernate_User_Guide.html#fetching
- Hibernate ORM user guide, flushing: https://docs.jboss.org/hibernate/orm/6.4/userguide/html_single/Hibernate_User_Guide.html#flushing
- Spring Data JPA reference, persisting entities (`isNew` detection): https://docs.spring.io/spring-data/jpa/reference/jpa/entity-persistence.html
- Spring Data JPA reference, query methods, projections, locking: https://docs.spring.io/spring-data/jpa/reference/jpa/query-methods.html
- Spring Data JPA reference, `@Modifying` queries: https://docs.spring.io/spring-data/jpa/reference/jpa/query-methods.html#jpa.modifying-queries
- Spring Boot reference, JPA and Spring Data (open-in-view): https://docs.spring.io/spring-boot/reference/data/sql.html#data.sql.jpa-and-spring-data
- Jakarta Persistence 3.1 specification: https://jakarta.ee/specifications/persistence/3.1/
- Vlad Mihalcea's blog (Hibernate performance articles): https://vladmihalcea.com/tutorials/hibernate/
