# Exception Handling

**Priority: Must know (short chapter).** You already use exceptions daily. Interviews probe the parts that cause production bugs: checked vs unchecked design, `finally` surprises, suppressed exceptions, the cost of exceptions, interruption, and how exception types interact with Spring's transaction rollback rules.

## The hierarchy

```mermaid
flowchart TB
    T[Throwable] --> E[Exception]
    T --> Er[Error]
    E --> RE[RuntimeException<br/>unchecked]
    E --> CE[IOException, SQLException,<br/>InterruptedException ...<br/>checked]
    RE --> NPE[NullPointerException,<br/>IllegalArgumentException,<br/>IllegalStateException ...]
    Er --> OOM[OutOfMemoryError,<br/>StackOverflowError ...]
```

| Kind | Compiler forces handling? | Meaning | Examples |
|---|---|---|---|
| Checked (`Exception` but not `RuntimeException`) | Yes: catch or declare | Recoverable conditions the caller should consider | `IOException`, `SQLException`, `InterruptedException`, `TimeoutException` |
| Unchecked (`RuntimeException`) | No | Programming errors or conditions the immediate caller can't do much about | `IllegalArgumentException`, `IllegalStateException`, `NullPointerException`, Spring's `DataAccessException` |
| `Error` | No | Serious JVM or environment problems. Usually should not be caught | `OutOfMemoryError`, `StackOverflowError`, `NoClassDefFoundError` |

### Checked vs unchecked in practice

Modern frameworks lean unchecked: Spring translates `SQLException` into the unchecked `DataAccessException` hierarchy, and lambdas and streams do not work well with checked exceptions. A practical policy for services:

- **Domain/business failures** (`InsufficientFundsException`, `PaymentDeclinedException`) as unchecked exceptions with clear types, or as explicit result types when failure is an expected outcome that callers must handle (a sealed `PaymentResult` with `Approved`/`Declined` variants).
- **Technical failures** wrapped once at the boundary in an unchecked exception that keeps the cause.
- **Map exception types to HTTP responses centrally** in a `@RestControllerAdvice` (see [Exception Handling and Validation](../03-spring-boot/exceptions-validation.md)).

Use exceptions for exceptional paths, not normal control flow. A card decline is a normal business outcome. Many teams model it as a result rather than an exception.

## try, catch, finally semantics

- `finally` runs whether the `try` completes normally, throws, or `return`s. It does not run if the JVM exits (`System.exit`, process kill) or the thread is a daemon at JVM shutdown.
- **A `return` in `finally` overrides** the try's return value and **swallows any exception** thrown in try or catch. Never return from `finally`.
- An exception thrown in `finally` replaces the original exception, which is lost.
- Multi-catch: `catch (IOException | TimeoutException e)`.
- Catch the most specific types first. The compiler rejects unreachable catch clauses.

```java
int risky() {
    try {
        throw new IllegalStateException("boom");
    } finally {
        return 42;     // exception silently discarded, method returns 42
    }
}
```

## try-with-resources and suppressed exceptions

```java
try (Connection c = dataSource.getConnection();
     PreparedStatement ps = c.prepareStatement(SQL)) {
    ps.setString(1, paymentId);
    return ps.executeUpdate();
}   // ps.close() then c.close(), in reverse order, even on exception
```

- Works with any `AutoCloseable`.
- Resources close in **reverse order of declaration**.
- If the body throws and `close()` also throws, the close exception is **added as a suppressed exception** to the primary one (`Throwable.getSuppressed()`) instead of replacing it. With a hand-written `finally`, the close exception would hide the real cause.
- Java 9 allows effectively final variables declared outside: `try (existingResource) { ... }`.

## Exception chaining

Always keep the cause when wrapping:

```java
try {
    pspClient.authorize(req);
} catch (HttpTimeoutException e) {
    throw new PspUnavailableException("PSP timed out for payment " + req.paymentId(), e);  // keep cause
}
```

Losing the cause (`new XException(e.getMessage())`) discards the original stack trace and type, which makes incidents much harder to debug.

## Handling InterruptedException

`InterruptedException` is a cancellation request, not an error to log and ignore. If you cannot propagate it, restore the flag:

