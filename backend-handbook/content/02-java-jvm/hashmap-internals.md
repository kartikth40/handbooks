# HashMap and ConcurrentHashMap Internals

**Priority: Must know.** "How does HashMap work?" is one of the most common Java interview questions, and follow-ups go deep: hash spreading, resize, treeification, why `ConcurrentHashMap` forbids nulls, and how it achieves concurrency without a global lock. Implementation details below refer to OpenJDK 8 and later unless stated.

## HashMap

### What it is and why it exists

A `HashMap<K, V>` maps keys to values with **O(1) average** lookup, insertion and removal, using a hash table. It is not thread-safe, allows one `null` key and `null` values, and does not maintain order.

### Internal structure

```mermaid
flowchart LR
    subgraph table["Node[] table (length n = power of two)"]
      B0["[0]"] 
      B1["[1]"]
      B2["[2]"]
      B3["[3]"]
      B15["[15]"]
    end
    B1 --> N1["Node(hash, key, value, next)"] --> N2["Node"] --> N3["Node"]
    B3 --> T1(("TreeNode<br/>red-black tree"))
```

- `Node<K,V>[] table`: the bucket array, allocated lazily on the first `put`. Its length is always a **power of two** (default 16).
- Each bucket holds `null`, a singly linked list of `Node`s, or a red-black tree of `TreeNode`s.
- `Node` fields: `final int hash`, `final K key`, `V value`, `Node<K,V> next`.
- `size`, `modCount` (for fail-fast iterators), `threshold` (`capacity × loadFactor`), `loadFactor` (default 0.75).

### put: step by step

```java
map.put(key, value);
```

1. **Compute the hash** with spreading:

   ```java
   static final int hash(Object key) {
       int h;
       return (key == null) ? 0 : (h = key.hashCode()) ^ (h >>> 16);
   }
   ```

   XOR-ing the high 16 bits into the low 16 bits matters because the bucket index uses only the low bits. Without spreading, keys whose hash codes differ only in high bits would all collide.

2. **Find the bucket:** `index = (n - 1) & hash`. With `n` a power of two, this equals `hash mod n` but is a cheap bitmask.
3. **Empty bucket:** create a new node there.
4. **Non-empty bucket:** walk it. For each node, check `node.hash == hash && (node.key == key || key.equals(node.key))`. If found, replace the value and return the old one. Comparing the cached `hash` first is cheap and avoids most `equals` calls.
5. **Not found:** append a node at the **tail** of the list (Java 8+). If the list now has at least **8** nodes (`TREEIFY_THRESHOLD`), treeify the bin, but only if the table has at least **64** buckets (`MIN_TREEIFY_CAPACITY`). Otherwise the map resizes instead, since a small table with long chains is better fixed by spreading.
6. Increment `size` and `modCount`. If `size > threshold`, **resize**.

```mermaid
flowchart TD
    A["put(k, v)"] --> B["hash = h ^ (h >>> 16)"]
    B --> C["i = (n - 1) & hash"]
    C --> D{"table[i] empty?"}
    D -- yes --> E[Insert new node]
    D -- no --> F{Key found in bin?}
    F -- yes --> G[Replace value]
    F -- no --> H[Append to list / insert in tree]
    H --> I{"bin size >= 8?"}
    I -- yes --> J{"table length >= 64?"}
    J -- yes --> K[Treeify bin]
    J -- no --> L[Resize table]
    I -- no --> M{"size > threshold?"}
    E --> M
    K --> M
    M -- yes --> L
```

### get

Compute the hash, index the bucket, check the first node (fast path), then walk the list or search the tree. Average O(1). Worst case O(n) for a list bin, O(log n) for a tree bin.

### Resize

When `size` exceeds `threshold` (12 for the default 16 × 0.75), the table **doubles**. Because the size is a power of two, each node in bucket `i` goes to either **`i`** or **`i + oldCap`**, decided by a single bit: `(hash & oldCap) == 0`. Java 8 splits each bin into a "lo" and "hi" list **preserving relative order**, so no rehashing of `hashCode()` is needed.

Resizing is O(n) and allocates a new array. That is why pre-sizing matters for large maps:

```java
// Java 19+: sized for 10_000 mappings without resizing
Map<String, Payment> byId = HashMap.newHashMap(10_000);

// Older equivalent: capacity = expected / loadFactor + 1
Map<String, Payment> byId2 = new HashMap<>((int) (10_000 / 0.75f) + 1);
```

