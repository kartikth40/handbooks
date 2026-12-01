# Transaction Management and Propagation

**Priority: Must know.** Interviewers use `@Transactional` to test whether you understand proxies, propagation, rollback rules and resource binding. Common follow-ups: why self-invocation breaks it, why a caught exception still causes `UnexpectedRollbackException`, how `REQUIRES_NEW` can exhaust the pool, why checked exceptions commit, and why a database write and a Kafka publish are not atomic. Database-side isolation is in [ACID and Isolation](../04-databases/acid-isolation.md), proxies in [AOP and Proxies](aop-proxies.md).

## What Spring transaction management is

Spring provides a **consistent abstraction** over different transactional resources (JDBC, JPA, MongoDB, Kafka, JTA) through `PlatformTransactionManager`, with two styles:

- **Declarative:** `@Transactional` on classes or methods, applied by an AOP proxy.
- **Programmatic:** `TransactionTemplate` or the `TransactionManager` API directly.

| Transaction manager | Resource | Auto-configured when |
|---|---|---|
| `JpaTransactionManager` | JPA `EntityManager` (+ its JDBC connection) | Spring Data JPA on the classpath |
| `DataSourceTransactionManager` / `JdbcTransactionManager` | Plain JDBC `Connection` | JDBC only |
| `MongoTransactionManager` | MongoDB client session | Not auto-configured: define it yourself (requires a replica set) |
| `KafkaTransactionManager` | Kafka producer transactions | When `spring.kafka.producer.transaction-id-prefix` is set |
| `JtaTransactionManager` | XA across resources | JTA provider present (rare in microservices) |
| `ReactiveTransactionManager` variants | R2DBC, reactive Mongo | Reactive stacks |

## How @Transactional works

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Proxy
    participant TI as TransactionInterceptor
    participant TM as JpaTransactionManager
    participant TSM as TransactionSynchronizationManager<br/>(ThreadLocal)
    participant T as Target method
    C->>P: transfer(...)
    P->>TI: invoke
    TI->>TM: getTransaction(attributes)
    TM->>TM: existing transaction on this thread?<br/>apply propagation rules
    TM->>TSM: bind EntityManager / Connection to thread
    TM->>TM: connection.setAutoCommit(false), isolation, read-only, timeout
    TI->>T: proceed()
    alt returns normally
        TI->>TM: commit() → flush persistence context, COMMIT
    else throws
        TI->>TI: rollbackOn(ex)? (RuntimeException/Error by default)
        TI->>TM: rollback() or commit()
    end
    TM->>TSM: unbind, run synchronizations (afterCommit, afterCompletion)
    TM->>TM: release connection to pool
```

Key mechanics:

1. **Proxy interception:** only calls coming through the proxy are transactional (no self-invocation, no private, final or static methods).
2. **Thread binding:** the transaction's resources (JDBC connection, `EntityManager`) are bound to the current thread via `TransactionSynchronizationManager`. Repositories and `JdbcTemplate` find them there. Consequence: **transactions do not propagate to other threads** (`@Async`, `CompletableFuture`, parallel streams).
3. **Connection acquisition:** for JPA, a connection is typically obtained at transaction begin (or lazily depending on configuration) and **held until commit or rollback**. Long transactions hold pool connections (see [Connection Pooling](../04-databases/connection-pooling.md)).
4. **Commit:** for JPA, commit flushes the persistence context first, so SQL errors from flush appear at commit time.

## Transaction attributes

```java
@Transactional(
    propagation = Propagation.REQUIRED,        // default
    isolation   = Isolation.DEFAULT,           // database default
    timeout     = 5,                           // seconds; -1 = none (default)
    readOnly    = false,
    rollbackFor = {LedgerException.class},
    noRollbackFor = {NotificationException.class})
