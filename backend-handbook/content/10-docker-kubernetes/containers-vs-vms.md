# Containers vs Virtual Machines

**Priority: Should know.** You should explain what a container actually is on Linux (namespaces, cgroups, layered filesystems), how it differs from a VM in isolation and overhead, and why that matters for Java services: CPU throttling, memory limits and OOM kills. Image building is in [Docker](docker.md), and Kubernetes resource settings in [ConfigMaps, Secrets, Probes and JVM in Containers](k8s-config-probes.md).

## What they are

| | Virtual machine | Container |
|---|---|---|
| What's virtualised | Hardware: each VM runs its own **guest OS kernel** on a hypervisor | The operating system: processes share the **host kernel**, isolated by kernel features |
| Isolation | Strong (hardware virtualisation boundary) | Weaker (shared kernel. A kernel exploit can escape) |
| Startup time | Seconds to minutes (boot an OS) | Milliseconds to seconds (start a process) |
| Size | GBs (full OS) | MBs to hundreds of MBs (app + userland) |
| Density | Tens per host | Hundreds per host |
| Overhead | Guest OS memory and CPU, virtual devices | Near-native |
| OS flexibility | Any OS per VM | Same kernel family as the host (Linux containers need a Linux kernel. Docker Desktop on macOS and Windows runs a Linux VM) |

```mermaid
flowchart TB
    subgraph VMs[Virtual machines]
      direction TB
      H1[Hardware] --> HV[Hypervisor]
      HV --> G1[Guest OS] --> A1[App A]
      HV --> G2[Guest OS] --> A2[App B]
    end
    subgraph CT[Containers]
      direction TB
      H2[Hardware] --> OS[Host OS kernel]
      OS --> R[Container runtime]
      R --> C1[App A + libs]
      R --> C2[App B + libs]
    end
```

In cloud reality the two combine: containers run inside VMs (Kubernetes nodes are usually VMs), giving VM-level isolation between tenants or node pools and container-level density within them.

## How Linux containers work

A container is an ordinary process (or group of processes) that the kernel restricts in what it can **see** and **use**.

### Namespaces: what a process can see

| Namespace | Isolates |
|---|---|
| **PID** | Process ids: the container's main process is PID 1 inside, and other host processes are invisible |
| **Network (net)** | Interfaces, IP addresses, routing tables, ports. Each container (or Kubernetes pod) has its own network stack |
| **Mount (mnt)** | Filesystem mount points: the container sees its own root filesystem |
| **UTS** | Hostname and domain name |
| **IPC** | Shared memory, semaphores, message queues |
| **User** | User and group ids: root inside can map to an unprivileged user outside (rootless containers) |
| **Cgroup** | View of the cgroup hierarchy |
| Time | System clocks (rarely used) |

### Control groups (cgroups): what a process can use

cgroups limit and account for resources (cgroup v2 is the unified hierarchy used by modern distributions and Kubernetes):

| Resource | Mechanism | Consequence |
|---|---|---|
| **CPU** | Weights (relative share under contention) and **quota per period** (CFS bandwidth control, default period 100 ms) | A container with a 1-CPU limit can use 100 ms of CPU time per 100 ms period. Use it up early (many threads in parallel) and it is **throttled** for the rest of the period, causing latency spikes |
| **Memory** | Hard limit | Exceeding it invokes the kernel **OOM killer** on the container: the process is killed (exit code **137** = 128 + SIGKILL). No Java `OutOfMemoryError`, no stack trace |
| I/O | Bandwidth and IOPS limits | Throttled disk access |
| PIDs | Max number of processes and threads | Thread creation fails (`unable to create native thread`) |

### Layered filesystems

Images consist of read-only **layers**. A union filesystem (**overlayfs**) stacks them and adds a thin writable layer per container. Writes use **copy-on-write**. Many containers share the same base layers on disk and in page cache. The writable layer is lost when the container is removed, so persistent data belongs in volumes (see [Docker](docker.md)).

### Additional security controls