`new HashMap<>(10_000)` sets the capacity, not the number of mappings, so it still resizes once the threshold (capacity × 0.75) is crossed. The constructor also rounds the capacity up to the next power of two.

### Treeification

Since Java 8, a bin with at least 8 entries in a table of at least 64 buckets becomes a red-black tree. If it shrinks to 6 or fewer entries (`UNTREEIFY_THRESHOLD`), for example after removals or a resize split, it converts back to a list. Trees are ordered by hash, then by `compareTo` if keys are `Comparable` and of the same class, then by a tie-breaking identity order.

Why it exists: **hash flooding**. If an attacker can choose keys that collide (for example HTTP parameter names), a list bin degrades every lookup to O(n), letting small requests consume huge CPU. Trees cap it at O(log n). Under a good hash function, bins of 8 are statistically very rare (the source comments cite a Poisson distribution with probability around 0.00000006 for a bin of 8 at the default load factor), so treeification is a defence, not a normal path.

### Load factor

0.75 balances space and time. A higher load factor uses less memory but lengthens chains. A lower one wastes space but reduces collisions. Changing it is rarely worthwhile.

### null keys

The null key hashes to 0 and lives in bucket 0. `get(key)` returning `null` is ambiguous (absent key or null value). Use `containsKey` or `getOrDefault`.

### Java 7 vs Java 8

| Aspect | Java 7 | Java 8+ |
|---|---|---|
| Bin structure | Linked list only | List, treeified when large |
| Insertion | At the **head** of the list | At the **tail** |
| Resize | Rehash each entry, list order reversed | Split into lo/hi lists, order preserved |
| Concurrent misuse | Could create a **cycle** in a bin during concurrent resize, causing `get` to loop forever at 100% CPU | No cycle, but still lost updates and corruption |
| Hash function | Several shifts and XORs | Single `h ^ (h >>> 16)` (trees handle bad cases) |

The Java 7 infinite loop is a famous interview story. The key lesson is that **`HashMap` is never safe for concurrent writes**, in any version.

### Iteration

Iteration order depends on bucket order, which changes after a resize. Iteration costs O(capacity + size), so a huge, mostly empty map iterates slowly. Iterators are fail-fast.

### Key requirements

- Consistent `equals` and `hashCode` (see [Collections Internals](collections-internals.md)).
- **Immutable keys**, or at least never mutate the fields used in `hashCode` while the key is in the map.
- Good hash distribution. `String`, boxed types and records are fine. A custom `hashCode` that returns a constant degrades the map to a single tree or list.

## ConcurrentHashMap

### Why not HashMap or Collections.synchronizedMap?

- `HashMap` corrupts under concurrent writes and has no visibility guarantees.
- `Collections.synchronizedMap` and `Hashtable` use **one lock** for every operation, so all threads serialise, and compound actions still need external locking.
- `ConcurrentHashMap` (CHM) allows **fully concurrent reads** and **highly concurrent writes**, plus **atomic compound operations**.

### Java 7: segments

CHM was divided into **segments** (default 16, from `concurrencyLevel`), each a small hash table guarded by its own `ReentrantLock`. Writes to different segments proceeded in parallel. Concurrency was capped at the segment count.

### Java 8+: per-bin locking and CAS

The segment design was replaced by a single `Node[] table` with much finer-grained coordination:

| Operation | Mechanism |
|---|---|
| Read (`get`) | **No locking.** Table slots are read with volatile semantics (`Unsafe`/`VarHandle` acquire reads), and `Node.val` and `Node.next` are volatile |
| Insert into an **empty** bin | **CAS** the new node into the slot. No lock |
| Insert or update in a **non-empty** bin | `synchronized` on the **first node of that bin** |
| Treeified bin | Locked through a `TreeBin` wrapper, which also uses a read-write style protocol so readers proceed |
| Size counting | `baseCount` plus an array of `CounterCell`s (the `LongAdder` technique): threads CAS different cells under contention |
| Resize | **Cooperative and incremental:** threads that encounter a resize help move bins. Moved bins are marked with a `ForwardingNode` so readers are redirected to the new table |
| Control field | `sizeCtl` (volatile int) encodes initialisation, threshold and resize state |

