# Collections Internals

**Priority: Must know.** Interviewers want to know *why* you pick a collection: its data structure, complexity, memory overhead, iteration behaviour and thread-safety. `HashMap` and `ConcurrentHashMap` have their own chapter: [HashMap and ConcurrentHashMap Internals](hashmap-internals.md).

## The framework at a glance

```mermaid
flowchart TB
    Iterable --> Collection
    Collection --> SequencedCollection["SequencedCollection (Java 21)"]
    Collection --> Set
    Collection --> Queue
    SequencedCollection --> List
    SequencedCollection --> Deque
    Queue --> Deque
    Set --> SortedSet --> NavigableSet
    Map --> SortedMap --> NavigableMap
    Map --> SequencedMap["SequencedMap (Java 21)"]
    List -.-> ArrayList & LinkedList & CopyOnWriteArrayList
    Deque -.-> ArrayDeque & LinkedList
    Queue -.-> PriorityQueue & BlockingQueue
    NavigableSet -.-> TreeSet
    Set -.-> HashSet & LinkedHashSet
    NavigableMap -.-> TreeMap & ConcurrentSkipListMap
    Map -.-> HashMap & LinkedHashMap & ConcurrentHashMap
```

Java 21 added **sequenced collections** (JEP 431): `SequencedCollection`, `SequencedSet` and `SequencedMap` with uniform `getFirst()`, `getLast()`, `addFirst()`, `reversed()` and similar methods on lists, deques, `LinkedHashSet`, `LinkedHashMap`, `TreeMap` and others.

## Complexity cheat sheet

| Collection | Structure | get / contains | add | remove | Ordered? | Nulls |
|---|---|---|---|---|---|---|
| `ArrayList` | Resizable array | `get(i)` O(1), `contains` O(n) | Amortised O(1) at end, O(n) in middle | O(n) | Insertion | Yes |
| `LinkedList` | Doubly linked list | O(n) by index | O(1) at ends | O(1) at known node, O(n) to find | Insertion | Yes |
| `ArrayDeque` | Circular array | — | Amortised O(1) at both ends | O(1) at ends | Insertion | **No** |
| `HashMap` / `HashSet` | Hash table with buckets (lists or trees) | O(1) average, O(log n) worst with treeified bins | O(1) average | O(1) average | No | One null key, null values |
| `LinkedHashMap` | Hash table + doubly linked list | O(1) | O(1) | O(1) | Insertion or access order | Yes |
| `TreeMap` / `TreeSet` | Red-black tree | O(log n) | O(log n) | O(log n) | Sorted | No null keys with natural ordering |
| `PriorityQueue` | Binary heap in an array | `peek` O(1), `contains` O(n) | O(log n) | `poll` O(log n), `remove(o)` O(n) | Heap order only | No |
| `EnumMap` / `EnumSet` | Array / bit vector | O(1) | O(1) | O(1) | Enum declaration order | No null keys |
| `ConcurrentSkipListMap` | Skip list | O(log n) | O(log n) | O(log n) | Sorted | No |
| `CopyOnWriteArrayList` | Array copied on write | O(1) get | O(n) | O(n) | Insertion | Yes |

## ArrayList

**Structure:** a backing `Object[] elementData` and a `size`.

- **Lazy default capacity:** `new ArrayList<>()` starts with a shared empty array, and the first `add` allocates capacity 10.
- **Growth:** when full, the new capacity is about **1.5x** the old (`old + (old >> 1)`), and elements are copied with `Arrays.copyOf` (a native `System.arraycopy`). Amortised over many adds, appending is O(1).
- **Insert or remove in the middle** shifts all following elements: O(n), but `arraycopy` is very fast for moderate sizes.
- **Memory:** compact. References are contiguous. Iteration is cache-friendly. The elements themselves are separate objects (boxed for primitives).
- **Pre-size** with `new ArrayList<>(expected)` or `ensureCapacity` when you know the size to avoid repeated copying.
- `trimToSize()` releases excess capacity.

### Fail-fast iterators

Most non-concurrent collections keep a `modCount` that increments on structural modification. Iterators remember the expected count and throw `ConcurrentModificationException` if it changes outside the iterator. This is **best effort**, not a guarantee, and it is a bug detector, not a concurrency control.

```java
// Throws ConcurrentModificationException
for (Payment p : payments) {
    if (p.isFailed()) payments.remove(p);
}

// Correct options
payments.removeIf(Payment::isFailed);                 // single pass, O(n)
Iterator<Payment> it = payments.iterator();
while (it.hasNext()) if (it.next().isFailed()) it.remove();
```

