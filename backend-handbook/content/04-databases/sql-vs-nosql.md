# SQL vs NoSQL

**Priority: Must know.** "Why MongoDB and not PostgreSQL?" will come up because MongoDB is on your CV. Answer with access patterns, consistency needs and operational trade-offs, not slogans like "NoSQL scales" or "SQL is for structured data". MongoDB itself is covered in depth in [MongoDB Fundamentals and Internals](mongodb.md).

## What the terms mean

**SQL / relational databases** (PostgreSQL, MySQL, Oracle, SQL Server) store data in tables with a declared schema, relationships expressed through keys and joins, a declarative query language, and strong ACID transactions.

**NoSQL** is an umbrella for non-relational models that emerged to address specific needs: flexible schemas, horizontal scale-out, specific access patterns, or high availability across regions. "NoSQL" now often means "not only SQL". Several of these systems have added SQL-like query languages and transactions.

## The main NoSQL families

| Family | Data model | Examples | Strengths | Typical use |
|---|---|---|---|---|
| Document | JSON-like documents grouped in collections | MongoDB, Couchbase, Firestore | Flexible schema, aggregate-oriented storage, rich queries and secondary indexes | Product catalogues, user profiles, content, event payloads |
| Key-value | Opaque values by key | Redis, DynamoDB (also document-ish), Riak | Very fast lookups, simple scaling | Caches, sessions, rate limits, feature flags |
| Wide-column | Rows with dynamic columns grouped by partition key, sorted clustering keys | Cassandra, ScyllaDB, HBase, Bigtable | Massive write throughput, multi-datacenter, time-series | IoT, messaging histories, activity feeds |
| Graph | Nodes and edges with properties | Neo4j, Amazon Neptune | Traversals over relationships | Fraud rings, recommendations, network analysis |
| Search engines | Inverted indexes | Elasticsearch, OpenSearch | Full-text and faceted search, aggregations | Search, log analytics |
| Time-series | Time-ordered measurements | TimescaleDB (PostgreSQL extension), InfluxDB | Compression, downsampling, retention | Metrics, monitoring |

## Comparison on the dimensions that matter

| Dimension | Relational | Document (MongoDB) | Wide-column (Cassandra) |
|---|---|---|---|
| Schema | Declared, enforced. Migrations required | Flexible per document. Optional JSON Schema validation | Table schema declared, but query-driven modelling |
| Relationships | Joins, foreign keys | Embedding preferred, `$lookup` for joins (limited, especially sharded) | No joins. Denormalise per query |
| Query flexibility | Very high (ad-hoc SQL) | High within a collection, aggregation pipeline | Low: queries must follow the partition key and clustering order |
| Transactions | Multi-row, multi-table ACID | Single-document atomic. Multi-document transactions since 4.0 (replica sets) and 4.2 (sharded), with overhead | Lightweight transactions (Paxos) per partition only |
| Consistency | Strong on the primary | Tunable via read and write concern. Strong on the primary with majority settings | Tunable per query (`ONE`, `QUORUM`, `ALL`). Eventual by default |
| Horizontal write scaling | Hard (sharding middleware, distributed SQL) | Native sharding | Native, linear, multi-datacenter |
| Operational maturity | Decades. Huge ecosystem | Mature | Mature but demanding (repairs, compaction, tombstones) |

## Why "it scales" is a weak argument

- Relational databases scale **reads** easily with replicas, and a single well-tuned primary on modern hardware handles tens of thousands of transactions per second. Most companies never outgrow it.
- NoSQL systems scale **writes** horizontally by restricting what you can do: no cross-partition joins, limited cross-partition transactions, queries must follow the partition key. You get scale by **designing for your access patterns up front**.
- Distributed SQL (Spanner, CockroachDB, YugabyteDB) now offers horizontal scaling with SQL and transactions, at a per-write latency cost.

The real question is: **what are your access patterns, consistency requirements and growth expectations, and which trade-offs can your team operate?**

## Data modelling philosophy

### Relational: normalise, then query any way