```mermaid
sequenceDiagram
    participant T1 as Thread 1: put(k1) bin 3
    participant T2 as Thread 2: put(k2) bin 9
    participant T3 as Thread 3: get(k1)
    participant TB as table
    T1->>TB: bin 3 empty, CAS new node (no lock)
    T2->>TB: bin 9 non-empty, synchronized(first node of bin 9)
    T3->>TB: volatile read of bin 3, walk nodes (no lock)
    Note over T1,T3: Different bins never block each other.<br/>Reads never block.
```

Consequences:

- Contention exists only between writers to the **same bin**, so concurrency scales with table size.
- Reads see the effects of the most recently **completed** updates. The map's documented memory consistency effect: a put happens-before a subsequent get that sees the value.

### Why no nulls?

CHM rejects `null` keys and values (NPE). In a concurrent map, `get(k) == null` must unambiguously mean "absent". With `HashMap` you can follow up with `containsKey`, but in a concurrent map another thread may change the state between the two calls, so the answer would be meaningless. Doug Lea, the class's author, gave this rationale on the concurrency-interest mailing list. The original archive link is no longer reliable, so treat the attribution as background.

### Atomic compound operations

```java
ConcurrentHashMap<String, LongAdder> volumeByMerchant = new ConcurrentHashMap<>();

// Wrong: check-then-act race, two threads can both insert
if (!map.containsKey(id)) map.put(id, new LongAdder());

// Right: atomic per key
volumeByMerchant.computeIfAbsent(merchantId, k -> new LongAdder()).add(amountMinor);

// Atomic update of an immutable value
ConcurrentHashMap<String, Integer> attempts = new ConcurrentHashMap<>();
attempts.merge(cardFingerprint, 1, Integer::sum);
```

`compute`, `computeIfAbsent`, `computeIfPresent` and `merge` run the function **atomically per key while holding the bin's lock**. Rules:

- Keep the function **short and side-effect free**. It blocks other writers to the same bin.
- **Never modify the same map from inside the function.** Recursive updates can deadlock or throw `IllegalStateException("Recursive update")` in recent JDKs.
- Never perform I/O (database or HTTP calls) inside `computeIfAbsent` for a cache. Slow loaders block the bin, and a failing loader can throw through every caller. Caffeine solves this properly.

### Size and iteration

- `size()` and `mappingCount()` (returns `long`) sum the counter cells: an **estimate** during concurrent updates, exact in quiescent states.
- Iterators are **weakly consistent**: they never throw `ConcurrentModificationException`, reflect the state at some point at or since creation, and may or may not show concurrent updates.
- Bulk operations (`forEach`, `reduce`, `search` with a parallelism threshold) can run in parallel on the common pool.

### Other details

- `ConcurrentHashMap.newKeySet()` gives a concurrent `Set`.
- The `concurrencyLevel` constructor argument is now only a sizing hint.
- CHM uses the same treeify constants as `HashMap` (8, 6 and 64), but wraps each tree in a `TreeBin` that coordinates readers and writers.

## Comparison

| | `HashMap` | `Hashtable` / `synchronizedMap` | `ConcurrentHashMap` | `ConcurrentSkipListMap` |
|---|---|---|---|---|
| Thread-safe | No | Yes, one lock | Yes, fine-grained | Yes, lock-free |
| Read locking | — | Yes | No | No |
| Nulls | 1 null key, null values | `Hashtable`: none. `synchronizedMap`: as underlying | None | None |
| Iterators | Fail-fast | Fail-fast (must lock manually) | Weakly consistent | Weakly consistent |
| Ordering | None | None | None | Sorted |
| Atomic compound ops | — | Must lock externally | `compute`, `merge`, `putIfAbsent` | Similar |
| Complexity | O(1) avg | O(1) avg | O(1) avg | O(log n) |

## Real-world backend examples

- **Per-merchant counters** for velocity checks inside one instance: `ConcurrentHashMap<String, LongAdder>` with `computeIfAbsent(...).increment()`. (Across instances this must live in Redis. See [Rate Limiting](../01-fundamentals/rate-limiting.md).)
- **In-process idempotency guard for a consumer batch:** `ConcurrentHashMap.newKeySet()`, where `add` returns false for duplicates within the batch.
- **Registry of handlers** keyed by event type, built at startup and then read-only: an immutable `Map.copyOf` is simpler than CHM.
- **Local cache with loader:** use Caffeine, not `computeIfAbsent` with remote calls.

## Failure scenarios and edge cases