```java
catch (InterruptedException e) {
    Thread.currentThread().interrupt();
    throw new IllegalStateException("Interrupted while waiting for permit", e);
}
```

Details are in [Threads, Synchronization, Locks and Atomics](threads-synchronization.md#interruption).

## Cost of exceptions

- Creating an exception captures the stack trace in `fillInStackTrace()`, whose cost grows with stack depth. Deep Spring stacks make this noticeable on hot paths.
- Throwing and catching within a JIT-compiled method can be cheap. Constructing the stack trace is the expensive part.
- For high-frequency, expected failures, avoid exceptions as control flow, or create exceptions without stack traces (the four-argument `Throwable` constructor with `writableStackTrace = false`) when traces have no diagnostic value.
- HotSpot's **`OmitStackTraceInFastThrow`** (on by default) optimises repeatedly thrown implicit exceptions (such as NPE or `ArrayIndexOutOfBoundsException` from the same site) into preallocated instances **with no stack trace**. If logs show `java.lang.NullPointerException` with no stack trace after hours of uptime, this is why. Look earlier in the logs for the first occurrence, or run with `-XX:-OmitStackTraceInFastThrow` while debugging.
- Since Java 14, **helpful NullPointerException messages** (JEP 358, on by default since 15) name the null expression, such as `Cannot invoke "Customer.getId()" because "order.customer" is null`.

## Exceptions and Spring transactions

The most common exception-related interview trap in Spring:

- By default, `@Transactional` **rolls back on unchecked exceptions (`RuntimeException`) and `Error`**, but **commits on checked exceptions**.
- Configure with `rollbackFor`/`noRollbackFor`.
- Catching an exception inside the transactional method and not rethrowing means the transaction commits (unless marked rollback-only).
- A nested `REQUIRED` call that throws marks the shared transaction rollback-only. If the outer method catches the exception and returns normally, commit fails with `UnexpectedRollbackException`.

Full details in [Transaction Management and Propagation](../03-spring-boot/transactions.md).

## Exceptions in async and concurrent code

- `ExecutorService.submit` captures exceptions in the `Future`. They disappear unless someone calls `get()`.
- An exception in a `scheduleAtFixedRate` task cancels future runs.
- `CompletableFuture` wraps failures in `CompletionException`.
- Uncaught exceptions in plain threads go to the `UncaughtExceptionHandler`.

See [Executors and Thread Pools](executors-thread-pools.md) and [CompletableFuture](completable-future.md).

## Logging exceptions well

- Log once, at the boundary where you handle it. Logging and rethrowing at every layer floods logs with duplicate traces.
- Pass the exception as the last argument so the stack trace is printed: `log.error("Capture failed for {}", paymentId, e)`.
- Include identifiers (payment id, order id, trace id) but never secrets, card numbers or tokens (see [OWASP API Top 10](../08-api-security/owasp-api-top10.md)).
- Do not expose stack traces or internal messages to API clients.

## Real-world backend examples

- **Card decline vs processor outage:** a decline is an expected business result (return 402 or 422 with a decline code). A PSP timeout is a technical failure (5xx or retry, with idempotency). Modelling them with different types drives correct retry behaviour.
- **Batch reconciliation:** per-record exceptions are caught, recorded as failures with the record id, and the batch continues. A failure in infrastructure (DB down) aborts the batch.
- **Kafka listeners:** exception types decide retry vs dead-letter. Deserialization errors and validation failures are not retryable. Timeouts are. See [Retries, DLQs and Idempotent Consumers](../06-kafka/retries-dlq-idempotency.md).

## Common mistakes and misconceptions

- `catch (Exception e) {}` or logging and continuing as if nothing happened.
- Catching `Throwable` or `Error` (and continuing after `OutOfMemoryError`, where the JVM state may be compromised).
- `return` inside `finally`.
- Wrapping without the cause.
- Throwing checked exceptions from a `@Transactional` method and expecting rollback.
- Using exceptions for normal flow in tight loops.
- Swallowing `InterruptedException`.
- Logging the same exception at every layer.

## Interview questions

<details>
<summary>1. Checked vs unchecked exceptions: when do you use each?</summary>

Checked exceptions force callers to handle or declare conditions they can reasonably recover from, such as an I/O failure in a library API. Unchecked exceptions signal programming errors or failures the immediate caller usually can't handle. In Spring services I mostly use unchecked exceptions with a clear hierarchy, translate technical exceptions at boundaries while keeping the cause, map them to HTTP responses centrally, and use result types for expected business outcomes.
</details>

<details>
<summary>2. What happens if both the try block and finally throw?</summary>

The exception from `finally` propagates and the original one is lost, unless you use try-with-resources, where exceptions from `close()` are attached as suppressed exceptions to the primary exception. A `return` in `finally` swallows the exception completely.
</details>

<details>
<summary>3. What are suppressed exceptions?</summary>

When a try-with-resources body throws and closing a resource also throws, the closing exception is recorded via `addSuppressed` on the primary exception, available through `getSuppressed()`. This preserves the real failure while still reporting the cleanup failure.
</details>

<details>
<summary>4. Why might a NullPointerException in production logs have no stack trace?</summary>

HotSpot's `OmitStackTraceInFastThrow` optimisation replaces frequently thrown implicit exceptions from the same compiled site with a preallocated exception without a stack trace. The first occurrences have full traces, so search earlier logs, or disable the optimisation while debugging.
</details>

<details>
<summary>5. Does a checked exception roll back a Spring transaction?</summary>

Not by default. Spring rolls back on `RuntimeException` and `Error` and commits on checked exceptions unless `rollbackFor` is specified. Many teams set `rollbackFor = Exception.class` or avoid checked exceptions in transactional code.
</details>

<details>
<summary>6. Are exceptions expensive?</summary>

Constructing them is, mainly because `fillInStackTrace` walks the stack. Throwing and catching inside optimised code is relatively cheap. On hot paths with expected failures, prefer result types or exceptions without writable stack traces.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A refund service sometimes commits partial changes when a downstream ledger call fails with a checked LedgerException.</summary>

The method is `@Transactional` and throws a checked exception, which commits by default. Add `rollbackFor = LedgerException.class` (or make it unchecked), and reconsider calling a remote ledger inside a DB transaction at all: an outbox event or Saga step is usually safer. See [Distributed Transactions](../07-distributed-systems/distributed-transactions.md).
</details>

<details>
<summary>Scenario B: An incident's logs show "Failed to process payment: null" with no stack trace.</summary>

Two problems: the code logged only `e.getMessage()` (null for many exceptions), and maybe the stack trace was also omitted by fast-throw optimisation. Log the exception object as the last argument, include identifiers, and look for earlier occurrences with full traces.
</details>

## What an SDE-2 should know

- The hierarchy and a reasoned policy for checked vs unchecked.
- `finally` edge cases, try-with-resources and suppressed exceptions.
- Exception chaining, logging once with context, not leaking internals.
- Cost of exceptions and `OmitStackTraceInFastThrow`.
- Spring's default rollback rules and async exception behaviour.

## Quick revision summary

- Checked = compiler-enforced, unchecked = `RuntimeException`, `Error` = don't catch.
- Never `return` in `finally`. Use try-with-resources. Close exceptions become suppressed.
- Wrap with the cause. Log once, with ids, with the exception object.
- Stack trace capture is the expensive part. Fast-throw can drop traces.
- `@Transactional` rolls back on unchecked and `Error` only, by default.
- Restore interrupts.

## Sources

- JLS chapter 11, Exceptions: https://docs.oracle.com/javase/specs/jls/se21/html/jls-11.html
- JLS 14.20.3, try-with-resources: https://docs.oracle.com/javase/specs/jls/se21/html/jls-14.html#jls-14.20.3
- `Throwable` API (suppressed exceptions, writable stack trace constructor): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Throwable.html
- JEP 358, Helpful NullPointerExceptions: https://openjdk.org/jeps/358
- Spring Framework reference, rolling back a declarative transaction: https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/rolling-back.html
- Java `java` command reference (`-XX:-OmitStackTraceInFastThrow`): https://docs.oracle.com/en/java/javase/21/docs/specs/man/java.html