Note that `removeIf` on an `ArrayList` is O(n). Calling `remove(index)` in a loop is O(n²).

## LinkedList

**Structure:** doubly linked `Node` objects with `item`, `next`, `prev`.

- O(1) insertion and removal **only when you already hold the position** (via an iterator) or at the ends.
- `get(i)` walks from the nearer end: O(n).
- **Memory:** each element costs a node object (header + three references, about 24 bytes with compressed oops) plus the element. Nodes are scattered in memory, so iteration has poor cache locality.

In practice `ArrayList` beats `LinkedList` for almost all list workloads, and `ArrayDeque` beats it for queues and stacks. Saying this, with the reason (locality and allocation), is a good interview signal.

## ArrayDeque

A circular buffer with `head` and `tail` indexes. Capacity grows when full. Provides O(1) amortised operations at both ends without node allocation. **It is the recommended stack and queue implementation** (the `Stack` class is a legacy synchronized `Vector` subclass). It does not allow nulls, because `null` signals "empty" from `poll()`.

## HashSet, LinkedHashSet, LinkedHashMap

- **`HashSet`** is a `HashMap` with the elements as keys and a dummy value. All `HashMap` behaviour applies.
- **`LinkedHashMap`** adds a doubly linked list through the entries, giving predictable iteration order: **insertion order** by default, or **access order** if constructed with `accessOrder = true`.
- With access order and an override of `removeEldestEntry`, it becomes a simple **LRU cache**:

```java
class LruCache<K, V> extends LinkedHashMap<K, V> {
    private final int maxEntries;
    LruCache(int maxEntries) {
        super(16, 0.75f, true);              // accessOrder = true
        this.maxEntries = maxEntries;
    }
    @Override
    protected boolean removeEldestEntry(Map.Entry<K, V> eldest) {
        return size() > maxEntries;
    }
}
```

This is not thread-safe, and even `get` mutates the structure in access-order mode. For production caches use Caffeine (see [Caching Strategies](../05-redis-caching/caching-strategies.md)).

## TreeMap and TreeSet

**Structure:** a **red-black tree**, a self-balancing binary search tree. Properties guarantee the height stays O(log n): every node is red or black, the root is black, red nodes have black children, and every root-to-leaf path has the same number of black nodes. Insertions and deletions rebalance with rotations and recolouring.

- Keys are ordered by `Comparable` or a supplied `Comparator`. **The comparator, not `equals`, defines key identity**, so a comparator inconsistent with `equals` gives surprising results (two "different" objects treated as the same key).
- `NavigableMap` operations are the reason to choose it: `floorKey`, `ceilingKey`, `headMap`, `tailMap`, `subMap`, `firstEntry`, `pollFirstEntry`.
- Use cases: time-based lookups ("the fee schedule effective at time t" with `floorEntry(t)`), range queries, leaderboards, ordered iteration.

## PriorityQueue

**Structure:** a binary min-heap stored in an array (children of index `i` are at `2i+1` and `2i+2`).

- `offer` appends and sifts up: O(log n). `poll` moves the last element to the root and sifts down: O(log n). `peek` is O(1).
- **Iteration order is not sorted.** Only repeated `poll` yields sorted order.
- `remove(Object)` and `contains` are O(n).
- Not thread-safe. Use `PriorityBlockingQueue` for concurrent use.
- Use cases: scheduling by deadline, top-K problems (keep a heap of size K), merging sorted streams, Dijkstra.

## Immutable and unmodifiable collections

| Factory | Mutability | Nulls | Notes |
|---|---|---|---|
| `List.of`, `Set.of`, `Map.of` (Java 9+) | Immutable | **Throw NPE** | `Set.of`/`Map.of` throw on duplicate elements/keys. Iteration order of `Set.of`/`Map.of` is unspecified and randomized between runs |
| `List.copyOf` etc. (Java 10+) | Immutable copy | Throw NPE | Returns the same instance if already immutable |
| `Collections.unmodifiableList(list)` | Read-only **view** | Allowed | Changes to the underlying list are visible through it |
| `Arrays.asList(array)` | Fixed-size, writable via `set` | Allowed | Backed by the array. `add`/`remove` throw `UnsupportedOperationException` |
| `Stream.toList()` (Java 16+) | Unmodifiable | Allowed | `Collectors.toList()` makes no guarantee about mutability |

Prefer immutable collections for DTOs, configuration and anything shared across threads.

## Concurrent collections

