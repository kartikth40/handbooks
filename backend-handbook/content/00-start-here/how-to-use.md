# How to Use This Handbook

This handbook prepares you for SDE-2 backend interviews. It assumes you already write Java and Spring Boot services in production. It spends its pages on internals, trade-offs and failure behaviour, because those are what separate an SDE-2 answer from an SDE-1 answer.

## What an SDE-2 interview tests

Interviewers at product companies usually probe four things, in roughly this order:

| Signal | What it looks like in an interview | Where this handbook helps |
|---|---|---|
| Fundamentals | Can you explain what happens inside a `HashMap`, a B+tree index, or a Kafka rebalance? | Modules 01 to 06 |
| Judgement | Can you choose between two valid designs and defend the cost? | Trade-off sections, module 12 |
| Failure thinking | What breaks when a consumer dies mid-batch, or a DB failover happens during a payment? | Failure sections, module 07, incident drills |
| Ownership | Have you debugged, measured and operated what you built? | Modules 09 to 11, incident drills |

> [!INTERVIEW]
> A strong answer states the mechanism, the guarantee, the failure mode and the trade-off. "Kafka is durable" is weak. "Kafka is durable once a write is replicated to all in-sync replicas and the producer used `acks=all`, and it can still lose acknowledged data if `min.insync.replicas` is 1 and the leader fails" is strong.

## Priority labels

Every chapter carries one label. Spend your time in this order.

| Label | Meaning | Expectation |
|---|---|---|
| **M** Must know | Asked in almost every SDE-2 loop | You can explain internals and failure modes without notes |
| **S** Should know | Frequently asked, or separates strong from average | You can explain the mechanism and the main trade-offs |
| **A** Advanced | Differentiator for senior-leaning candidates | Know the idea and one concrete example |
| **W** Awareness | Rarely a deep question | Know what it is and when it applies |

## Chapter structure

Foundational chapters follow this skeleton. Lighter chapters drop sections that do not apply.

1. What it is and why it exists
2. How it works internally
3. Architecture and flow of execution (usually a diagram)
4. Real-world examples and code
5. Failure scenarios and edge cases
6. Performance and scalability
7. Trade-offs and alternatives
8. Common mistakes and misconceptions
9. Interview questions with detailed answers
10. Scenario-based questions
11. What an SDE-2 should know
12. Quick revision summary

```mermaid
flowchart LR
    A[Why does it exist?] --> B[How does it work internally?]
    B --> C[How does it fail?]
    C --> D[What are the trade-offs?]
    D --> E[Explain it aloud]
```

## Callouts used in chapters

> [!NOTE]
> Background information that is useful but not essential.

> [!INTERVIEW]
> How an interviewer is likely to probe this point, and how to answer.

> [!WARNING]
> A common pitfall or a behaviour that surprises people in production.

> [!VERIFY]
> A claim that depends on a version or configuration. Check the linked source before you rely on it in an interview.

## Sources and versions

Unless a chapter says otherwise, the handbook assumes:

| Technology | Assumed version |
|---|---|
| Java | 21 LTS (differences from 8 and 17 flagged) |
| Spring Boot | 3.x (Spring Framework 6.x) |
| Apache Kafka | 3.x and 4.x, KRaft mode |
| MongoDB | 7 and 8 |
| Redis | 7 and 8 |
| PostgreSQL / MySQL | PostgreSQL as the reference engine, MySQL (InnoDB) differences noted |

Each chapter ends with source links to official documentation or primary references. When a behaviour is an implementation detail and not a guarantee, the chapter says so. When I could not confirm a detail against a primary source, it is tagged **Verify**.

## Recommended study sequence

```mermaid
flowchart TD
    M01[01 Fundamentals] --> M02[02 Java and JVM]
    M02 --> M04[04 Databases]
    M04 --> M03[03 Spring Boot]
    M03 --> M05[05 Redis and Caching]
    M05 --> M06[06 Kafka]
    M06 --> M07[07 Distributed Systems]
    M07 --> M08[08 API Security]
    M08 --> M09[09 Testing and Performance]
    M09 --> M10[10 Docker and Kubernetes]
    M10 --> M11[11 Observability and CI/CD]
    M11 --> M12[12 Interview Prep]
```

Databases come before Spring because the transaction and JPA chapters rely on isolation levels, locking and MVCC. Distributed Systems comes after Kafka because the outbox, Saga and idempotency chapters use Kafka as their running example.

### Suggested pacing

| Weeks | Focus | Modules |
|---|---|---|
| 1-2 | Foundations | 01, 02 (memory model, collections, concurrency), 04 (indexes, transactions) |
| 3 | Framework | 03 |
| 4-5 | Data and messaging | 05, 06 |
| 6-7 | Distributed systems and security | 07, 08 |
| 8 | Engineering practice | 09, 10, 11 |
| 9-10 | Integration | 12: question bank, incident drills, system design, mock explanations |

If you have less time, read only chapters labelled **M** first, then return for **S**. Skip **A** and **W** until the end.

Useful entry points: the [Glossary](glossary.md) for unfamiliar terms, the [Master Question Bank](../12-interview-prep/master-question-bank.md) to find weak areas quickly, and the [Final SDE-2 Readiness Checklist](../12-interview-prep/readiness-checklist.md) to decide when you're ready.

## How to study each chapter

1. Read the "what and why" section, then close the page and explain the mechanism aloud in two minutes.
2. Read the internals and failure sections. Redraw the main diagram from memory.
3. Answer the interview questions aloud before opening the answers.
4. Set the chapter status. Use **Needs revision** liberally. It feeds the dashboard so you can see weak areas.
5. Return to the revision summary a day later, a week later, and the day before an interview.

> [!TIP]
> Tie each concept to a system you have worked on. "In our payment service the consumer committed offsets after processing, so a crash caused redelivery, which is why the debit handler was idempotent" is a better answer than the textbook definition.

## Code example style

Code is kept short and focused on the behaviour being explained.

```java
@Service
public class PaymentService {

    private final PaymentRepository repository;

    public PaymentService(PaymentRepository repository) {
        this.repository = repository;
    }

    // The unique constraint on idempotencyKey makes retries safe.
    @Transactional
    public Payment charge(String idempotencyKey, long amountMinor) {
        return repository.findByIdempotencyKey(idempotencyKey)
                .orElseGet(() -> repository.save(new Payment(idempotencyKey, amountMinor)));
    }
}
```

## Using the website

| Feature | How |
|---|---|
| Search | Press `/` and type. Results cover chapter titles, headings and body text. |
| Progress | Set a status on each chapter. The dashboard shows overall and per-module progress. |
| Bookmarks | Use the Bookmark button. Bookmarks are listed on their own page. |
| Backup | Progress is stored in your browser's `localStorage`. Export it from the dashboard before clearing browser data. |
| Theme | The moon icon toggles light and dark. |

## Quick revision summary

- Learn mechanisms, not slogans. Always be ready to say what happens on failure.
- Study in priority order: **M**, then **S**, then **A** and **W**.
- Practise explaining aloud. Reading alone does not build interview fluency.
- Trust a claim only as far as its source. Anything tagged **Verify** needs a check.
