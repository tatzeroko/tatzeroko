# Comparing builds

Two kinds of comparison, and they answer different questions:

- **Answers:** does a change alter what core and its Apex engine answer? `pnpm baseline:compare` answers this exactly, record by
  record. It is the check for any change to core or the Rust crates meant to preserve behaviour, and for changes meant to alter answers,
  to list what they alter.
- **Speed and memory:** `pnpm benchmark` measures the language server's workspace service, and
  `node scripts/core-baseline.mjs time` a median per phase. Timings vary between runs and machines; they never decide
  whether answers are right.

## Comparing answers

```sh
pnpm baseline:compare                          # main against the working tree
pnpm baseline:compare --base @tatzeroko/language-server@0.3.1   # a release as the base
pnpm baseline:compare --base rust-dual-engine-c15a5e9           # the TypeScript Apex engine, before its removal
pnpm baseline:compare --expect "typings,source map"
pnpm baseline:compare --full                   # record answers in full, not hashed
```

It builds the base revision in a temporary worktree outside the repository and removes it afterwards. It builds the
working tree in place, uncommitted changes and the native Rust engine included. It records both with `scripts/core-baseline.mjs record` on the
same corpora, then compares them:

- the fixture of the VS Code extension;
- pinned public projects (NPSP, NebulaLogger, apex-recipes, fflib-apex-common, lwc-recipes);
- a small in-memory set of SObject describe files.

The public projects are cloned into `.corpora` on first use (ignored by git), or into the folder `--corpora` names.
Nothing is written into them.

### When to run it

- **Every change to `packages/core` or `crates/`.** A refactor or performance change must show `same` everywhere.
- **A change that means to alter answers.** Run it without `--expect` first and read what differs. Then name the
  changed sections in `--expect`, and say in the pull request which records changed and why.
- **Every release candidate**, against the previous release: its tag `@tatzeroko/language-server@X.Y.Z`, or
  `extension-X.Y.Z` when only the extension was released.

### Reading the output

```text
note: core differs: "ede2735af1c9…" vs "d1ff437c2750…"
EXPECTED NPSP.jsonl: 52377 vs 52377 records, 0 unexpected and 240 expected differences
  expected typings <root>/.tatzeroko-virtual/apex/BDE_BatchEntry_CTRL.getBatchDataEntrySettings.d.ts
same fflib-apex-common.jsonl: 492 vs 492 records, 0 unexpected and 0 expected differences
```

- **`note:`** says the builds, the Node version or a corpus commit differ. It never fails the comparison; a corpus
  commit that differs means the two recordings are not comparable.
- **Verdicts:** each corpus is `same`, `EXPECTED` (only sections named in `--expect` differ) or `DIFF`. The command
  fails if any corpus is `DIFF`.
- **Differing records:** up to 20 per corpus are listed by section and key, the unexpected ones first. `only in A`
  marks a record of the base the working tree lacks, and `only in B` the reverse. `record count` means a record was
  written more than once or not at all; it is never expected.
- **Hashed answers:** long answers are hashed, so a listed record says where answers differ, not how. Run again with
  `--full` and diff the two recordings, whose folders the command prints, to read the answers themselves.

Every record names its section, which is what `--expect` takes; a name no recording has is noted. The sections:

- loading: `scan`, `manifests`, `relevant paths`, `load`, `model`;
- Apex: `facts`, `apex definitions`, `apex hover`, `apex completion`, `apex signature help`, `references`,
  `definitions after removing Account`;
- components and metadata: `lwc`, `lwc entry`, `links`, `link uses`, `component uses`, `named`, `module at`;
- templates: `template hover`, `template completion`;
- declarations: `typings`, `source map`;
- half-typed source: the Apex sections after `truncated `, and `truncated template completion`;
- updates: the Apex sections after `incremental `, `incremental`, `incremental other`, `update`.

### The two builds, and the engine before them

`TATZEROKO_BUILD=wasm node scripts/core-baseline.mjs record . <out>` records the WebAssembly build; `compare` it with a
recording of the native one. They must be `same`.

Against the TypeScript engine (2026-12-21), the default samples are `same`: 64,798 records. Samples three to six times
denser found five records that differ, each looked at:
- **Signature help in a static method (3):** the TypeScript engine also listed instance overloads, which cannot be
  called there. The Rust engine leaves them out.