Model entities and relationships independently of how they're queried. Normalisation (3NF) avoids duplication and update anomalies. The optimizer figures out how to answer new questions. New queries rarely require schema changes.

### Document: model for the aggregate

Store together what is read together: an order with its line items and shipping address as one document. One read fetches the whole aggregate, and updates to it are atomic. The cost is duplication (customer name copied into orders) and awkwardness for queries that cut across aggregates.

### Wide-column: model for each query

Design one table per query pattern, with the partition key chosen so each query reads one partition. Writes go to several tables (denormalisation is the norm). Ad-hoc queries are not supported.

## Decision guide

| Requirement | Leans toward |
|---|---|
| Multi-entity invariants (money movement, double-entry ledger, inventory with constraints) | **Relational** |
| Complex, evolving ad-hoc queries and reporting | Relational (or an analytics store fed by CDC) |
| Strong consistency and transactions across many entities | Relational, or distributed SQL at scale |
| Aggregates read and written as a whole, varied shape per record | Document |
| Rapidly evolving schema with optional attributes (catalogues, configs) | Document (or PostgreSQL JSONB) |
| Extreme write throughput, time-series, multi-region active-active with tolerance for eventual consistency | Wide-column |
| Sub-millisecond lookups of ephemeral data | Key-value (Redis) |
| Relationship traversals of arbitrary depth | Graph |
| Full-text search, relevance ranking | Search engine (as a secondary store) |

**PostgreSQL JSONB** deserves a mention: a relational database with indexed JSON columns (GIN indexes) gives document flexibility for parts of the data while keeping transactions and joins for the rest. For many teams it removes the need for a separate document database.

## Polyglot persistence

Real systems usually combine stores, each the source of truth for part of the data or a derived view:

```mermaid
flowchart LR
    API[Payment service] --> PG[(PostgreSQL<br/>payments, ledger:<br/>source of truth)]
    PG -- CDC / outbox --> K[Kafka]
    K --> ES[(OpenSearch<br/>transaction search)]
    K --> M[(MongoDB<br/>merchant-facing activity feed)]
    API --> R[(Redis<br/>idempotency cache,<br/>rate limits)]
```

Rules for polyglot systems:

- Each piece of data has **one source of truth**. Other stores are derived views and must be rebuildable.
- Propagate changes through the outbox or CDC, not dual writes (see [Outbox, Inbox and CDC](../07-distributed-systems/outbox-cdc.md)).
- Every additional store adds operational cost: backups, monitoring, upgrades, security, expertise.

## Fintech perspective

- **Ledgers and balances belong in a relational (or strongly consistent distributed SQL) database**: double-entry invariants span rows, need multi-row atomic transactions, constraints and auditing.
- **MongoDB fits well** for merchant profiles, onboarding (KYC) documents with varied shapes, product configuration, notification history, and event-sourced read models. It can also hold payments data if the model is designed around single-document atomicity with majority write concern, but cross-document invariants must then be designed carefully.
- **Cassandra-style stores** fit high-volume transaction history views or device telemetry, not balance computation.

## Common mistakes and misconceptions

- **"NoSQL means no schema."** The schema moves into the application. Without discipline, documents drift into many shapes.
- **"NoSQL has no transactions."** MongoDB has single-document atomicity and multi-document transactions. Cassandra has per-partition lightweight transactions.
- **"SQL databases don't scale."** They scale further than most applications need, and distributed SQL exists.
- **"MongoDB is eventually consistent."** Reads from the primary with majority write concern are strongly consistent. Consistency depends on read and write concerns and read preference.
- **Choosing NoSQL to avoid schema migrations.** Data still needs migrating when its shape changes, just in code instead of DDL.
- **Choosing a store per hype rather than per access pattern.**

## Interview questions

<details>
<summary>1. When would you choose MongoDB over PostgreSQL?</summary>

When the data is naturally aggregate-shaped and read and written as a unit, the structure varies across records or evolves frequently, most queries are by the aggregate's key or a few indexed fields, and horizontal scaling through native sharding may be needed. I'd still choose PostgreSQL for data with cross-entity invariants, heavy ad-hoc querying or reporting, or complex multi-row transactions such as ledgers. PostgreSQL's JSONB often covers the flexible-schema need too.
</details>

