# Native integration

The Rust engine reaches JavaScript through a Node-API addon (napi-rs) and a
WebAssembly module (wasm-bindgen). Most of what goes wrong happens at that
boundary: objects that outlive their code, builds that load on one platform
only, work that crosses too often, and the same computation kept in two
languages. Reliability, lifecycle ownership and cross-platform verification
come before speed here.

## Architecture

**Decided** (decisions 8 and 9):

- **One engine.** `tatzeroko-core` is the single, platform-independent
  implementation of what it computes. It knows nothing of Node.js,
  WebAssembly, editors or Salesforce, and it is tested on its own.
- **Thin bindings.** `tatzeroko-node` and `tatzeroko-wasm` convert values and
  nothing else. Logic in a binding is logic one build has and the other does
  not; move it into the engine.
- **One TypeScript API.** `packages/native` loads the build it is asked for,
  or throws. Choosing a build and falling back belong to the caller, which
  reports the failure.
- **TypeScript integrates.** The language server, the extension, Salesforce
  authentication, networking, configuration and file access stay in
  TypeScript. Rust-first is not a reason to rewrite them.
- **Backends, per subsystem.** Until the subsystem passes decision 9's
  reliability gates: TypeScript is the default and the fallback, and Rust
  answers only behind an explicit setting. Afterwards: native is chosen
  automatically on supported platforms, WebAssembly is the portable backend,
  and the TypeScript implementation is transitional.
- napi-rs's own WebAssembly target is not used; wasm-bindgen is.

## Lifecycle

Native objects live by Node's rules, not Rust's scopes. These rules come
from the fix for #219 (its commit message records the diagnosis), and CI
checks them on Linux, macOS and Windows with
`packages/native/scripts/lifecycle-stress.mjs`.

- **Explicit disposal.** An object that owns threads or large memory has a
  `dispose` on the TypeScript API, and its owner calls it when it is disposed
  itself. `Drop` calls the same path for objects that are collected or torn
  down. A second `dispose` is harmless; calls after it fail clearly; work
  already in flight falls back rather than reaching a stopped object.
- **No thread outlives the addon.** Node unloads an addon when the worker
  thread that loaded it ends, running finalizers first. A thread still
  running then executes unmapped code on Windows; glibc and macOS keep the
  library mapped, which hides the defect elsewhere. This crashed CI at exit
  after every test had passed: a dropped Rayon pool does not wait for its
  threads.
- **Finalizers are late.** Node-API finalizers run on a later turn of the
  event loop, so a synchronous loop keeps every native result alive until it
  yields. Long synchronous work yields between units, as the server does.
- **WebAssembly memory only grows.** Linear memory stays at its high-water
  mark; bound the largest single request.
- Test teardown in processes and in worker threads, with objects disposed,
  collected and left to the environment's end. A check that races the
  operating system, such as counting threads after `join`, is not a
  regression test.

## Calls across the boundary

- **JavaScript is single-threaded per environment,** so calls into one native
  object do not overlap. A method that blocks the calling thread says so and
  bounds its work (by batch size, for example).
