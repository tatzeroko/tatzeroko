# Performance

Performance matters, and it is earned with evidence. Correctness is never
traded for speed.

## Before changing anything

- Find and understand the optimisations already present: bounded concurrency,
  staged loading, debouncing, change detection, incremental updates, lazy
  start-up, idle clean-up, compact representations such as typed arrays or
  interned strings. Preserve them through refactors and document them where
  they live.
- State the suspected bottleneck as a hypothesis with a workload: "publishing
  declarations takes 300 ms per keystroke on project X".
- Measure it. Distinguish wall-clock time, CPU, I/O, allocation and retained
  memory, and contention. Use the repository's benchmarks where they exist, or
  a reproducible command with a benchmarking tool.

## Choosing a remedy

In rough order of preference:

1. Do less: avoid repeated work, skip unchanged inputs, stop early.
2. Better algorithms and data structures: an index for repeated lookups instead
   of a linear scan, a set instead of an array search.
3. Incremental computation, when inputs change a little at a time and the
   bookkeeping is simpler than the cost it saves.
4. Bounded concurrency for I/O, with a named limit.
5. Caching, with a clear owner, size bound and invalidation rule.
6. Native code or another language, only after the above, and behind
   coarse operations that keep their data on the native side (see
   [native integration](native-integration.md#crossing-cheaply)).

None of these is a default. Each must be justified by the measurement. Report
the measurement and proposed remedy before implementing 5 or 6, or any change
that adds state or dependencies: those need the human's agreement.

## Making the change

- Keep optimisation separate from structural refactoring: different tasks,
  different commits.
- Measure before and after on equivalent workloads, more than once when
  variance is plausible, and report both numbers with the conditions.
- Watch allocations and memory as well as time: copying a large map on every
  call, serialising to compare, retaining old snapshots.
- Bound resources: concurrency, queue length, cache size, session lifetime.
- Document an intentional optimisation in JSDoc at the place it lives, so it
  survives later refactors.

## Structural changes in hot paths

A refactor that is not meant to change performance can still change it.
Moving a helper or a constant to another module, adding a function call per
item or allocating a small object per lookup changes the code that runs,
and what it costs depends on the build output: a module system may turn an
imported constant into a property read, and a bundler may not inline it.

- Know which paths are hot: per-character and per-token loops, per-file
  indexing, per-request lookups across a workspace.
- When a structural change touches one, measure it, old against new, on the
  same workload. Do not accept it on the expectation that it is free, and do
  not reject it on the expectation that it is not.
- Alternate old and new runs and repeat them, so drift in the machine affects
  both. Learn the noise band of the measurement first; a difference inside it
  is no difference.
- A consistent slowdown is weighed against what the change gains. Removing a
  few duplicated lines does not pay for one; a clearer boundary in code that
  runs once per request may.
- Time each phase separately when the workload has phases, so a cost in one
  is not hidden by noise in another.
- Measure on an otherwise idle machine. Running reviews, test suites or other
  measurements at the same time invalidates the result.

## Across languages and threads

- Measure the native part alone (a Rust benchmark harness such as criterion)
  to find where its time goes, and the whole path through the host to judge
  it: crossing, conversion and decoding included.
- With threads, report CPU time beside wall-clock time. A thread count that
  saves no wall-clock time but costs CPU is not a gain.
- Memory has several meters that disagree: the JavaScript heap, external
  memory, the native allocator's retained pages, WebAssembly linear memory
  (which never shrinks) and RSS. Say which one you measured. Native results
  held by JavaScript are released only when finalizers run, on a later
  event-loop turn, so a synchronous probe overstates retention; yield as the
  real host does.
- Report a structure's own retained size (`heap_bytes` or the like) when a
  change is about memory, so the claim does not rest on RSS alone.
- An unexplained improvement is a finding to explain, not a result to
  credit. A speed-up after switching to the native build came from a
  difference in representation: core's extractor gave one kind of
  declaration a frozen shared array, which slowed the resolver's loops, and
  the native decoder gave a plain one. Profiling found it, and core was fixed
  (#210; its commit message records the isolation, whose probe is
  *checkpoint only*).

## Reporting

Separate measured improvements (before and after, with the workload, machine
and number of runs) from theoretical opportunities ("linear scan per lookup;
likely to matter on large inputs, not measured"). Record the theoretical ones
as follow-ups.