public void capture(String paymentId) { ... }
```

Class-level `@Transactional` applies to all public methods (and, since Spring 6, protected and package-private methods with class-based proxies). Method-level annotations override class-level ones.

## Propagation

Propagation decides what happens when a transactional method is called while a transaction may already exist on the thread.

| Propagation | Existing transaction | No transaction |
|---|---|---|
| **REQUIRED** (default) | **Join it** | Create a new one |
| **REQUIRES_NEW** | **Suspend** it, create an independent new one (new connection) | Create a new one |
| **NESTED** | Create a **savepoint** within the existing one. Inner rollback rolls back to the savepoint | Create a new one (like REQUIRED) |
| SUPPORTS | Join it | Run non-transactionally |
| NOT_SUPPORTED | Suspend it, run non-transactionally | Run non-transactionally |
| MANDATORY | Join it | Throw `IllegalTransactionStateException` |
| NEVER | Throw | Run non-transactionally |

### REQUIRED: one physical transaction, shared fate

All participating methods share **one physical database transaction**. Each `@Transactional` method creates a *logical* transaction scope, but there is only one commit or rollback at the outermost level.

If an inner `REQUIRED` method throws an exception that triggers rollback, the interceptor marks the **shared transaction as rollback-only**, even if the outer method catches the exception:

```java
@Service
class CheckoutService {
    private final LoyaltyService loyalty;

    @Transactional
    public void checkout(Order o) {
        orders.save(o);
        try {
            loyalty.award(o);          // @Transactional (REQUIRED), throws RuntimeException
        } catch (RuntimeException e) {
            log.warn("Loyalty failed, continuing", e);   // caught... but the transaction is now rollback-only
        }
    }   // commit attempt → UnexpectedRollbackException: "Transaction silently rolled back
        //                  because it has been marked as rollback-only". The order is NOT saved.
}
```

Fixes depending on intent:

- If loyalty failure should not affect checkout: run it in `REQUIRES_NEW` (own transaction), or better, **after commit** asynchronously (event or outbox).
- If the inner method shouldn't mark rollback for that exception, use `noRollbackFor` on the inner method.
- Don't make the inner method `@Transactional` if it's just a helper.

### REQUIRES_NEW: independent transaction

```java
@Service
class AuditService {
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void recordAttempt(String paymentId, String outcome) {
        auditRepo.save(new AuditEntry(paymentId, outcome));   // commits even if the caller rolls back
    }
}
```

- The outer transaction is **suspended** (its connection stays checked out), and the inner one gets **a second connection**. It commits or rolls back independently.
- Use cases: audit logs or failure records that must persist even when the business transaction rolls back, independent per-item commits in batches.
- **Pool deadlock risk:** under load, every thread holds one connection and waits for another. If the pool has N connections and N threads are in outer transactions, nobody can get the second connection, and all time out after `connectionTimeout`. Size the pool for it or avoid `REQUIRES_NEW` on hot paths.
- The inner transaction **cannot see** the outer transaction's uncommitted changes (different connection, and isolation applies), and can **deadlock** with the outer one if it touches rows the outer transaction locked.

### NESTED: savepoints

- Uses JDBC savepoints within the same physical transaction and connection. An inner rollback reverts to the savepoint, and the outer transaction can continue. An outer rollback undoes everything, including the "committed" nested work.
- Supported by `DataSourceTransactionManager`/`JdbcTransactionManager`. `JpaTransactionManager` supports it only for JDBC-level savepoints and with restrictions, because the JPA persistence context isn't rolled back to a savepoint. **Verify** before relying on it with JPA.

## Rollback rules

By default, Spring **rolls back on `RuntimeException` and `Error`**, and **commits on checked exceptions**, following the EJB convention.

```java
@Transactional
public void refund(String id) throws LedgerException {      // checked exception
    refunds.save(...);
    ledger.post(...);                                         // throws LedgerException
}   // Commits the refund row despite the exception, unless rollbackFor = LedgerException.class
```

- Use `rollbackFor = Exception.class` where checked exceptions are possible, or prefer unchecked domain exceptions.
- **Catching an exception and not rethrowing means no rollback.** The interceptor only sees exceptions that escape the method.
- To roll back without throwing: `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()` (couples code to Spring), or return a result and let the caller decide.

## Isolation, timeout and read-only

- `isolation`: passed to the connection for that transaction. `DEFAULT` uses the database default (PostgreSQL Read Committed, MySQL Repeatable Read). With `JpaTransactionManager`, non-default isolation requires dialect support (Hibernate's `HibernateJpaDialect` supports it). Setting isolation on an inner `REQUIRED` method that joins an existing transaction has **no effect** (the existing transaction's settings apply), and Spring can be configured to validate this (`validateExistingTransaction`).
- `timeout`: Spring sets a deadline and applies it to statements (JDBC query timeout) executed through Spring-managed resources. It doesn't interrupt arbitrary code, and doesn't limit time spent in remote calls.
- `readOnly = true`: optimisation hint. With Hibernate it skips dirty checking and sets flush mode to manual, marks the JDBC connection read-only, and can drive routing to replicas (see [Replication](../04-databases/replication-sharding.md)).

## Programmatic transactions

```java
@Service
class PaymentOrchestrator {
    private final TransactionTemplate tx;
    private final PspClient psp;