- **A callback into JavaScript is a narrow, documented boundary.** A callback
  can call back into the same object (reentrancy) or take arbitrarily long.
  The bindings take one today, the schema callback of `SemanticWorkspace`'s
  `ask` and `askDocument` (`crates/tatzeroko-node/src/lib.rs`,
  `crates/tatzeroko-wasm/src/lib.rs`), through which a question asks the host
  for one Salesforce object at a time. Its contract:
  - It runs synchronously on the calling thread, inside the question, while
    the engine reads its index through a shared borrow and holds no lock.
    Engine threads never call it: indexing, file updates and the parallel
    paths take no callback.
  - It must not call into the workspace or the open-document store.
    Both bindings refuse a call that would change an object the question is
    reading: wasm-bindgen's borrow check in WebAssembly, and napi-rs's from
    3.17 on Node-API (`crates/tatzeroko-node/src/calls.rs`). A call that only
    reads, or one that changes a store the question does not read, is
    excluded only by this contract, which the methods' documentation states.
  - It answers with JSON or nothing. A throw, or JSON that does not decode,
    fails the question with the first such error. The question still runs
    to its end without that answer, so the callback can be called again
    after it failed (`semantic_db/wire.rs` `answer_with_host`).
  - The engine keeps its answers only until the question ends
    (`semantic_db/schema.rs`), in single-threaded storage, so a question that
    needs the schema cannot run on engine threads.

  Adding another callback is a design decision. It must keep the same
  properties: engine state consistent and no lock held while it runs, no
  re-entry, and nothing kept past the call that could go stale. See
  [architecture](architecture.md#state-across-boundaries).
- **Engine threads never touch JavaScript values.** Convert on the calling
  thread, before and after the parallel work.
- **Refuse what cannot fit.** Text whose offsets would not fit `u32` is
  refused at the binding, before it reaches the engine.

## Crossing cheaply

Every crossing costs a call, a conversion and often a copy.

- **Coarse operations.** Cross once per batch or per request, not per token
  or per value. A function that is fast in Rust can be slower in total than
  TypeScript once its input and output have crossed.
- **Compact payloads.** A string table and typed arrays of numbers, not an
  object per value; the receiver decodes into its own structures in one pass.
  Node-API can hand over a typed array without copying; WebAssembly copies
  out of linear memory, so read each array once.
- **Measure end to end,** conversion, transfer and decoding included.
  Decoding into the objects the receiver keeps is a floor no build goes
  below.
- **Measured** (decision 8): a per-call WebAssembly lexer was slower than
  TypeScript, and building one JavaScript object per value took a large share
  of the addon's time. That is why the engine receives a batch of files in
  one call (`index_files` in `crates/tatzeroko-node/src/lib.rs`) and each
  question and answer as one JSON string
  (`crates/tatzeroko-core/src/semantic_db/wire.rs`), in both builds.

## Persistent engines

A stateful engine keeps its data in Rust between requests and receives
changes, so each request crosses with little.

- **One owner.** The JavaScript object that holds the engine owns it; its
  methods take `&mut self`. No global stores in an addon.
- **Changes, not copies.** Edits cross as ranges in the offsets both sides
  agree on, applied in order; whole texts only to open or resync.
- **Say what moved.** Return what a change affected so the caller can skip
  work. Each such flag is a promise for the tests: when it says nothing
  moved, the caller's output must be identical.
- **Refuse rather than diverge.** A change that cannot apply exactly (unknown
  document, stale version, a range outside the text or inside a character)
  closes the document, and the caller reopens it with its whole text.
- **Agree on positions.** Convert protocol positions to offsets in one place,
  with the line index the caller keeps. Two components that each count lines
  can disagree after an edit joins `\r` and `\n`.

## Migrating a subsystem

Decision 9 moves computation subsystem by subsystem. The risk is ending up
with two or three implementations of one thing that drift apart.

- **Choose a coherent subsystem:** one whose inputs and outputs are plain
  data, with a differential harness against the current implementation before
  it answers anything in an editor.
- **Move the consumers with the producer.** List who consumes the subsystem's
  representation on each side. If a TypeScript consumer still needs it, the
  port computes the stage twice until that consumer moves too; plan its move
  as part of the subsystem, not as a later clean-up.
- **One implementation of each rule.** Inside Rust, read from what is already
  built (facts read identifiers from the tree's tokens, not from a second
  lexer pass). Do not add a TypeScript helper that re-derives what the engine
  computes.
- **New behaviour lands in Rust** while a subsystem migrates, or in both with
  the differential tests covering it, never in TypeScript alone.
- **Count both sides** when judging a step: Rust's cost, the crossing, and
  what TypeScript still computes.
- **Retire deliberately.** Once the gates pass, Rust is authoritative and its
  conformance inputs become regression tests. Removing the TypeScript
  implementation is its own change, with evidence.
- **Measured** (#213, #217; *checkpoint only*): open documents are parsed in
  Rust while TypeScript still tokenizes each edit for its resolver and
  decodes the whole file's facts, so editing through the store was not
  cheaper per keystroke; the gain was skipping declaration republishes.
- **Proposal:** move core's remaining per-request syntax readers (enclosing
  body, query boundaries, locals and scopes) into store queries one at a time,
  each differential-tested, with tokens last. Not started.

## Strings and offsets

- **Decided** (decision 8): offsets are UTF-16 code units on both sides of the
  boundary. The engine may use UTF-8 bytes inside and keep a map, which costs
  nothing for ASCII text.
- A Node-API string can be read as UTF-16 directly.
- **Measured** (decision 8): napi-rs kept Node-API's NUL terminator in a
  UTF-16 buffer, so a comment running to the end of a file ended one unit
  late. A recorded edge case caught it; the corpora did not. Test the last
  offset of a text through each binding.

## Platforms and packaging

- **Build and test every platform you ship:** macOS, Linux and Windows, both
  architectures, and musl beside glibc. A glibc addon does not load on musl,
  so Linux addons name their C library and the loader picks by what Node
  reports. Keep the glibc requirement low and stated.
- **The host is the editor.** An addon runs in the editor's Node and Electron,
  not the developer's. Test the Node-API and Electron versions the extension
  supports. On macOS, VS Code's hardened runtime refuses unsigned addons except
  in the helper that runs extension hosts, from which the language server is
  forked (decision 8).
- **WebAssembly** has no threads here and builds without the `parallel`
  feature. Keep it built and linted for its target: it is the portable
  backend and the only one some hosts can run.
- **Size** is part of distribution; record addon and module sizes when a
  change could move them.

### Verifying artifacts

Test what ships, not the build tree.

- Each platform package holds its own addon and no other; check its
  contents, then install and run it on that platform.
- Where no addon loads, the native build reports it and another backend
  answers.
- Run the editor suites with the native build, from the packaged artifact,
  on each operating system CI runs.
- **Proposal:** publishing per-platform packages, with checksums checked
  against what CI tested, is not decided; releases still publish the
  universal package without Rust builds.