| Class | Mechanism | Use when |
|---|---|---|
| `ConcurrentHashMap` | Per-bin locking + CAS | General concurrent map. See [HashMap internals](hashmap-internals.md) |
| `ConcurrentSkipListMap` / `Set` | Lock-free skip list | Concurrent **sorted** map, range queries |
| `CopyOnWriteArrayList` / `Set` | Copies the whole array on every write. Iterators work on a snapshot | Read-heavy, rarely modified lists: listeners, configuration |
| `ConcurrentLinkedQueue` / `Deque` | Lock-free linked nodes (Michael-Scott queue) | Non-blocking unbounded queue |
| `Collections.synchronizedList` etc. | Single lock around every method | Legacy. **Iteration still requires manual locking** |
| `Vector`, `Hashtable` | Synchronized methods | Legacy, avoid |

### Blocking queues

Blocking queues are the backbone of producer-consumer designs and thread pools (see [Executors and Thread Pools](executors-thread-pools.md)).

| Queue | Bounded? | Internals | Notes |
|---|---|---|---|
| `ArrayBlockingQueue` | Yes, fixed | Array, **one lock** with two conditions | Predictable memory, optional fairness |
| `LinkedBlockingQueue` | Optional (default `Integer.MAX_VALUE`) | Linked nodes, **separate put and take locks** | Higher throughput under contention. Unbounded by default, which is dangerous |
| `SynchronousQueue` | Zero capacity | Direct hand-off | Each `put` waits for a `take`. Used by cached thread pools |
| `PriorityBlockingQueue` | Unbounded | Heap + lock | Priority scheduling |
| `DelayQueue` | Unbounded | Priority queue of `Delayed` | Elements available after their delay: retry scheduling, timeouts |
| `LinkedTransferQueue` | Unbounded | Lock-free | `transfer` waits for a consumer |

API families: `add`/`remove` throw exceptions, `offer`/`poll` return special values, `put`/`take` block, and `offer(e, timeout)`/`poll(timeout)` block with a time limit. In services, always prefer bounded queues and timed operations so overload produces backpressure instead of unbounded memory growth.

## equals, hashCode and compareTo contracts

Hash-based collections depend on:

1. If `a.equals(b)`, then `a.hashCode() == b.hashCode()`.
2. `hashCode` must be stable while the object is in a hash collection. **Mutating a field used in `hashCode` after insertion makes the entry unreachable** (it sits in the bucket for the old hash).
3. `equals` must be reflexive, symmetric, transitive and consistent.

Sorted collections depend on `compareTo`/`Comparator` being consistent and preferably consistent with `equals`. `BigDecimal` is the classic trap: `new BigDecimal("1.0").equals(new BigDecimal("1.00"))` is **false** (scale differs) but `compareTo` returns 0. A `HashSet<BigDecimal>` keeps both. A `TreeSet<BigDecimal>` keeps one. For money keys, normalise scale (`stripTrailingZeros`, or fixed scale) or use minor units as `long`.

Records generate `equals`/`hashCode` from all components, which is convenient for value types, but beware of JPA entities (identity should not be based on mutable fields or generated ids that change on persist). This is covered in [JPA and Hibernate](../03-spring-boot/jpa-hibernate.md).

## Choosing a collection

| Need | Choose |
|---|---|
| Indexed list, mostly appends and reads | `ArrayList` |
| Queue or stack | `ArrayDeque` |
| Fast lookup by key | `HashMap` |
| Lookup plus insertion order, or LRU | `LinkedHashMap` |
| Sorted keys, range or floor/ceiling queries | `TreeMap` |
| Always need the min/max next | `PriorityQueue` |
| Enum keys | `EnumMap` / `EnumSet` |
| Concurrent map | `ConcurrentHashMap` |
| Concurrent sorted map | `ConcurrentSkipListMap` |
| Read-mostly listeners | `CopyOnWriteArrayList` |
| Producer-consumer with backpressure | `ArrayBlockingQueue` or bounded `LinkedBlockingQueue` |

## Real-world backend examples

- **Ledger posting rules:** `EnumMap<TransactionType, PostingRule>` is faster and clearer than a `HashMap` keyed by enum.
- **Effective-dated fee schedules:** `TreeMap<Instant, FeeSchedule>` with `floorEntry(paymentTime)`.
- **Retry scheduler:** `DelayQueue<RetryTask>` releasing tasks after exponential backoff delays.
- **Top merchants by volume in a window:** a size-K `PriorityQueue` min-heap.
- **In-memory idempotency guard in a test double:** `ConcurrentHashMap.newKeySet()` with `add` returning false for duplicates (in production this belongs in the database or Redis).
- **Batch processing:** reading 50,000 records into an `ArrayList` pre-sized to the batch size.

