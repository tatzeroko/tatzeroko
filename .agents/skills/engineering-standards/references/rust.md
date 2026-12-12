# Rust

Idiomatic Rust for the computational engine (decision 9): data in compact
owned structures, functions that borrow it, few dependencies, no hidden work,
and nothing left running when its owner goes. This is not a tutorial; it
records the choices a reviewer here expects and why. Binding crates also
follow [native integration](native-integration.md).

Write Rust as Rust. A port from TypeScript keeps the behaviour and the data
representation, not closure-factories, option bags or exceptions.

## Reliability first

- **Input never panics the engine.** Editor text is input: a parser over it
  returns a tree with errors, and a query over a damaged tree returns less,
  not a panic. A panic means a broken invariant.
- **Everything started is stopped by its owner.** A thread, a pool or any
  other running resource belongs to one value, which stops and joins it on an
  explicit path and in `Drop`. No global pools, no detached threads. A library
  can be unloaded while its threads still run; see
  [native integration](native-integration.md#lifecycle).
- **Deterministic output.** The same input gives the same output whatever the
  thread count or scheduling: merge parallel results in input order, and
  iterate hash maps only where order cannot leak into a result.
- **Bounded work.** Recursion has a depth limit, loops over input have an end
  that input cannot remove, and memory grows with input size, not with
  pathological shapes of it.
- **Every target builds and is linted.** Code that compiles natively but not
  for WebAssembly, or only on one operating system, is broken.

## What tools enforce, and what they do not

- `rustfmt` settles layout. `clippy` with the `pedantic` group is part of the
  build, for every target the crate ships. Fix a lint rather than allow it.
- An `allow` is as narrow as the code it covers and carries its reason beside
  it: `// napi-rs converts a JavaScript string into an owned String.` A
  workspace-wide `allow` needs a reason that holds everywhere and lives in the
  workspace manifest. Offsets and lengths are `u32` by design, so
  `cast_possible_truncation` is allowed there, and every binding refuses text
  of 4 GiB or more before it reaches the engine.
- `unsafe_code` is denied. Only binding crates allow it, for the glue their
  macros generate; hand-written `unsafe` is an architectural decision.
- The toolchain is pinned. Production code builds on that stable toolchain;
  nightly is for tools that need it, such as fuzzing.

## Ownership and borrowing

- Borrow by default: `&str`, `&[T]`, `&Tree`. Take ownership where the value
  is stored, as a store takes the `String` it keeps.
- A structure that must outlive a borrow of the text keeps indexes into it,
  not references: a tree's spans are token indexes, and the text is held
  beside it. Lifetimes on long-lived structures spread to everything that
  holds them.
- A value that borrows for one operation can carry a lifetime (`Change<'a>`
  borrows the inserted text until it is applied).
- `clone` is a copy. Clone to cross an ownership boundary on purpose, never to
  quiet the borrow checker; restructure the borrow instead.
- A single owner with `&mut self` methods is simpler than shared ownership
  (`Rc`, `Arc`) or interior mutability (`RefCell`, `Mutex`). Use those only
  for state that genuinely has several owners.

## Types

- **Enums** for closed sets: syntax kinds, declaration kinds, refusal reasons.
  Where every variant needs a decision (outcomes, refusals), match
  exhaustively, without a `_` arm that would swallow a new one. Give an enum
  stored per token or node an explicit representation (`#[repr(u16)]`).
- **Typed IDs.** An index into one array is not an index into another. Name
  every index type (`NodeId`) and its sentinel (`NO_NODE`). A type alias
  documents; a newtype also checks. Use a `Copy`, `#[repr(transparent)]`
  newtype where two kinds of index meet and a mix-up would compile.
- **Sentinels or `Option`.** A sentinel keeps a packed array narrow; `Option`
  says the same in an API. Convert where the two meet.
- **Integer widths** are part of the representation. Convert with `as` only
  where the bound is established, and say where; use `try_from` elsewhere.
- **Traits** describe behaviour with more than one real implementation, or a
  boundary a test needs to replace. Prefer generics to `dyn` in hot code.
- `#[must_use]` on functions whose result is the point of calling them.

## Errors

- Expected failures return `Result` with a small domain error enum that
  implements `Display`: one variant per reason a caller handles differently
  (`NotOpen`, `StaleVersion { current }`, `OutOfRange`). Absence that is not
  a failure is `Option`.
- Bindings turn domain errors into the host's errors; the engine does not
  know them.
- No `unwrap` or `expect` on values derived from input. Document any
  reachable panic under `# Panics`, or why it cannot happen.
- Do not add an error-handling crate for a handful of enums.

## Allocation and compact data

Allocation is the cost Rust code most often hides.

- Size vectors up front when the size is known or bounded (`with_capacity`
  from a token count), and `shrink_to_fit` what is retained.
- No allocation per token, node or character in a hot loop: no `String` per
  name, `Vec` per node or `format!` per item. Keep offsets and slice the text
  when asked.
- Parallel arrays (structure of arrays) for many small records: one `Vec` per
  field, indexed by a typed ID. Pre-order node arrays with a subtree end let
  a walk skip a subtree in one step without child lists.
- Intern only strings that repeat and are compared; a per-file set with a fast
  non-cryptographic hasher can beat a global interner for one pass.
- Keep a compact layout behind accessors once several modules read it.
- A long-lived structure reports its retained size (`heap_bytes`, counting
  capacities), so memory claims are measured rather than estimated.
- **Measured** (decision 7, *checkpoint only*): the parallel-array tree beat
  arena, interner and small-vector crates for this workload. Re-measure
  before adopting one of them, with `crates/tatzeroko-core/benches/syntax.rs`.

## Threads and locks

- Parallelise over independent inputs (files) before parallelising inside one
  input, and only when a measurement asks for it.
- Rayon is for data parallelism over independent items. Each task owns its
  input and returns its output; results merge in input order.
- Parallel code sits behind a feature (`parallel`) so that targets without
  threads, WebAssembly here, build the same engine serially.
- A pool belongs to the object that uses it. Neither Rayon's global pool nor
  a dropped `ThreadPool` waits for its threads, so a library that can be
  unloaded starts its threads itself (`spawn_handler`), keeps the handles and
  joins them.
- Thread counts and batch sizes are named constants chosen by measurement,
  with the reason beside them. The best value depends on the machine and the
  batch; do not copy a number from elsewhere as a rule.
- A blocking call says that it blocks and what bounds it.

When state is shared (see
[architecture](architecture.md#state-across-boundaries)):

- Prefer moving ownership (each thread owns its data) to sharing behind a
  lock, and an immutable `Arc<T>` snapshot to a lock readers must take.
- Hold a guard only over computation on owned data: never across a blocking
  call, a callback, a call into JavaScript or an `.await`.
- `Mutex` is not reentrant: locking it again on the same thread deadlocks,
  and a `RefCell` borrowed again panics. Code that calls out while holding
  either must be sure nothing reachable calls back in.
- Several locks are taken in one documented order.
- Atomics are for counters and flags, not for building locks.

## Dependencies

Each dependency is a decision for the human, recorded where it is declared.

- In the manifest, a comment beside each non-obvious dependency says why it
  is there, and what measured it if it is there for speed.
- `default-features = false`, then enable only what is used.
- Pin exactly where a tool must match (wasm-bindgen's crate and its CLI);
  otherwise use the major version and let the lock file pin.
- Prefer the standard library, then small crates with few transitive
  dependencies. Check what a crate pulls in, what it adds to the WebAssembly
  module, and that it builds for every target.
- No framework (an incremental-computation engine such as Salsa, a parser
  generator, an async runtime) without a decision record, and a comparison
  with the hand-written alternative on the same workload.

## Modules and naming

- `lib.rs` lists the modules and says what the crate is and is not. Each
  module starts with `//!` saying what it holds and how it is represented.
- `pub(crate)` for what is shared inside the crate only; `pub` items are the
  contract with bindings and tests.
- Unit tests in a `tests` module beside the code; property and conformance
  tests in `tests/`; benchmarks in `benches/`.
- Rust naming conventions apply. Scanning code may use the short names of its
  literature (`p` for the parser, `b` for bytes, `i` for a position); say so
  once in the module that does.