| Scenario | Cause | Fix |
|---|---|---|
| 100% CPU, threads stuck in `HashMap.get` (Java 7 era) | Concurrent resize created a cycle | Use CHM. Never share `HashMap` for writes |
| Lost entries or wrong size with shared `HashMap` | Concurrent writes | CHM |
| Lookups fail after key mutation | Mutable key fields in `hashCode` | Immutable keys |
| CPU spike from many requests with crafted parameter names | Hash flooding | Treeification limits damage. Also cap the number of parameters at the server |
| Requests block in `computeIfAbsent` | Slow loader holds bin lock | Load outside, or use Caffeine's async loading |
| `IllegalStateException: Recursive update` | Function modified the same map | Restructure the logic |
| Huge memory for a "small" map | Many boxed keys and values, node overhead (~32+ bytes per entry plus key/value objects) | Primitive maps, or fewer entries |

## Performance considerations

- A good `hashCode` and pre-sizing matter more than anything else.
- `HashMap` iteration is O(capacity). Avoid giant capacities with few elements.
- CHM reads cost almost the same as `HashMap` reads. Writes cost a CAS or an uncontended monitor in the common case.
- Under heavy contention on one key, the bin lock becomes the bottleneck. Shard the value (`LongAdder`) or redesign.

## Common mistakes and misconceptions

- **"HashMap is O(1)."** Average O(1). Worst case O(log n) with treeification (O(n) before Java 8 or in small tables).
- **"ConcurrentHashMap locks the whole map on write."** Only the bin, and empty bins use CAS.
- **"ConcurrentHashMap makes my compound logic thread-safe."** Only if you use its atomic methods. `get` then `put` still races.
- **"`size()` is exact."** It is an estimate under concurrency.
- **"`Collections.synchronizedMap` is equivalent to CHM."** It serialises everything and still requires manual locking for iteration.
- **"Treeification happens at 8 entries."** Only if the table already has at least 64 buckets. Otherwise it resizes.
- **"`new HashMap<>(n)` holds n entries without resizing."** It sets the capacity, so use `HashMap.newHashMap(n)`.

## Interview questions

<details>
<summary>1. Explain how HashMap.put works.</summary>

It computes `hashCode()` and spreads it with `h ^ (h >>> 16)`, finds the bucket with `(n - 1) & hash`, and if the bucket is empty, stores a new node. Otherwise it walks the bin comparing cached hashes and then keys with `==` or `equals`. If found, it replaces the value. Otherwise it appends a node at the tail (or inserts into the tree). If a list bin reaches 8 nodes and the table has at least 64 buckets, the bin is treeified, otherwise the table is resized. Finally, if size exceeds capacity × load factor, the table doubles and each bin is split into two, staying at index `i` or moving to `i + oldCap`.
</details>

<details>
<summary>2. Why is the table size a power of two?</summary>

So the bucket index can be computed as `hash & (n - 1)`, which is much cheaper than a modulo, and so resizing splits each bin deterministically using a single bit (`hash & oldCap`). The downside is that only low bits select the bucket, which is why `HashMap` spreads high bits into low bits.
</details>

<details>
<summary>3. What changed in HashMap in Java 8?</summary>

Bins become red-black trees when they get large (8+ in a table of at least 64), capping worst-case lookups at O(log n) and mitigating hash flooding. New nodes are appended at the tail instead of the head, resize preserves order with the lo/hi split instead of rehashing, and the hash function was simplified.
</details>

<details>
<summary>4. Why is HashMap not thread-safe, and what can go wrong?</summary>

No synchronization, so concurrent writes can lose updates, two threads can both resize and overwrite each other's work, size can be wrong, and readers have no happens-before relationship with writers, so they may see stale or partially constructed state. In Java 7, concurrent resize could create a cycle in a bin, making `get` loop forever.
</details>

<details>
<summary>5. How does ConcurrentHashMap achieve thread safety in Java 8+?</summary>

Reads are lock-free using volatile reads of table slots and node fields. Inserting into an empty bin uses CAS. Updating a non-empty bin synchronizes on the bin's first node, so only writers to the same bin contend. Sizes use striped counters like `LongAdder`. Resizing is cooperative: threads help move bins, and moved bins contain `ForwardingNode`s that redirect readers. Compound operations such as `computeIfAbsent` and `merge` run atomically per key under the bin lock.
</details>

<details>
<summary>6. Why doesn't ConcurrentHashMap allow null keys or values?</summary>