## Failure scenarios and edge cases

| Scenario | Cause | Fix |
|---|---|---|
| `ConcurrentModificationException` in a single thread | Modifying a collection while iterating with for-each | `removeIf`, iterator `remove`, collect then modify |
| Entry "disappears" from a `HashSet` | Mutated fields used by `hashCode` after insertion | Immutable keys |
| `UnsupportedOperationException` on `add` | `List.of`, `Arrays.asList`, unmodifiable view | Copy into an `ArrayList` |
| NPE from `List.of(…, null)` or `Map.of` with null | Immutable factories reject nulls | Filter nulls or use other structures |
| OOM from a queue | Unbounded `LinkedBlockingQueue` under producer overload | Bounded queue, backpressure |
| `TreeSet` dropping "duplicates" that are not equal | Comparator inconsistent with equals | Fix comparator, add tie-breakers |
| Intermittent corruption or lost entries | Non-thread-safe collection shared between threads | Concurrent collections or confinement |
| Slow `contains` on a list in a loop | O(n) per lookup, O(n²) total | Use a `HashSet` |

## Performance considerations

- **Locality wins:** arrays beat linked structures in real workloads because CPUs prefetch contiguous memory.
- **Boxing costs** memory and GC: a `List<Long>` of a million elements holds a million `Long` objects. Consider primitive arrays or primitive collection libraries for large numeric data.
- **Pre-size** hash maps and array lists when sizes are known. `HashMap.newHashMap(n)` (Java 19+) computes the right capacity for n mappings.
- **Streams** add overhead for small collections. Fine for clarity, but avoid in very hot loops where profiling shows a problem.
- `Collections.sort` / `List.sort` uses TimSort for objects (stable, O(n log n), fast on partially sorted data). `Arrays.sort` on primitives uses dual-pivot quicksort (not stable, which does not matter for primitives).

## Common mistakes and misconceptions

- "LinkedList is faster for inserts." Only when you already have the position, and locality usually dominates anyway.
- Using `Stack` or `Vector` in new code.
- Expecting `PriorityQueue` iteration to be sorted.
- Assuming `Collections.unmodifiableList` is immutable. It is a view.
- Assuming `synchronizedList` makes iteration safe.
- Using `Collectors.toList()` and then relying on mutability or immutability.
- Ignoring the `BigDecimal` equals/compareTo difference in sets and maps.

## Interview questions

<details>
<summary>1. ArrayList vs LinkedList: when would you use each?</summary>

`ArrayList` is backed by a contiguous array: O(1) random access, amortised O(1) appends, O(n) middle insertions but with fast bulk copying, and excellent cache locality and low per-element overhead. `LinkedList` gives O(1) insert/remove at a known node or the ends, O(n) indexing, and high per-node memory overhead with poor locality. In practice I use `ArrayList` for lists and `ArrayDeque` for queues/stacks, and almost never `LinkedList`.
</details>

<details>
<summary>2. How does ArrayList grow?</summary>

It allocates the default capacity of 10 lazily on the first add. When the array is full it allocates a new array about 1.5 times larger and copies elements over. Because growth is geometric, appends are amortised O(1). Pre-sizing avoids repeated copying when the size is known.
</details>

<details>
<summary>3. What is a fail-fast iterator and how is it implemented?</summary>

Collections keep a `modCount` that increments on structural changes. The iterator captures the expected value and checks it on each operation, throwing `ConcurrentModificationException` if the collection was modified other than through the iterator. It is best-effort and exists to detect bugs. Concurrent collections instead offer weakly consistent iterators (`ConcurrentHashMap`) or snapshot iterators (`CopyOnWriteArrayList`) that never throw it.
</details>

<details>
<summary>4. How does TreeMap keep operations O(log n)?</summary>

It is a red-black tree. Colouring rules ensure the longest root-to-leaf path is at most about twice the shortest, so height is O(log n). Inserts and deletes restore the rules with a bounded number of rotations and recolourings. Lookups, insertions, deletions and navigation (floor, ceiling) are all O(log n).
</details>

<details>
<summary>5. How would you implement an LRU cache?</summary>

`LinkedHashMap` with `accessOrder = true` and an overridden `removeEldestEntry` that returns true when size exceeds capacity gives O(1) get/put with eviction of the least recently used entry. From scratch: a hash map from key to node plus a doubly linked list, moving accessed nodes to the head and evicting from the tail. Neither is thread-safe. In production I'd use Caffeine, which implements a better policy (W-TinyLFU) with concurrency.
</details>

<details>
<summary>6. What happens if you mutate an object used as a HashMap key?</summary>