- **Capabilities:** root's privileges are split into capabilities (`NET_ADMIN`, `SYS_ADMIN`, ...). Containers get a reduced set by default. Drop all you don't need.
- **seccomp:** filters which system calls are allowed.
- **AppArmor / SELinux:** mandatory access control profiles.
- **Read-only root filesystem**, **non-root users**, no privileged mode.

### Standards and runtimes

- **OCI** (Open Container Initiative) specifies the image format, the runtime and distribution, so images built by Docker, Buildah, Jib or buildpacks run anywhere.
- **Low-level runtime:** `runc` (creates namespaces and cgroups and starts the process). Alternatives include `crun`, gVisor (`runsc`, user-space kernel for stronger isolation), and Kata Containers (lightweight VMs per container).
- **High-level runtimes:** `containerd`, `CRI-O` manage images and containers and implement Kubernetes' Container Runtime Interface (CRI). **Kubernetes removed dockershim in 1.24**: clusters run containerd or CRI-O directly, and images built with Docker still work because they're OCI images.
- **MicroVMs** (Firecracker, used by AWS Lambda and Fargate) offer VM-grade isolation with container-like startup.

## The JVM in containers

| Concern | What happens | What to do |
|---|---|---|
| CPU count | Since JDK 10 (backported to 8u191), the JVM reads cgroup limits. `availableProcessors()` reflects the CPU **limit** (or quota). This drives GC threads, `ForkJoinPool` parallelism and many library defaults | Give at least 2 CPUs to avoid Serial GC and tiny pools, or set `-XX:ActiveProcessorCount` |
| Heap size | Default max heap is 25% of the container memory limit (`MaxRAMPercentage=25`) | Set `-XX:MaxRAMPercentage` (often 60–75%) or `-Xmx`, leaving headroom for metaspace, thread stacks, direct buffers and code cache |
| OOMKilled | Process RSS (heap + non-heap) exceeded the limit | Watch RSS, use Native Memory Tracking, size the limit for the whole process (see [Garbage Collection](../02-java-jvm/garbage-collection.md)) |
| CPU throttling | Bursty JVM threads (GC, JIT, request threads) exhaust the quota early in each period | Monitor throttling, raise or remove CPU limits for latency-sensitive services, reduce thread counts |
| Startup | JIT warm-up, class loading | CDS, readiness probes, startup probes (see [JVM Architecture](../02-java-jvm/jvm-architecture.md)) |
| PID 1 signals | The JVM as PID 1 must receive SIGTERM for graceful shutdown | Exec-form `ENTRYPOINT`, not a shell wrapper that swallows signals (see [Docker](docker.md)) |

## When to use which

| Need | Choice |
|---|---|
| Package and run stateless services consistently across environments | Containers (on VMs, via Kubernetes or ECS) |
| Strong isolation between untrusted tenants | VMs or microVMs (Firecracker), or sandboxed runtimes (gVisor, Kata) |
| Different OS kernels or Windows workloads | VMs |
| Legacy software requiring full OS control | VMs |
| Fast scaling, high density, CI build agents | Containers |

## Common mistakes and misconceptions

- **"Containers are lightweight VMs."** They're isolated processes sharing the host kernel.
- **"Containers are as secure as VMs."** The shared kernel is a larger attack surface. Harden them.
- **"Docker is required to run containers."** Kubernetes uses containerd or CRI-O. Docker is one build and run tool.
- **Ignoring CPU throttling** because average CPU usage looks low.
- **Setting the heap to 100% of the container memory.**
- **Writing important data to the container filesystem.**

## Interview questions

<details>
<summary>1. What is a container, technically?</summary>

A normal Linux process (or group of processes) isolated with kernel namespaces, which give it its own view of PIDs, network, mounts, hostname, IPC and users, and constrained by cgroups that limit CPU, memory, I/O and process counts. It runs from a layered, copy-on-write filesystem built from an image, with additional restrictions from capabilities, seccomp and LSMs. It shares the host kernel.
</details>

<details>
<summary>2. Containers vs VMs: trade-offs?</summary>

VMs virtualise hardware and run separate kernels, giving strong isolation and OS flexibility at the cost of size, boot time and overhead. Containers share the host kernel, so they start in milliseconds, are small and dense, and run at near-native speed, but their isolation is weaker. In practice containers usually run inside VMs, combining both.
</details>