- **Completion in an annotation's argument, `@InvocableVariable(required=f` (1):** the TypeScript engine offered class
  names, which do not belong there. The Rust engine offers nothing.
- **Anonymous Apex in a `.cls` file (1):** outside any type the Rust engine offers no completion, and the TypeScript
  engine did. Such a file does not compile as a class.

## Measuring speed and memory

- **Builds and machine:** build both revisions in separate worktrees outside the workspace. Run them alternately on
  the same idle machine and Node version, with a warm file cache.
- **Rounds:** discard the first, cold round. NebulaLogger's load measured 883 ms cold and 212 ms warm. Run at least
  two more rounds per build.
- **Reporting:** report ranges, not single numbers, with the public project measured. A difference smaller than the
  spread between rounds is noise.
- **Hot paths:** a change to a hot loop in core can change the generated code. Measure it before and after, and keep
  or revert it on the measurement.

`node scripts/core-baseline.mjs time <checkout> <runs> [corpora]` reports the median of each phase: loading, names,
typings and sampled references. The TypeScript 7 overlay is not covered yet (#67).

### The language server

```sh
pnpm benchmark --runs 5 --reference <checkout of rust-dual-engine-c15a5e9, built>
```

It runs the workspace service of each engine in turn, every sample in a fresh process, one at a time. Leave the machine
alone meanwhile. Without `--reference` it measures native and WebAssembly only.

An edit goes to the largest file with a method. "Edit→query" is the edit and one definition asked right after it.

### Budgets

Relative to the TypeScript engine, for each build and every corpus. They were set before the TypeScript engine was
removed, and are not relaxed by its removal:
- edit→query at most twice as long;
- peak memory at most 25% higher;
- cold initialization and warm queries not notably slower. No figure for these was ever written down; one is needed
  before a release is judged against them.

### Baseline of 2026-12-21

Apple M5 Pro, Node 24.22.1, medians of 5 processes; milliseconds, and MiB for memory. TS is the TypeScript engine.

| | NPSP: TS | native | wasm | NebulaLogger: TS | native | wasm | fflib: TS | native | wasm | apex-recipes: TS | native | wasm |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Cold initialization | 486 | 355 | 449 | 148 | 118 | 150 | 15 | 5.4 | 16 | 39 | 29 | 40 |
| First edit→query | 4.3 | 1.4 | 4.7 | 9.2 | 6.8 | 14 | 1.3 | 0.69 | **2.7** | 1.7 | 0.45 | 2.8 |
| Sustained edit→query | 1.6 | 0.82 | 1.5 | 6.8 | 6.0 | 8.8 | 0.46 | 0.40 | 0.78 | 0.32 | 0.21 | 0.41 |
| Structural edit→query | 2.0 | 1.1 | 2.0 | 6.8 | 7.8 | 12 | 0.49 | 0.66 | **1.03** | 0.32 | 0.29 | 0.55 |
| Definition, p95 | 0.16 | 0.30 | 0.47 | 0.05 | 0.08 | 0.12 | 0.09 | 0.18 | 0.29 | 0.03 | 0.08 | 0.12 |
| Completion, p95 | 0.19 | 0.23 | 0.41 | 0.08 | 0.11 | 0.18 | 0.11 | 0.17 | 0.28 | 0.05 | 0.06 | 0.10 |
| References, p95 | 15 | 14 | 19 | 1.3 | 1.3 | 1.5 | 1.6 | 1.1 | 1.7 | 0.96 | 0.72 | 1.3 |
| Peak memory | 351 | 264 | 281 | 218 | 148 | 174 | 120 | 79 | 116 | 107 | 81 | 117 |
| Memory kept | 349 | 260 | 269 | 214 | 137 | 162 | 120 | 80 | 116 | 107 | 81 | 117 |

- **Memory:** both builds are within budget. Native peaks 24–34% lower than TypeScript.
- **Cold initialization:** native is faster on every corpus, and WebAssembly within 4%.
- **Edit→query:** native is within budget. **WebAssembly is not, on fflib**: 2.1 times at both medians in bold, about
  1.5 ms and 0.5 ms more.
- **Warm queries:** **both builds are slower for a single lookup.** The 95th percentile of a definition is 1.4 to 2.3
  times TypeScript's for native and 2.3 to 3.8 times for WebAssembly, all under 0.5 ms. The Rust engine lexes the file
  for each question, where the TypeScript engine kept tokens.

The last two are open release blockers, for a maintainer to judge.
