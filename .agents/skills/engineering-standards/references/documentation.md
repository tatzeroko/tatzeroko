# Documentation

Documentation explains what the code cannot say by itself: intent, contracts,
constraints and reasons.

## Where JSDoc belongs

Use `/** ... */` on:

- exported functions and factories, and public types and their non-obvious
  fields;
- internal functions whose contract is not evident from name and types;
- state: who owns it, who may mutate it, when it is valid;
- lifecycle and ordering: "must run inside the task queue", "indexing waits
  for `initialized`";
- compatibility limits and fallbacks: what happens when an external API is
  missing or changes;
- intentional optimisations, so nobody "simplifies" them away.

Skip it on trivial private helpers whose name and types are the whole story.

## How to write it

The examples below come from a language server; the principles do not depend
on it.

- Start with what the thing is or does, in one sentence. Add constraints after.
- State behaviour at the edges: what is returned when nothing is found, what
  failures are absorbed, what is not done.
- Do not promise more than the code guarantees. "Rejects when the promise does
  not settle in time. The work itself is not cancelled." is honest; "Cancels
  slow work" is not.
- No `@param`/`@returns` lines that repeat the TypeScript signature. Use them
  only for information the types do not carry.
- No history ("previously this was a class"); that belongs in commits.
- No generic filler ("This function is responsible for handling...").

```ts
// Avoid: restates the name.
/** Gets the status. */
export const createStatus = (state: WorkspaceState): ServiceStatus => { /* ... */ };

// Prefer: says what it is for and what it contains.
/** Counts, timings and manifest problems, for people diagnosing a problem. */
export const createStatus = (state: WorkspaceState): ServiceStatus => { /* ... */ };
```

```ts
// Prefer: documents an ordering requirement and an optimisation.
/**
 * Loads a scan in two stages. Files that declarations depend on load first;
 * the new workspace then becomes current and its declarations are published,
 * so navigation works before the remaining metadata has loaded.
 */
```

## Grounded in behaviour

The most common documentation error in practice is not a missing comment but a
confident one that is slightly wrong: a summary of an algorithm that misses a
branch, a promise about where something is kept, a general statement with an
exception the code makes.

- Trace every claim to code. For a summary of an algorithm, find the branch
  that makes each statement true. If one has none, the statement goes.
- Prefer a short comment at the branch to a long summary above the function.
  The branch comment moves with the code; the summary drifts.
- State exceptions where they exist. "Paths may be in any form" is wrong if
  one method takes them as given; name it.
- After the last code change, reread every comment you wrote or moved against
  the final code. Comments written early in a refactor describe the code as
  it was then.

[scanning-loop.ts](../examples/scanning-loop.ts) documents its loop this way.

## Rust doc comments

The same principles, in Rust's form.

- `//!` at the top of a crate or module says what it holds and how it is
  represented. `///` documents items.
- `# Errors` lists when a function returns `Err`, and `# Panics` when it can
  panic, or why it cannot although it looks as if it might. Clippy's
  pedantic group asks for both; write them as conditions, not as types.
- A lint `allow` carries a comment with its reason, as close to the code as
  it can be.
- Document representations: units of offsets (UTF-8 bytes or UTF-16 code
  units), sentinels, sizes per element, what an index points into.
- Doc examples are tests; keep them only where they show a contract better
  than prose.

## Inline comments

Use them sparingly, to explain why: a workaround, a non-obvious ordering, a
deliberate omission. If a comment explains what a block does, consider a named
function instead.

```ts
// Editors report a deleted folder only once, not each file in it.
for (const knownFile of knownFilesBelow(state, file)) {
```