<details>
<summary>3. What happens when a container exceeds its memory limit?</summary>

The kernel's OOM killer kills a process in the container's cgroup (usually the main process). The container exits with code 137 and, in Kubernetes, shows `OOMKilled` and is restarted according to the restart policy. A JVM doesn't throw `OutOfMemoryError` or write a heap dump in this case, because the kill comes from outside the JVM.
</details>

<details>
<summary>4. Why might a Java service have latency spikes in a container even though average CPU is low?</summary>

CFS CPU throttling: with a CPU limit, the container gets a quota per 100 ms period. Bursts of many threads (request handling, GC, JIT) can consume the whole quota early in the period, after which the container is paused until the next period, adding up to tens of milliseconds of latency. Averages hide this. Check the throttling metrics, and raise or remove limits or reduce parallelism.
</details>

<details>
<summary>5. How does the JVM decide heap size and thread counts in a container?</summary>

It's container-aware: it reads cgroup memory and CPU limits. The default max heap is 25% of the memory limit (tune with `MaxRAMPercentage` or `-Xmx`), and `availableProcessors()` reflects the CPU limit, which sizes GC threads, the common `ForkJoinPool` and many library defaults. With one CPU, the JVM may even choose the Serial collector.
</details>

## Scenario-based questions

<details>
<summary>Scenario A: The platform must run untrusted merchant-provided scripts (custom checkout rules). Are containers enough?</summary>

Standard containers share the host kernel, so a kernel exploit escapes isolation. For untrusted code, add a stronger boundary: sandboxed runtimes such as gVisor, microVMs such as Kata Containers or Firecracker, or separate VMs, plus seccomp, no privileges, read-only filesystems, network egress restrictions and resource limits. Better still, restrict scripts to a constrained language or rules engine.
</details>

<details>
<summary>Scenario B: A Java service in a container with a 2 GB limit sizes its thread pools as if it had 64 CPUs and gets OOM-killed.</summary>

An old JVM without container support (before JDK 8u191 / 10) reads host CPUs and memory. Modern JVMs read cgroup limits, but check that cgroup v2 is supported by your JDK version. Upgrade the JDK, verify `Runtime.availableProcessors()` and the computed max heap at startup, and set `MaxRAMPercentage` and explicit pool sizes.
</details>

## What an SDE-2 should know

- Namespaces and cgroups and what each controls. Layered images with copy-on-write.
- Container vs VM isolation, overhead and use cases.
- OCI, runc, containerd and CRI-O, and the dockershim removal.
- JVM behaviour in containers: CPU count, heap percentage, OOMKilled, throttling, PID 1.

## Quick revision summary

- Container = process + namespaces (view) + cgroups (limits) + layered FS. Shares the kernel.
- VM = guest OS on a hypervisor. Stronger isolation, heavier.
- CPU limit = CFS quota per 100 ms, so bursts cause throttling. Memory limit exceeded = OOM kill (exit 137).
- OCI images run on containerd/CRI-O. Kubernetes dropped dockershim in 1.24.
- JVM: container-aware, default heap 25% of the limit. Set `MaxRAMPercentage`. 2+ CPUs.

## Sources

- Linux man pages, namespaces(7): https://man7.org/linux/man-pages/man7/namespaces.7.html
- Linux man pages, cgroups(7): https://man7.org/linux/man-pages/man7/cgroups.7.html
- Linux kernel documentation, CFS bandwidth control: https://docs.kernel.org/scheduler/sched-bwc.html
- Open Container Initiative specifications: https://opencontainers.org/
- Kubernetes blog, "Dockershim removal FAQ": https://kubernetes.io/blog/2022/02/17/dockershim-faq/
- Kubernetes documentation, Container runtimes: https://kubernetes.io/docs/setup/production-environment/container-runtimes/
- Docker documentation, Docker security (capabilities, seccomp): https://docs.docker.com/engine/security/
- Firecracker: https://firecracker-microvm.github.io/
- gVisor: https://gvisor.dev/
- `java` command reference (container support, `MaxRAMPercentage`): https://docs.oracle.com/en/java/javase/21/docs/specs/man/java.html