Because a `null` from `get` must mean "not present". In a single-threaded map you could disambiguate with `containsKey`, but in a concurrent map another thread can change the mapping between the two calls, so you cannot tell an absent key from a null value. Disallowing nulls removes the ambiguity.
</details>

<details>
<summary>7. Is ConcurrentHashMap.size() accurate?</summary>

It is exact when there are no concurrent modifications, and an estimate while updates are in flight, because it sums striped counters without stopping writers. Use `mappingCount()` for a `long`. Do not use size for correctness decisions under concurrency.
</details>

<details>
<summary>8. What are the dangers of computeIfAbsent?</summary>

The mapping function runs while holding the bin lock. A slow function (I/O) blocks other writers to that bin, an exception propagates to the caller and no mapping is stored, and modifying the same map from inside it can deadlock or throw `IllegalStateException`. Keep functions small and pure. For caches with expensive loads, use Caffeine.
</details>

<details>
<summary>9. How would you design a good key class?</summary>

Make it immutable (a `record` is ideal), implement `equals` and `hashCode` over the same fields, make `hashCode` well distributed (`Objects.hash` or the record's generated method), and optionally implement `Comparable` consistent with `equals`, which also helps when bins treeify.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A production thread dump shows dozens of threads RUNNABLE inside HashMap.getNode and CPU at 100% on a legacy Java 7 service.</summary>

Classic infinite loop from a `HashMap` shared and resized concurrently, creating a cyclic bin. Restart for mitigation, then replace it with `ConcurrentHashMap` (or confine the map to one thread, or publish an immutable map). Review other shared mutable maps in singletons.
</details>

<details>
<summary>Scenario B: You need per-card attempt counts in a single fraud-check instance with thousands of requests per second.</summary>

Use `ConcurrentHashMap<String, LongAdder>` and `computeIfAbsent(card, k -> new LongAdder()).increment()`. Writes to different cards proceed in parallel, and contention on a hot card is spread by `LongAdder` cells. Add eviction to prevent unbounded growth (Caffeine with `expireAfterWrite`). For a multi-instance deployment, keep the authoritative counter in Redis instead.
</details>

<details>
<summary>Scenario C: An in-memory cache uses ConcurrentHashMap.computeIfAbsent with a database call and latency spikes appear under load.</summary>

The loader runs under the bin lock. Concurrent requests for keys that hash to the same bin wait for the slow DB call, and failures propagate to all waiters. Move to Caffeine (`LoadingCache` or `AsyncLoadingCache`), which coalesces loads per key without blocking unrelated keys, and adds size and time bounds. Alternatively cache `CompletableFuture` values so the lock is held only to install the future.
</details>

## What an SDE-2 should know

- The full `put`/`get` path, hash spreading, power-of-two indexing and resize splitting.
- Treeification thresholds (8, 6, 64) and why trees exist.
- Java 7 vs 8 differences and the concurrent resize loop story.
- CHM's CAS + per-bin `synchronized` design, lock-free reads, cooperative resize, striped counting.
- Why CHM forbids nulls, and the correct use of its atomic methods.

## Quick revision summary

- `hash = h ^ (h >>> 16)`, `index = (n - 1) & hash`, n is a power of two, default 16, load factor 0.75.
- Tail insertion. Treeify at 8 if table ≥ 64, untreeify at 6. Resize doubles and splits lo/hi.
- `HashMap`: not thread-safe in any version. Java 7 concurrent resize could loop forever.
- CHM: lock-free reads, CAS empty bins, `synchronized` on first node, `ForwardingNode` resize, `CounterCell` size.
- CHM: no nulls, weakly consistent iterators, atomic `compute`/`merge`. Keep functions short and pure.

## Sources

- `HashMap` API (JDK 21): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/HashMap.html
- OpenJDK source, `HashMap.java` (implementation notes, thresholds, Poisson comment): https://github.com/openjdk/jdk/blob/master/src/java.base/share/classes/java/util/HashMap.java
- `ConcurrentHashMap` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ConcurrentHashMap.html
- OpenJDK source, `ConcurrentHashMap.java` (overview comment on design): https://github.com/openjdk/jdk/blob/master/src/java.base/share/classes/java/util/concurrent/ConcurrentHashMap.java
- JEP 180, Handle Frequent HashMap Collisions with Balanced Trees: https://openjdk.org/jeps/180
- `HashMap.newHashMap` (JDK 19+): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/HashMap.html#newHashMap(int)
- Caffeine wiki, population and compute: https://github.com/ben-manes/caffeine/wiki/Population