If the mutated fields participate in `hashCode`, the entry stays in the bucket for the old hash. Lookups compute the new hash, look in another bucket, and fail. `remove` fails too, so the entry is effectively leaked. Keys should be immutable.
</details>

<details>
<summary>7. List.of vs Arrays.asList vs Collections.unmodifiableList?</summary>

`List.of` creates a truly immutable list and rejects nulls. `Arrays.asList` wraps an array as a fixed-size list: `set` writes through to the array, `add`/`remove` throw. `Collections.unmodifiableList` is a read-only view over another list, so changes to the original show through.
</details>

<details>
<summary>8. ArrayBlockingQueue vs LinkedBlockingQueue?</summary>

`ArrayBlockingQueue` is bounded with a fixed array and one lock for both ends, so memory is predictable and contention is shared. `LinkedBlockingQueue` uses separate locks for put and take, so producers and consumers contend less, but it allocates a node per element and is unbounded by default. Always set a capacity in services.
</details>

<details>
<summary>9. Why might a TreeSet<BigDecimal> and HashSet<BigDecimal> contain different elements?</summary>

`HashSet` uses `equals`/`hashCode`, and `BigDecimal.equals` considers scale, so `1.0` and `1.00` are different. `TreeSet` uses `compareTo`, which ignores scale, so they are the same key and only one is kept.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: A reconciliation job checks 200,000 bank transactions against 200,000 ledger entries and takes 40 minutes.</summary>

It probably calls `list.contains` or a nested loop: O(n·m). Index one side in a `HashMap` keyed by the matching key (reference plus amount plus date, implemented as a record with proper `equals`/`hashCode`), then iterate the other side with O(1) lookups. That is O(n + m), taking seconds. Watch memory: pre-size the map, and stream from the database when the data is large.
</details>

<details>
<summary>Scenario B: A listener registry using ArrayList occasionally throws ConcurrentModificationException when listeners deregister during event dispatch.</summary>

Dispatch iterates while a listener removes itself (same thread) or another thread modifies the list. Use `CopyOnWriteArrayList`: iteration works on a snapshot, writes copy the array. That fits a read-heavy, rarely modified listener list.
</details>

<details>
<summary>Scenario C: An in-service work queue uses Executors.newFixedThreadPool and memory grows until OOM during a downstream outage.</summary>

`newFixedThreadPool` uses an unbounded `LinkedBlockingQueue`. When workers slow down, tasks pile up without limit. Create a `ThreadPoolExecutor` with a bounded queue and a rejection policy, and add timeouts on downstream calls. See [Executors and Thread Pools](executors-thread-pools.md).
</details>

## What an SDE-2 should know

- The data structure behind each common collection and its complexity, memory and locality profile.
- Fail-fast vs weakly consistent vs snapshot iteration.
- `LinkedHashMap` access order for LRU, `TreeMap` navigation, `PriorityQueue` heap behaviour.
- Immutable factories vs views vs fixed-size lists.
- Blocking queue variants and why bounded queues matter.
- `equals`/`hashCode`/`compareTo` contracts and the `BigDecimal` trap.

## Quick revision summary

- `ArrayList`: array, 1.5x growth, O(1) get. `ArrayDeque`: queue/stack of choice. `LinkedList`: rarely the right answer.
- `TreeMap`: red-black tree, O(log n), navigation methods. `PriorityQueue`: heap, unsorted iteration.
- `LinkedHashMap(accessOrder=true)` + `removeEldestEntry` = LRU.
- `List.of` immutable, no nulls. `unmodifiableList` is a view. `Arrays.asList` fixed-size.
- Bound your blocking queues. `CopyOnWriteArrayList` for read-mostly lists.
- Immutable keys. Consistent `equals`/`hashCode`/`compareTo`.

## Sources

- Java Collections Framework overview (JDK 21): https://docs.oracle.com/en/java/javase/21/core/java-collections-framework.html
- `ArrayList` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/ArrayList.html
- `LinkedHashMap` API (`removeEldestEntry`, access order): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/LinkedHashMap.html
- `TreeMap` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/TreeMap.html
- `PriorityQueue` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/PriorityQueue.html
- `List` API, unmodifiable lists: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/List.html#unmodifiable
- `BlockingQueue` API: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/BlockingQueue.html
- JEP 431, Sequenced Collections: https://openjdk.org/jeps/431
- `BigDecimal` API (equals vs compareTo): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/math/BigDecimal.html
- OpenJDK source, `ArrayList.java`: https://github.com/openjdk/jdk/blob/master/src/java.base/share/classes/java/util/ArrayList.java
