---
name: engineering-standards
description: Engineering standards for writing, refactoring and reviewing Rust and TypeScript code - language-independent principles (explicit composition, owned state, honest documentation, evidence-driven performance, behavioural verification) with focused references for idiomatic Rust (ownership, typed IDs, errors, compact data, threads and locks), native integration through napi-rs and wasm-bindgen (thin bindings, persistent engines, lifecycle, platforms, migrating subsystems), incremental computation, language tooling (lossless syntax, error recovery, UTF-16 offsets, differential testing, fuzzing) and TypeScript conventions (factories, decorate*/create*, async boundaries, JSDoc). Use when adding or changing production code in crates or packages, designing a Rust subsystem or binding, changing a parser or index, restructuring modules, completing a human prototype, reviewing code, or planning a refactor or optimisation. Not needed for documentation-only or configuration-only changes.
license: Apache-2.0
metadata:
  version: "0.3"
---

# Engineering standards

The goal is code that a careful human reviewer recognises as belonging to the
codebase: small cohesive modules, explicit dependencies, readable control flow
and documentation that explains intent. Correctness and existing behaviour come
first; readability second; performance through evidence, never by guesswork.

These are principles with sensible defaults, not lint rules. Where a default
would make a particular piece of code harder to read, or measurably slower,
depart from it there and say why. "It might be faster" is not a reason; a
measurement is.

The principles below hold for every language; the references hold language
conventions and specialised subjects. Project constraints, commands and
reference implementations live in the repository's `AGENTS.md`, which takes
precedence; architectural decisions live in its decision records.

## Choose what to read

Load only what the task needs. For a small change, this file is enough.

| Task | Read |
|---|---|
| New module, service, crate, factory or registration code; state across boundaries | [architecture](references/architecture.md) |
| TypeScript: naming, types, control flow, error handling | [typescript](references/typescript.md) |
| Rust: ownership, types, errors, data layout, threads, locks, dependencies | [rust](references/rust.md) |
| Code that crosses between Rust and JavaScript, ships a native build, or migrates a subsystem | [native integration](references/native-integration.md) |
| Caches, revisions, reparsing: anything that recomputes less after a change | [incremental computation](references/incremental.md) |
| Lexers, parsers, syntax trees, semantic models, positions | [language tooling](references/language-tooling.md) |
| Writing or reviewing doc comments | [documentation](references/documentation.md) |
| Refactoring, completing a prototype, scope questions, reporting | [workflow](references/workflow.md) |
| Choosing and running checks, behaviour comparison | [verification](references/verification.md) |
| Anything motivated by speed or memory | [performance](references/performance.md) |

The [examples](examples/) illustrate the TypeScript patterns; for Rust,
`AGENTS.md` names reference files in the crates.

References mark what they draw from this repository: **Decided** (a decision
record; changing it is the human's call), **Measured** (a finding, with its
source; evidence for a choice, not a rule) and **Proposal** (not adopted; do
not build towards it unasked). A finding whose scripts are not in the
repository is marked *checkpoint only*: it cannot be reproduced from here.

## Core principles

**Architecture**

- Choose the form whose shape is the contract: functions and explicit
  arguments for coordination, a type with methods when its fields and
  invariants are the contract. Never convert one form into the other
  mechanically.
- Keep entry points small; startup and composition stay visible in one place.
- Separate pure computation from the hosts that drive it. Computation takes
  data and returns data; hosts read files, schedule work and own lifetimes.
- State has one owner. No singletons or module-level mutable state unless a
  host's lifecycle forces it; then document its owner, lifetime and why.
  Separate stable dependencies (`options`) from mutable state (`state`).
- Across an `await`, a lock's release or a call into another runtime, keep
  only owned or immutable snapshots, and re-read mutable state afterwards.
  Never hold a lock across one, and never let a callback re-enter state that
  is mid-change. See
  [architecture](references/architecture.md#state-across-boundaries).
- Whatever starts a thread, process or timer, or holds a native resource, has
  an explicit path that stops and releases it, and its owner calls it.
- No ceremony: no pipe/compose helpers, currying, monadic wrappers, or traits
  and interfaces with one implementation and no boundary to mark.
- An abstraction must hide real complexity, establish a useful boundary or
  remove demonstrated duplication. A package's or crate's public surface
  names what it exports, and only what others use.

**Code**

Apply these to code you write or change; do not restyle untouched code unless
the task is a code-quality pass.

- Names state intent (`remainingFiles`, `consecutiveFailures`); booleans read
  as yes/no questions. Short names only in narrow, conventional scopes.
- Prefer early returns; separate a longer function's stages with blank lines.
- Name operational limits as constants, one per meaning.
- Types are explicit at module, API and language boundaries, inferred
  locally. Never silence the type checker.
- Prefer structured data to string round-trips. Expected failures are part of
  the contract; never swallow unexpected ones. Validate external input once,
  where it enters.

**Documentation**

- Document public items, and code whose contract, ordering, lifecycle,
  invariant or optimisation is not obvious. Explain intent and why; never
  restate the name, narrate history or promise more than the code does.
- Every claim must be true of the final code; check summaries branch by
  branch.

**Performance**

- Preserve intentional optimisations; understand them before moving them.
- Optimise only with evidence, measured before and after on equivalent
  workloads, including conversions across boundaries. Keep optimisation out
  of structural refactors.

## Languages

Write each language in its own idiom. A port keeps behaviour and data
representation, not the other language's shape: no closure-factories in Rust,
no Rust-style ownership ceremony in TypeScript.

- **TypeScript:** factories returning a declared type over private state;
  `create*` builds, `decorate*` registers; braces always, no nested ternaries,
  no `any`. See [typescript](references/typescript.md) and
  [architecture](references/architecture.md).
- **Rust:** borrow by default; enums for closed sets; `Result` with a domain
  error enum, panics only for broken invariants; no hand-written `unsafe`;
  `clippy` pedantic clean, each `allow` with its reason. See
  [rust](references/rust.md).

## Workflow

The human owns architectural decisions, dependencies and the adoption of
languages, libraries or subsystems. The agent explores, implements within the
authorised scope, verifies and reports.

1. **Explore** before changing anything: the request, existing code, history,
   tests, decision records and repository instructions.
2. **Respect the design.** A human prototype is the architectural reference,
   even when it does not compile. The last working implementation is the
   behavioural reference. Do not redesign without authorisation.
3. **Implement** the smallest coherent change, in the repository's style.
4. **Verify** with the narrowest meaningful checks. Never weaken tests.
5. **Report** what changed, deviations, checks actually run, and follow-ups.
   Distinguish verified, reported and assumed.
6. **Stop** when the authorised task is done. Record new problems; do not fix
   them unasked.

Git stays under human control: no commits, pushes, merges or remote CI unless
asked, and no AI co-author trailers or promotional footers.

See [workflow](references/workflow.md) for refactoring steps, prototypes, scope
and the report.
