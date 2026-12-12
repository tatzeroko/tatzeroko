# Incremental computation

An editor changes a little at a time, and every answer must stay what a fresh
computation would give. Incremental code trades memory and bookkeeping for
less recomputation; it earns its place only when the trade is measured and
the equivalence is tested.

## What exists here

**Decided**, and the shapes to extend before inventing new ones:

- **Pure per-file facts.** Facts are a function of path and text alone
  (decision 7). A file's facts can be recomputed, cached or compared without
  reference to any other file.
- **Indexes updated per file.** Indexes are fed facts and never read files;
  replacing one file's facts updates only what that file contributed.
- **Block-local reparsing** in Rust: an edit strictly inside one block
  re-lexes and re-parses that block and splices it into the tree; anything
  else is a full parse.
- **Change summaries.** The open-document store reports what an edit moved
  (anything, the declared interface, what generated declarations show) by
  comparing the stored views exactly, so callers skip republishing when
  nothing they show has changed.

## Designing an incremental step

- **Name the unit and the key.** What is recomputed (a file, a block, a
  declaration) and what identifies it across revisions. Positions are not
  stable identities; names in a scope, or a file plus a structural path,
  usually are. Interned IDs are stable only for the life of their pool.
- **Name the dependencies.** List every input the result reads. A dependency
  that is not tracked is a stale answer waiting to happen; a cross-file
  dependency usually is the hard part.
- **Invalidate selectively, and conservatively.** When it is unclear whether
  a change affects a result, recompute it. A fallback to the full computation
  is a correct answer; a skipped update is not.
- **Validate the precondition, then fall back.** Block-local reparsing is
  valid because lexing is context-free at token boundaries and a block parses
  the same wherever it stands. It checks both after the fact, and falls back
  to a full parse when the re-lexed block does not end where it should, or
  when its nesting could reach the parser's limit.
- **Compare exactly, not by hash,** when the comparison decides whether to
  skip work and the values are at hand. A hash is for content you would
  otherwise have to keep.
- **Revision numbers** come from the caller (the editor's document version)
  and only move forward. Refuse a stale or duplicate revision rather than
  applying it.

## Memoization and caches

- A cache has an owner, a key, a size bound and an invalidation rule, all
  written down where the cache is declared.
- Memoize a pure function of its inputs only. If a result depends on mutable
  state, the state's revision is part of the key.
- Count retained memory: an incremental structure that keeps old views to
  compare against can cost more than recomputing. Report its `heap_bytes`, or
  RSS over a long editing session, beside the time it saves.
- **Measured** (decision 8): a retained document (text, tree and UTF-16 map)
  costs a few times its source text; decision 8 records the figure for the
  corpora.

## Dependency-tracked query engines

A query engine such as Salsa records which queries read which inputs, and
re-validates results after a revision by re-running only what changed
("red-green" evaluation, with early cut-off when a recomputed result equals
the old one).

- **A research candidate** (decision 9), not an adopted dependency. No query
  engine is used here; adopting one needs its own decision record.
- It becomes worth evaluating when dependencies cross files in ways
  hand-written invalidation keeps getting wrong: expression-level type
  inference, many revisions at once, or results derived from results across
  many files. Decision 1 names the same triggers for revisiting its own
  choices.
- An evaluation compares it with the hand-written alternative on the same
  workloads: time per edit, memory retained after a long session, startup,
  WebAssembly size, and how answers are tested for equivalence.
- Query engines fit poorly with compact per-file arrays that are rebuilt as a
  whole; check how much of the existing representation would have to become
  per-item values.

## Incremental equals fresh

The defining property: after any sequence of changes, the incremental result
equals a fresh computation on the final input.

- Test it as a property over random edit sequences, including the inputs
  that break naive splicing: line endings that join (`\r` then `\n`),
  characters outside the BMP, deletions at the edges of a block, deep
  nesting.
- Compare the full structure, not a summary of it.
- Keep a verifying mode in the incremental code itself, which recomputes
  freshly after each change and replaces the result on a difference, for
  tests and diagnosis.
- Prove the test can fail: remove a known fix and watch it fail.
- **Measured** (#213, #211): the editing property test fails when either of
  experiment D's two splice fixes is removed, and fuzzing found a
  nesting-limit case (#211) that the property test's inputs did not reach.

See [language tooling](language-tooling.md#differential-testing-and-fuzzing)
for fuzzing and differential testing, and
[verification](verification.md#a-behavioural-baseline) for baselines.