<details>
<summary>2. What do you give up with a document database?</summary>

Joins (`$lookup` exists but is limited and costly, especially across shards), easy cross-document consistency (multi-document transactions exist but cost performance and have limits), normalisation (duplicated data must be kept in sync), and some ad-hoc query flexibility. You gain fast aggregate reads, schema flexibility and built-in sharding.
</details>

<details>
<summary>3. Why do NoSQL databases scale writes more easily?</summary>

They partition data by a key and restrict operations to a single partition wherever possible: no cross-partition joins, limited cross-partition transactions, queries routed by partition key. Each partition can then live on a different node and be replicated independently, so adding nodes adds write capacity. The limitation on cross-partition work is the price.
</details>

<details>
<summary>4. Why should a payment ledger usually be relational?</summary>

Double-entry bookkeeping requires that the debit and credit entries, and any balance update, commit atomically together, that constraints prevent invalid states, and that the data supports auditing and flexible reconciliation queries. Relational databases provide multi-row ACID transactions, constraints, strong consistency and mature tooling for exactly this.
</details>

<details>
<summary>5. What is polyglot persistence and what are its risks?</summary>

Using different storage technologies for different needs: relational for transactions, a search engine for search, Redis for caching, and so on. Risks: data consistency between stores (use one source of truth and propagate via outbox or CDC), operational overhead of running multiple systems, and the skill spread required.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A team proposes moving the payments ledger from PostgreSQL to MongoDB "for scale". How do you respond?</summary>

Ask what the actual bottleneck is, with metrics. Ledgers depend on multi-row atomicity and invariants that are natural in SQL and costly in MongoDB (multi-document transactions, which are slower, especially on sharded clusters). Explore PostgreSQL-side fixes first: indexing, partitioning, read replicas, archiving, a bigger instance, then Citus or a distributed SQL database if truly needed. If a document model is wanted for read-heavy views, build them as derived read models fed by CDC rather than moving the source of truth.
</details>

<details>
<summary>Scenario B: Merchant onboarding collects KYC data that varies by country and changes every quarter.</summary>

A document model fits: each onboarding application is one document with country-specific sections, validated by versioned JSON schemas, with indexes on the queried fields (status, country, created date). PostgreSQL with a JSONB column for the variable part and relational columns for common fields is an equally valid choice if the rest of the system is relational, and it keeps transactions with related tables.
</details>

## What an SDE-2 should know

- The NoSQL families and their typical use cases.
- Trade-offs on schema, joins, transactions, consistency and scaling.
- Modelling philosophy: normalise (relational), aggregate (document), per query (wide-column).
- Why ledgers are relational, where MongoDB fits in a fintech system, and PostgreSQL JSONB as a middle ground.
- Polyglot persistence with a single source of truth.

## Quick revision summary

- Relational: schema, joins, multi-row ACID, flexible queries. Scales reads easily, writes with effort.
- Document: aggregates, flexible schema, native sharding, single-document atomicity (+ multi-doc transactions with cost).
- Wide-column: query-driven tables, massive writes, tunable consistency.
- Key-value: fast ephemeral lookups. Graph: traversals. Search: full text.
- Choose by access patterns, invariants and team capability, not hype.
- One source of truth. Derived stores via outbox or CDC.

## Sources

- MongoDB documentation, Data modelling introduction: https://www.mongodb.com/docs/manual/data-modeling/
- MongoDB documentation, Transactions: https://www.mongodb.com/docs/manual/core/transactions/
- PostgreSQL documentation, JSON types (JSONB, GIN indexing): https://www.postgresql.org/docs/current/datatype-json.html
- Apache Cassandra documentation, Data modelling: https://cassandra.apache.org/doc/latest/cassandra/developing/data-modeling/index.html
- Apache Cassandra documentation, Consistency levels: https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html#tunable-consistency
- Martin Fowler, Polyglot Persistence: https://martinfowler.com/bliki/PolyglotPersistence.html
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 2 "Data Models and Query Languages" (book).