    PaymentOrchestrator(PlatformTransactionManager tm, PspClient psp) {
        this.tx = new TransactionTemplate(tm);
        this.tx.setTimeout(5);
        this.psp = psp;
    }

    public PaymentResult pay(PayCommand cmd) {
        // 1. Short transaction: record intent (idempotency key, PENDING status)
        Payment p = tx.execute(s -> payments.save(Payment.pending(cmd)));

        // 2. Remote call OUTSIDE any transaction: no connection held while waiting
        PspResult r = psp.authorize(p.toPspRequest());

        // 3. Short transaction: record outcome + outbox event atomically
        return tx.execute(s -> {
            Payment managed = payments.findById(p.getId()).orElseThrow();
            managed.apply(r);
            outbox.save(OutboxEvent.paymentUpdated(managed));
            return PaymentResult.of(managed);
        });
    }
}
```

This pattern (persist intent, call externally, persist result) is the standard way to integrate remote calls with database state. It needs idempotency and reconciliation for the crash-between-steps case (see [Idempotency](../07-distributed-systems/idempotency.md)).

## Transactions and other resources

### The dual-write problem

```java
@Transactional
public void capture(String id) {
    payments.markCaptured(id);
    kafkaTemplate.send("payment-captured", id, event);   // not part of the DB transaction
}
```

What can go wrong:

- The Kafka send succeeds, then the database commit fails: consumers process an event for a capture that never happened.
- The database commits, then the process crashes before the send: the event is lost.
- `kafkaTemplate.send` is asynchronous, so failures may surface after the method returns.

Spring can **synchronize** a Kafka transaction with a database transaction (for example by committing the Kafka transaction after the DB commit), but that is "best effort 1PC", not atomic: a crash between the two commits still leaves them inconsistent. The robust solution is the **transactional outbox**: write the event to an outbox table in the same DB transaction and publish it asynchronously. See [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md) and [Transactions and Exactly-Once Semantics](../06-kafka/transactions-eos.md).

### Remote calls inside transactions

Never call slow remote services inside a database transaction: the connection is held during the call, locks taken by earlier statements are held too, and if the call succeeds but the commit fails, the remote side effect can't be rolled back. Use the three-step pattern above.

### Transaction-bound events and callbacks

```java
@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
void sendReceipt(PaymentCaptured e) { ... }     // runs only if the transaction committed

TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
    @Override public void afterCommit() { cache.evict(paymentId); }
});
```

`AFTER_COMMIT` code runs after the commit, still on the same thread. If it throws, the transaction is already committed. Work done there is **not durable** (a crash loses it), so it's fine for cache eviction and best-effort notifications, not for guaranteed delivery. Also note that inside `afterCommit`, the original transaction's resources are still bound but already committed: writes there need `REQUIRES_NEW`.

## Common pitfalls

| Pitfall | What happens | Fix |
|---|---|---|
| Self-invocation | No transaction or wrong propagation | Separate bean, `TransactionTemplate` |
| `@Transactional` on private or final methods | Silently ignored | Public methods on Spring beans |
| Checked exception thrown | Commits | `rollbackFor`, or unchecked exceptions |
| Exception caught inside | Commits (or `UnexpectedRollbackException` if an inner REQUIRED marked rollback-only) | Rethrow, or design propagation deliberately |
| Async work inside a transaction | Runs outside it, may read uncommitted state as absent | Publish after commit, pass ids not entities |
| Remote call inside a transaction | Pool exhaustion, inconsistent outcomes | Three-step pattern, outbox |
| `REQUIRES_NEW` on hot paths | Second connection per call, pool deadlock | Avoid or size pool |
| Long transactions | Locks held, bloat, connection starvation | Short, focused transactions. Chunk batches |
| `@Transactional` on a controller | Transaction spans serialization and other work | Put it on services |
| Expecting `timeout` to stop remote calls | Only statement timeouts | Client timeouts |
| Test with `@Transactional` hides bugs | Test rolls back, never commits, so flush or constraint errors and after-commit logic don't run | Explicit flush, or test without a wrapping transaction (see [Testing](spring-testing.md)) |

## Real-world backend examples

- **Wallet transfer:** one `REQUIRED` transaction locking both accounts in id order, atomic balance checks, two ledger entries and an outbox event, all or nothing.
- **Failed payment attempt audit:** `REQUIRES_NEW` audit write so the record survives the business rollback, on a path with low concurrency.
- **Batch settlement:** non-transactional orchestrator calling a separate bean that processes each merchant in its own transaction, with failures recorded and retried.
- **Cache eviction after commit** via `TransactionSynchronization.afterCommit`, so readers don't repopulate the cache with pre-commit data.

## Interview questions

<details>
<summary>1. How does @Transactional work internally?</summary>

Spring wraps the bean in an AOP proxy. When a transactional method is invoked through it, `TransactionInterceptor` reads the attributes and asks the `PlatformTransactionManager` to get a transaction: join the existing one or create a new one according to propagation, binding the connection or `EntityManager` to the current thread via `TransactionSynchronizationManager`. The target method runs. If it returns normally the manager commits (flushing JPA first). If it throws a `RuntimeException` or `Error` (by default) it rolls back. Then it unbinds resources, runs synchronization callbacks and releases the connection.
</details>

<details>
<summary>2. Explain REQUIRED vs REQUIRES_NEW vs NESTED.</summary>

`REQUIRED` joins the current transaction or creates one, so all participants share one physical transaction and one outcome. `REQUIRES_NEW` suspends the current transaction and starts an independent one on a new connection that commits or rolls back on its own. `NESTED` creates a savepoint inside the current transaction, so an inner failure can roll back to the savepoint while the outer transaction continues, but an outer rollback undoes everything. It relies on JDBC savepoints.
</details>

<details>
<summary>3. Why does @Transactional not work when called from the same class?</summary>

The transactional behaviour lives in the proxy. An internal call goes through `this`, the target object, bypassing the proxy and therefore the interceptor. Move the method to another bean, use `TransactionTemplate`, or inject the bean's own proxy.
</details>

<details>
<summary>4. What are the default rollback rules?</summary>

Roll back on unchecked exceptions (`RuntimeException` and subclasses) and `Error`; commit on checked exceptions. Customise with `rollbackFor`/`noRollbackFor`. An exception caught inside the method doesn't trigger rollback, because the interceptor never sees it.
</details>

<details>
<summary>5. What is UnexpectedRollbackException?</summary>

It's thrown when the outer transaction tries to commit but the shared transaction was marked rollback-only by an inner participant, typically an inner `REQUIRED` method that threw an exception which the outer method caught. Spring rolls back and tells the caller its commit didn't happen. Fix by using `REQUIRES_NEW` for the inner work if it should be independent, adjusting rollback rules, or rethrowing.
</details>

<details>
<summary>6. Can a transaction span multiple threads?</summary>

No. Spring binds transactional resources to the thread. Work submitted to other threads (`@Async`, executors, `CompletableFuture`, parallel streams) runs outside the transaction, on its own connection if it uses the database, and can't see uncommitted changes. Publish work after commit and pass identifiers.
</details>

<details>
<summary>7. How can REQUIRES_NEW exhaust the connection pool?</summary>

The outer transaction keeps its connection while suspended, and the inner one needs another. If all pool connections are held by outer transactions waiting for inner ones, no connection is available and every thread waits until `connectionTimeout`. Size the pool for two connections per concurrent flow, or avoid the pattern on hot paths.
</details>

<details>
<summary>8. Why is writing to the database and publishing to Kafka in one @Transactional method unsafe?</summary>

They are separate systems without a shared atomic commit. Either the send happens and the DB commit fails, or the DB commits and the process crashes before the send, leaving the two inconsistent. Synchronizing a Kafka transaction with the DB transaction narrows the window but doesn't close it. Use the transactional outbox (or CDC) so the event is committed with the data and published reliably afterwards.
</details>

<details>
<summary>9. What does readOnly = true do?</summary>

It's an optimisation and routing hint: with Hibernate, it disables dirty checking and sets manual flush, so loaded entities aren't snapshotted. It marks the JDBC connection read-only, which some drivers optimise and routing data sources use to send reads to replicas. It doesn't guarantee writes are impossible.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: Under load, a payment API's DB pool is exhausted, and the PSP is slow. Code: @Transactional pay() { save(pending); psp.authorize(); update(result); }.</summary>

The PSP call runs inside the transaction, holding a connection (and possibly row locks) for the whole call. Split into a short transaction to save the pending payment, the PSP call outside any transaction with a timeout and circuit breaker, and a second short transaction to save the result plus an outbox event. Handle crashes between steps with idempotency keys and a reconciliation job that queries the PSP for pending payments.
</details>

<details>
<summary>Scenario B: The team wants failed payment attempts recorded even when the payment transaction rolls back. The recording is in the same class.</summary>

Move the recording to a separate bean with `@Transactional(propagation = REQUIRES_NEW)` so it commits independently, and call it through the proxy. Consider the pool impact and keep it short. Alternatively, record the failure after the business transaction rolls back (in the catch block of a non-transactional orchestrator) in its own transaction.
</details>

<details>
<summary>Scenario C: An integration test annotated with @Transactional passes, but the same code fails in production with a unique constraint violation at commit.</summary>

The test transaction rolls back without committing, and possibly without flushing, so the constraint check never executed. Call `flush()` in the test, or don't wrap the test in a transaction (clean up data explicitly or with Testcontainers per class), and test against the real database engine rather than H2.
</details>

## What an SDE-2 should know

- The proxy + interceptor + transaction manager + thread-binding mechanism.
- All propagation modes, especially REQUIRED vs REQUIRES_NEW vs NESTED, and their side effects.
- Rollback rules, rollback-only marking and `UnexpectedRollbackException`.
- Isolation, timeout and read-only semantics and their limits.
- Self-invocation, visibility, and threading limitations.
- Keeping remote calls out of transactions, the dual-write problem and the outbox solution.
- Programmatic transactions with `TransactionTemplate`.

## Quick revision summary

- `@Transactional` = proxy → `TransactionInterceptor` → `PlatformTransactionManager`. Resources bound to the thread.
- REQUIRED joins (shared fate). REQUIRES_NEW suspends + new connection. NESTED = savepoint.
- Default rollback: unchecked + Error. Checked exceptions commit. Caught exceptions don't roll back.
- Inner REQUIRED failure caught by outer → `UnexpectedRollbackException`.
- No self-invocation, no cross-thread propagation, no private/final.
- Never do remote calls inside transactions. DB + Kafka needs the outbox.
- `readOnly` = hint. `timeout` = statement deadline.

## Sources

- Spring Framework reference, Transaction management: https://docs.spring.io/spring-framework/reference/data-access/transaction.html
- Spring Framework reference, Declarative transaction implementation: https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/tx-decl-explained.html
- Spring Framework reference, Transaction propagation: https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/tx-propagation.html
- Spring Framework reference, Rolling back a declarative transaction: https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/rolling-back.html
- Spring Framework reference, Using `@Transactional`: https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/annotations.html
- Spring Framework reference, Programmatic transaction management: https://docs.spring.io/spring-framework/reference/data-access/transaction/programmatic.html
- Spring Framework reference, Transaction-bound events: https://docs.spring.io/spring-framework/reference/data-access/transaction/event.html
- Spring for Apache Kafka reference, Transactions (synchronization with other transaction managers): https://docs.spring.io/spring-kafka/reference/kafka/transactions.html
- Spring Data MongoDB reference, Transactions: https://docs.spring.io/spring-data/mongodb/reference/mongodb/client-session-transactions.html
