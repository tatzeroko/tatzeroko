# Comparing builds

Two kinds of comparison, and they answer different questions:

- **Answers:** does a change alter what core and its Apex engine answer? `pnpm baseline:compare` answers this exactly, record by
  record. It is the check for any change to core or the Rust crates meant to preserve behaviour, and for changes meant to alter answers,
  to list what they alter.
- **Speed and memory:** `pnpm benchmark` measures the language server's workspace service, and
  `pnpm baseline:time` core's requests and memory, and the TypeScript 7 overlay, on two builds. Timings vary between runs and machines; they never decide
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
  marks a record of the base the working tree lacks, and `only in B` the reverse. Both count against the record's
  section, so a change that adds or removes a section passes when that section is expected. `written twice` means a
  key was recorded more than once in one recording, and `no <corpus> in A` that a recording lacks a corpus; neither is
  ever expected.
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
denser found five records that differ, each looked at (the last is answered alike since e214e82):
- **Signature help in a static method (3):** the TypeScript engine also listed instance overloads, which cannot be
  called there. The Rust engine leaves them out.
- **Completion in an annotation's argument, `@InvocableVariable(required=f` (1):** the TypeScript engine offered class
  names, which do not belong there. The Rust engine offers nothing.
- **Anonymous Apex in a `.cls` file:** the Rust engine now completes statements there too, and the dense sampling no
  longer differs at that place.

## Measuring speed and memory

- **Builds and machine:** build both revisions in separate worktrees outside the workspace. Run them alternately on
  the same idle machine and Node version, with a warm file cache.
- **Rounds:** discard the first, cold round. NebulaLogger's load measured 883 ms cold and 212 ms warm. Run at least
  two more rounds per build.
- **Reporting:** report ranges, not single numbers, with the public project measured. A difference smaller than the
  spread between rounds is noise.
- **Hot paths:** a change to a hot loop in core can change the generated code. Measure it before and after, and keep
  or revert it on the measurement.

### Core requests, memory and the TypeScript 7 overlay

```sh
pnpm baseline:time                                    # main against the working tree
pnpm baseline:time --base extension-0.4.0 --rounds 3  # a release as the base
```

It builds the base as `baseline:compare` does, then runs both builds alternately, the base first in one round and the
working tree first in the next. The first round is discarded. Run it for a change made for speed or memory, for a change
to the native overlay's lifecycle, and for every release candidate. `--runs` (3) is the number of loads per round and
`--requests` (5,000) the length of the overlay workload.

It prints the range of every number over the counted rounds, the base and then the working tree, with the machine and
the load average at start and end, and keeps the numbers in the `run.json` it names. A difference smaller than the
range of either side is noise. It never fails on a number; only `baseline:compare` decides whether answers are right.

Per corpus, from `node scripts/core-baseline.mjs time <checkout> <runs> [corpora]`:

- **Phases:** median of loading, sampled names, typings and sampled references.
- **Requests,** median and 95th percentile: a definition and a hover at 3,000 identifiers spread over every Apex file;
  one reference search; a keystroke, typed into a method of the largest class as the server indexes an open document,
  with one question after it; and a field file of the most named object rewritten, with the sampled names of the class
  that names it most resolved after it. A corpus without field files has no number for the last.
- **Memory,** in a process of its own: JavaScript heap and buffers, the Rust engine's count and resident size, after
  loading with declarations and again after resolving each name of each Apex file once.

`node scripts/overlay-memory.mjs <checkout> <requests> [corpora]` runs the overlay on NPSP, the one pinned corpus with a
`lwc/jsconfig.json`: hovers, diagnostics every 5th request, an unsaved edit every 10th and new declarations every
500th. It reports the median and 95th percentile of hovers and diagnostics, the heap, resident size and TypeScript 7's
resident size at ten points (not on Windows for the last), and a digest of the answers, which two builds that answer
alike share. `answered` counts the requests that got an answer; most hovers at keywords get none.

The corpora have no `.sfdx` describe files: they are generated from a Salesforce org, and no public source with a
licence that allows recording them is known. Core's baseline writes a small set in memory instead.

### Engine primitives for navigation

```sh
node scripts/navigation-measure.mjs measure <checkout> <out.json> --build both
node scripts/navigation-measure.mjs measure <checkout> <out.json> --synthetic small,medium,large --build both
node scripts/navigation-measure.mjs measure <checkout> <out.json> --root <folder> --label "private project" --private
node scripts/navigation-measure.mjs summary <out.json>...
```

It measures the engine questions that document symbols, workspace symbols, implementation, type hierarchy and call
hierarchy would build on, and of these features' own questions those the checkout has (workspace symbols; type
hierarchy prepare, `itemOf`, `supertypes`, `subtypes` and `implementationsAt` at type names, and `implementationsAt`
at the names of methods and properties not written static or private, with exact `memory()` before and after 1,000
asks of each; outgoing calls on sampled methods and on every method of the largest file, with exact `memory()` before
and after 1,000 asks): facts extraction (on whole, truncated and half-typed files),
typing through the document store and `updateFileFromDocument` as the server indexes an open document, `updateFile`,
declaration counts, `typesNamed` on every supertype, `relations` and the references search on sampled methods and on
the methods with the most uses among the most mentioned names, incoming calls through the host on the same methods
right after their references, with exact `memory()` before and after, the cancellation of the heaviest incoming-calls
search after delays from 0 to 100 ms (20 runs each, texts from memory and from disk, collections that overlap a
cancellation counted), and memory after indexing. Each result names the
primitive it measures, and a feature with no primitive says "no capability today". The references times are the
search alone, with texts served from memory: without file I/O, routing or conversion to locations, they are a lower
bound of a request. Each corpus runs in its own process. `--synthetic` generates workspaces with
`scripts/synthetic-workspace.mjs` (several projects, a namespace, a nested project root, deep chains, wide interface
families, heavy fan-in, unfinished files) into a temporary folder and removes them afterwards. `--private` writes only
aggregate numbers under the label. The script's header lists every measure.

### End-to-end cancellation diagnostic

`scripts/cancel-measure.mjs` measures cancellation through the real language server over stdio. It records when the
client sends `$/cancelRequest`, when the handler observes cancellation and returns, when JSON-RPC writes the response,
and any garbage collections between those points. It supports `references` and `incomingCalls` on NPSP and synthetic
workspaces, with native, WebAssembly or both builds:

```sh
node scripts/cancel-measure.mjs --corpora .corpora --method references --build both --runs 20 --sample
node scripts/cancel-measure.mjs --corpora .corpora --method incomingCalls --build both --profile
```

`--sample` reports event-loop pauses and engine questions for the slowest requests. `--profile` adds CPU profiles and
attributes pauses; its added instrumentation makes profile-pass latency an upper bound. These are diagnostics for
request/response cancellation, not a substitute for the semantic baseline or the language-server budget suite.

### The language server

```sh
pnpm benchmark --reference <checkout of rust-dual-engine-c15a5e9, built> --accept
pnpm benchmark --reference <c15a5e9> --checkout <another built checkout> NPSP
pnpm benchmark --reference <c15a5e9> --engine v0.3.2=typescript@<checkout> --engine pre-native=native@<checkout>
pnpm benchmark --mode soak --cycles 240 --node-flags=--max-semi-space-size=4 --reference <c15a5e9> fflib-apex-common
pnpm benchmark --mode heavy --runs 3 --reference <c15a5e9>
node scripts/language-server-benchmark.mjs --check <recording.json>... [--baseline v0.3.2]
```

It runs the workspace service of each engine in turn, every sample in a fresh process, one at a time, and another
engine first each round. Leave the machine alone meanwhile. Without `--reference` it measures native and WebAssembly
only. `--checkout` measures another built checkout's builds; `--engine label=build@checkout` adds any engine. A
checkout before the consolidation (up to 3c18f02) runs as its server did: the Rust semantic backend, its compute
runtime and the Apex facts backend on the same build. A checkout with no Rust engine, such as the tag
rust-dual-engine-c15a5e9 or v0.3.2, runs TypeScript for facts and questions; the script checks that no addon was
loaded then.

The first engine makes a plan per corpus that every engine follows, so all are asked the same places:

- **Session:** index, open the largest file with a method, then edit it. First edit: one space and a definition. Sustained:
  40 spaces, each followed by a definition. Structural: 15 methods added and removed at the end, each followed by a
  definition. Typed completion: four statements of the file typed again character by character, each followed by
  completion. Then warm questions: each asked once, then timed, about 39 other files (six answered and two
  unanswered places per kind and file, 48 answered references) and 60 places per kind in the largest file. Last, after
  the memory readings, the `documentSymbol` kind: the outline of each of those files, asked once and then timed, from
  its text; the open largest file's outline 60 times, from the Rust store; the engine's `memory()` before and after
  those; then `Integer typedByBenchmark = 1;` typed into the largest file a character at a time, each followed by its
  outline.
- **Start:** a fresh process up to the first edit, for more samples of cold initialization and the first edit.
- **Soak:** on a copy of the corpus, 20 files in turn: open, type a statement and add a method with names never seen
  before, ask, close, then change, delete and restore the file on disk. A cycle visits all 20 and ends where it began;
  memory is sampled after it, after three forced collections. First `--cycles` cycles without a rescan, then half as
  many with one each (the manifest changes).
- **Heavy:** references to the most common names, references to `Id` and `name` where they are written most, and to
  `TDTM_Runnable.run` (NPSP); hover and definition at 1,500 places of the largest file; hovers in the largest other
  file with a query; completion after each typed character, with references to the edited method and to `Id` in
  between.

Each session records how many questions had an answer and digests of the answers, so that the table shows when
engines answer differently. `--check` judges recordings without measuring; `--accept` judges the run just made.
Both print every requirement and exit 1 when one fails or was not measured.

### Budgets

Accepted 2026-12-21. Relative to the TypeScript engine of rust-dual-engine-c15a5e9, for native and WebAssembly
separately, on each of NPSP, NebulaLogger, fflib-apex-common and apex-recipes:

- **Cold initialization:** maximum 20% regression.
- **Warm semantic query p95:** maximum regression of 20% or 0.5 ms absolute, whichever permits more.
- **Edit-to-query p95:** below 100 ms and maximum 2x baseline.
- **Peak RSS:** maximum 25% regression.
- **No reproducible unbounded memory growth.**

Document symbols, frozen 2026-12-23 (Batch 005A's proposed budgets, accepted by the owner), are absolute, since the
TypeScript engine has no outline, per build, through the workspace service:

- **Document symbols p95:** 2 ms native, 3 ms WebAssembly, for files up to 150 KiB; 9 / 13 ms on NebulaLogger's 666 KiB
  `Logger_Tests.cls`. Files between have no budget and are shown only.
- **Edit-to-outline p95:** below 100 ms.
- **Engine memory:** `memory()` is the same after the outline requests as before.

Workspace symbols, frozen for Batch 005 with the other navigation budgets, are absolute too, per build, through the
workspace service, and binding on NPSP:

- **Workspace symbols p95:** 10 ms native, 20 ms WebAssembly, over fixed queries; every answer holds at most 256
  symbols, the server's cap. On synthetic large, through `navigation-measure.mjs`: 30 / 60 ms.
- **Engine memory:** `memory()` is the same after the workspace symbol requests as before.

Type hierarchy and implementations of types, frozen with them, are absolute in the same way, binding on NPSP:

- **Prepare and supertypes p95:** 2 ms native, 3 ms WebAssembly.
- **Subtypes and implementations p95:** 5 ms native, 10 ms WebAssembly. On synthetic large, through
  `navigation-measure.mjs`: 15 / 30 ms.
- **Member implementations p95:** 3 ms native, 4 ms WebAssembly, at method and property names.
- **Engine memory:** `memory()` is the same after the type hierarchy and implementation requests as before.

Outgoing calls, frozen with them, are absolute in the same way, binding on NPSP:

- **Outgoing calls p95:** 5 ms native, 10 ms WebAssembly.
- **Engine memory:** `memory()` is the same after the call hierarchy requests as before.

Incoming calls have the caps frozen before 005H, native / WebAssembly, binding on each corpus that has them:

| Corpus | Sampled methods p95 | Heaviest names, longest |
|---|---|---|
| NPSP | 7 / 10 ms | 75 / 122 ms |
| NebulaLogger | 26 / 54 ms | 16 / 24 ms |
| fflib-apex-common | 3 / 5 ms | 5 / 7 ms |
| apex-recipes | 2 / 3 ms | 2 / 3 ms |

How the script reads what the requirements leave open, the stricter reading deciding and the other shown:

- **Cold initialization:** loading the engine (WebAssembly compiles its module) plus indexing, median of all
  processes. Shown too: indexing alone, median and p95.
- **Warm query p95:** per kind (definition, hover, completion, signature help, references), not pooled, over the
  places the baseline answered; over all places when fewer than 20 were answered (hovers answer only on object
  fields). The largest file is its own class, as an editor asks most about the file it has open. Shown too: answered
  and unanswered places together, the first time each is asked, and every kind pooled.
- **Edit-to-query p95:** per edit kind (first, sustained, structural, typed completion), from the edit until the
  answer. Shown too: all kinds pooled.
- **Document symbols p95:** warm, over the question files up to 150 KiB, and over the largest file, whose size picks
  its budget; the largest is NebulaLogger's `Logger_Tests.cls` and under 150 KiB in the other corpora. Shown too: the
  first asking, and the files over 150 KiB. Edit-to-outline is from each typed character until the outline.
- **Workspace symbols p95:** warm, five rounds of the fixed queries: empty, one letter, and the 3-letter prefix and
  whole name of ten sampled type names (file names) and ten member names (declared methods), capped at 256 as the
  server asks. Shown too: the first asking, and the other corpora, which have no budget.
- **Type hierarchy p95:** warm, five rounds over 100 type names sampled where declared, extended or implemented,
  asking the engine as the server's handlers do, without reading files: prepare is `apexItemsAt` and, for one type,
  its supertypes and subtypes, which the prepared item's detail reads; supertypes and subtypes are asked by the keys
  prepared; an implementation is `apexItemsAt` and, for one type, `apexImplementationsAt`. A member
  implementation is the same at 100 sampled places: 50 where the answer lists more than one item (override families
  of virtual, abstract and interface methods), the rest spread over every method, property and constructor name,
  including places that resolve to no member. The summary row counts the places that answered more than one item. A
  handler asks twice, before and after reading the files it converts in (`askInIndexedTexts`); a sample is one
  asking. Shown too: the first asking, and the other corpora.
- **Call hierarchy p95:** warm, five rounds over 100 methods sampled where declared, asking the engine as the
  server's handler does, without reading files: `apexItemsAt` at each name finds the callable, and a sample is
  `apexCallsFrom` for its key and the file's text, as `outgoingCalls` asks after reading the caller. A handler asks twice, before and after
  reading the files it converts in (`askInIndexedTexts`); a sample is one asking. The methods of the largest file are
  not measured separately. Shown too: the first asking, and the other corpora. Prepare, whose detail reads the same answer, is not a kind of its own.
- **Incoming calls:** the same sampled methods, constructors among them, asked through the service's
  `apexIncomingCalls` with files read by the service, as the server's handler searches them, without converting
  offsets: the p95 warm and asked the first time. The heaviest declarations are chosen as 005B chose them
  (`navigation-measure.mjs`): for each of the 5 method names the most files mention, of up to 8 declarations whose
  type name the most files mention, the one whose references search lists the most uses. Each is asked six times,
  references then incoming calls; the incoming p95 is judged against the heaviest cap, and against 1.25 times the
  references p95 of the same declarations in the same run, 005B's condition.
- **Peak RSS:** the process's highest resident memory over a whole session, median of the sessions. Shown too: the
  highest session, and the peak after indexing.
- **Memory growth:** a metric climbs when, after a quarter of the cycles as warm-up, the median of its last third is
  above that of its first by more than 2% and 0.5 MiB (1 MiB for RSS), and a quarter of that rise came after the middle
  third. Climbing in a run, and again in a rerun, fails. RSS, the JavaScript heap, external memory, the engine's own
  count (`memory()`) and WebAssembly's linear memory are sampled.
- **Soaks run as the extension runs the server,** with `--node-flags=--max-semi-space-size=4` (its
  `SERVER_EXEC_ARGV`, [decision 1](decisions/0001-core-index.md)). Under V8's default flags, which the npm server runs
  with, the young generation doubles several times over hundreds of cycles and resident memory steps with it; the
  rule reads a step that falls late as growth. Each sample records `youngMiB`, so that such a step can be told from a
  leak: a leak shows in the other metrics, or in resident memory while `youngMiB` stays.

### Results of 2026-12-21

Apple M5 Pro (18 cores), macOS, Node 24.22.1; Rust 1.100.1, release with LTO and one codegen unit, wasm-bindgen
0.2.130. The native build parses on four threads, WebAssembly on one. Corpora at the commits
`pnpm baseline:compare` pins. Each sample was taken under a lock shared with the other jobs of this machine, at load
averages of 2.5 to 7 with 85% or more of the processors idle.

The engines:

| Name | Revision | What runs |
|---|---|---|
| TS, the baseline | c15a5e9, tag rust-dual-engine-c15a5e9 | `createWorkspaceService` without an `apexFacts` or `rustSemantic` option: TypeScript extracts facts and answers questions. |
| v0.3.2 | 0409576, the released language server | TypeScript. Its package does not export the service: `src/workspace` was bundled with esbuild, as its build does, and no code changed. It has no completion or signature help. |
| Pre-consolidation | 3c18f02 | Its default: the Rust semantic backend with its runtime (18 threads, one per processor), and the Apex facts backend on the same build. Its language server does not pass `tsc`; it was bundled with esbuild alone. |
| Consolidated | 7eb900e, tag rust-single-engine-7eb900e | `loadApexBackend`, native or WebAssembly. |

#### Against the TypeScript engine

Run 1: 10 sessions and 30 starts per engine. Run 2: 6 sessions and 20 starts. Run 3 repeated the borderline
results: NPSP with 10 sessions and 5 starts, fflib with 4 sessions and 60 starts. The value is run 1's; the ratio's
interval comes from resampling whole processes. Each cell shows the binding measure closest to its limit. Times in
milliseconds, memory in MiB.

| Corpus | Build | Cold init | Warm p95, 39 files | Warm p95, largest file | Edit-to-query p95 | Peak RSS |
|---|---|---|---|---|---|---|
| NPSP | native | pass: 342 vs 471, 0.73 | pass: references 6.7 vs 9.2, definition 0.48 vs 0.20 (limit 0.70) | **FAIL**, by about 5%: hover 0.547, limit 0.523. Run 2 passed (0.516, limit 0.520); run 3 failed (0.555, limit 0.521) | pass: structural 1.61 vs 2.16, 0.75 | pass: 317 vs 349, 0.91 |
| NPSP | wasm | pass: 446 vs 471, 0.95 | **FAIL**: definition 0.81 vs 0.20, limit 0.70 (4.0x; run 2 4.2x) | **FAIL** all four kinds: 0.91 to 0.99 vs 0.02 to 0.11, limits 0.52 to 0.61 | pass: first 5.0 vs 4.3, 1.18 | pass: 334 vs 349, 0.96 |
| NebulaLogger | native | pass: 121 vs 150, 0.80 | pass | **FAIL** all four kinds: 3.9 to 4.2 vs 0.03 to 0.87; worst ratio hover 131x | pass: structural 8.7 vs 7.3, 1.19 | pass: 202 vs 335, 0.60 |
| NebulaLogger | wasm | pass: 154 vs 150, 1.02 | pass | **FAIL** all four kinds: 5.4 to 6.1; hover 181x | pass: structural 12.8 vs 7.3, 1.75 | pass: 215 vs 335, 0.64 |
| fflib-apex-common | native | pass: 6.2 vs 15, 0.41 | pass | pass: worst 0.25, limit 0.53 | pass: structural 0.64 vs 0.59, 1.08 | pass: 84 vs 119, 0.70 |
| fflib-apex-common | wasm | pass: 17.6 vs 15.1, 1.16 (run 2 1.17) | pass | pass: hover 0.42, limit 0.53 | pass, borderline: first 2.74 vs 1.44, 1.90 (interval 1.66–2.04; run 2 1.88). Run 3, 60 starts: 1.84 | pass: 116 vs 119, 0.97 |
| apex-recipes | native | pass: 30 vs 39, 0.77 | pass | pass | pass: structural 0.35 vs 0.40, 0.87 | pass: 84 vs 112, 0.75 |
| apex-recipes | wasm | pass: 44.5 vs 39.0, 1.14 | pass | pass | pass: first 3.38 vs 1.90, 1.78 | pass: 117 vs 112, 1.05 |

Memory growth, for both builds: **FAIL** on fflib without rescans, reproduced; climbing once on apex-recipes, not
repeated; not measured on NPSP and NebulaLogger. With a rescan each cycle, both pass. See below.

Every edit-to-query p95 is below 100 ms; the highest is 16 ms (WebAssembly, NebulaLogger, first edit). The other
readings change no verdict, with one exception: on apex-recipes the first asking of references with WebAssembly is
1.31 times the baseline, past its limit.

Main measures of run 1 (p95 unless marked):

| | NPSP: TS | native | wasm | NebulaLogger: TS | native | wasm | fflib: TS | native | wasm | apex-recipes: TS | native | wasm |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Cold initialization, median | 471 | 342 | 446 | 150 | 121 | 154 | 15 | 6.2 | 18 | 39 | 30 | 44 |
| First edit-to-query | 4.3 | 1.5 | 5.0 | 9.1 | 7.6 | 15 | 1.4 | 0.68 | 2.7 | 1.9 | 0.55 | 3.4 |
| Sustained edit-to-query | 2.1 | 1.0 | 1.7 | 7.6 | 6.7 | 9.9 | 0.68 | 0.52 | 0.97 | 0.48 | 0.26 | 0.50 |
| Structural edit-to-query | 2.2 | 1.6 | 2.4 | 7.3 | 8.7 | 13 | 0.59 | 0.64 | 1.0 | 0.40 | 0.35 | 0.59 |
| Typed completion | 2.7 | 1.8 | 3.1 | 8.3 | 9.4 | 14 | 0.80 | 0.54 | 0.99 | 0.48 | 0.37 | 0.66 |
| Definition | 0.20 | 0.48 | 0.81 | 0.06 | 0.10 | 0.17 | 0.10 | 0.20 | 0.30 | 0.04 | 0.08 | 0.13 |
| Hover | 0.08 | 0.10 | 0.17 | 0.04 | 0.07 | 0.11 | 0.07 | 0.16 | 0.26 | 0.03 | 0.07 | 0.12 |
| Completion | 0.20 | 0.28 | 0.48 | 0.11 | 0.20 | 0.27 | 0.17 | 0.21 | 0.35 | 0.08 | 0.08 | 0.12 |
| Signature help | 0.19 | 0.24 | 0.45 | 0.08 | 0.10 | 0.18 | 0.11 | 0.19 | 0.29 | 0.07 | 0.07 | 0.12 |
| References | 9.2 | 6.7 | 8.6 | 32 | 15 | 31 | 1.8 | 1.3 | 1.8 | 1.6 | 1.3 | 1.7 |
| Definition, largest file | 0.04 | 0.54 | 0.94 | 0.34 | 4.1 | 5.7 | 0.04 | 0.24 | 0.41 | 0.02 | 0.13 | 0.22 |
| Hover, largest file | 0.02 | 0.55 | 0.94 | 0.03 | 3.9 | 5.4 | 0.03 | 0.25 | 0.42 | 0.01 | 0.12 | 0.21 |
| Completion, largest file | 0.11 | 0.55 | 0.99 | 0.87 | 4.2 | 6.1 | 0.16 | 0.24 | 0.45 | 0.05 | 0.13 | 0.23 |
| Signature help, largest file | 0.06 | 0.51 | 0.91 | 0.14 | 4.0 | 5.5 | 0.07 | 0.21 | 0.38 | 0.03 | 0.12 | 0.22 |
| Peak RSS, median | 349 | 317 | 334 | 335 | 202 | 215 | 119 | 84 | 116 | 112 | 84 | 117 |
| RSS kept, median | 344 | 299 | 308 | 308 | 175 | 192 | 119 | 84 | 116 | 111 | 84 | 117 |

The largest files: NPSP `ADDR_Addresses_TEST.cls` (132 KB), NebulaLogger `Logger_Tests.cls` (682 KB),
fflib `fflib_SObjectUnitOfWorkTest.cls` (47 KB). Every engine answered the same number of questions. The answers were the same
(digests of definitions, references, hover text, and the labels of completions and signatures), except 7 of 48
references on NebulaLogger, whose lists differ between TypeScript and Rust in content or order (not examined).

#### Against v0.3.2, and before the consolidation

Run 2, p95 in milliseconds unless marked. n/c: not comparable. v0.3.2 has no Apex completion or signature help.
Before the consolidation the engine left questions it did not support unanswered: on NPSP it answered 84 of the 103
definitions the others answered and 1 of 48 references, and on fflib none of 48 references, so its warm questions
are not comparable; its cold initialization, edits and memory are.

| | NPSP: TS | v0.3.2 | pre native | pre wasm | native | wasm | NebulaLogger: TS | v0.3.2 | pre native | pre wasm | native | wasm |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Cold initialization, median | 476 | 402 | 10,503 | 20,672 | 348 | 443 | 154 | 140 | 452 | 797 | 124 | 155 |
| First edit-to-query | 4.2 | 3.9 | 1.5 | 4.4 | 1.5 | 4.8 | 9.4 | 8.7 | 8.1 | 15 | 7.5 | 16 |
| Sustained edit-to-query | 2.1 | 1.8 | 1.0 | 1.8 | 0.98 | 1.7 | 7.7 | 6.6 | 6.6 | 9.9 | 6.8 | 9.8 |
| Structural edit-to-query | 2.1 | 2.0 | 14 | 25 | 1.6 | 2.4 | 7.4 | 6.9 | 14 | 30 | 8.9 | 13 |
| Typed completion | 2.6 | n/c | 4.7 | 9.0 | 1.8 | 3.0 | 8.0 | n/c | 20 | 36 | 9.2 | 14 |
| Definition | 0.19 | 0.20 | n/c | n/c | 0.46 | 0.80 | 0.06 | 0.11 | n/c | n/c | 0.10 | 0.16 |
| Hover, largest file | 0.02 | 0.37 | n/c | n/c | 0.52 | 0.92 | 0.03 | 1.45 | n/c | n/c | 4.1 | 5.5 |
| Definition, largest file | 0.03 | 0.31 | n/c | n/c | 0.51 | 0.93 | 0.34 | 2.1 | n/c | n/c | 4.1 | 5.6 |
| References | 8.1 | 7.7 | n/c | n/c | 8.1 | 9.3 | 31 | 34 | n/c | n/c | 15 | 31 |
| Peak RSS, median | 349 | 332 | 485 | 430 | 317 | 334 | 322 | 284 | 289 | 278 | 200 | 218 |

| | fflib: TS | v0.3.2 | pre native | pre wasm | native | wasm | apex-recipes: TS | v0.3.2 | pre native | pre wasm | native | wasm |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Cold initialization, median | 15 | 12 | 11 | 33 | 6.2 | 18 | 37 | 25 | 39 | 68 | 29 | 42 |
| First edit-to-query | 1.5 | 1.5 | 0.98 | 3.0 | 0.73 | 2.8 | 1.8 | 1.8 | 0.56 | 3.1 | 0.49 | 3.0 |
| Structural edit-to-query | 0.72 | 0.56 | 1.5 | 3.1 | 0.62 | 1.0 | 0.39 | 0.36 | 6.7 | 9.3 | 0.35 | 0.58 |
| Definition | 0.11 | 0.11 | n/c | n/c | 0.20 | 0.30 | 0.03 | 0.04 | n/c | n/c | 0.08 | 0.13 |
| Hover, largest file | 0.03 | 0.26 | n/c | n/c | 0.25 | 0.43 | 0.01 | 0.07 | n/c | n/c | 0.12 | 0.21 |
| Peak RSS, median | 120 | 110 | 94 | 108 | 84 | 116 | 110 | 101 | 101 | 114 | 84 | 117 |

**The verdicts differ against v0.3.2.** v0.3.2 lexes the file for each question too, so in the largest file it is
nearer the Rust engine: against it NPSP native passes, and NebulaLogger native fails by 2.0x (definition) and 2.8x
(hover) instead of 12x and 131x. v0.3.2 indexes faster than the baseline, so against it **WebAssembly's cold
initialization fails** on fflib (17.7 vs 12.2 ms, 1.45x) and apex-recipes (42.0 vs 25.4 ms, 1.66x), which pass
against the baseline. WebAssembly's references on NPSP fail against v0.3.2 (9.3 vs 7.7 ms, 1.22x, interval
1.03–2.14). Completion, signature help and typed completion cannot be judged against v0.3.2.

The pre-consolidation engine on its default configuration fails the budgets on its own: NPSP took 10.5 s (native)
and 20.7 s (WebAssembly) to initialize, 22 and 43 times the baseline, and native peaked at 485 MiB, 1.39 times.

#### Memory growth

Soaks on fflib-apex-common and apex-recipes, TypeScript, native and WebAssembly: 200 cycles (4,000 iterations)
without a rescan, then 100 with one each. Then 400 and 200 cycles: twice on fflib (native and WebAssembly), once on
apex-recipes (native and WebAssembly) and once on fflib for TypeScript.

- **Without rescans, both builds fail.** On fflib the engine's own memory climbs by the rule in both 400-cycle runs,
  identically: native 1.72 to 2.70 MiB, WebAssembly 1.21 to 1.76 MiB, and WebAssembly's linear memory 3.9 to 4.6
  MiB. On apex-recipes the 400-cycle run climbs too (native 2.02 to 2.78 MiB, WebAssembly's linear memory 3.4 to 4.1
  MiB) but was not run twice. Every 200-cycle run grows at the same rate, 2.8 to 5.0 KiB a cycle, and stays under the
  rule's 0.5 MiB floor. The growth follows the names: a cycle types 40 names never seen before, about 125 bytes each,
  which the engine keeps until a rescan. Resident memory climbs with it, in steps (native 109 to 132 MiB over 400
  cycles).
- **With a rescan each cycle, both builds pass:** the engine's memory stays at its value after indexing (1.32 MiB
  native, 0.96 MiB WebAssembly on fflib), and resident memory levels off after two steps.
- **The TypeScript engine:** its heap stays level (12.8 MiB over 400 cycles on fflib). Its resident memory doubled
  in the first 50 cycles (105 to 243 MiB) and then climbed by the rule in the 400-cycle run, 242 to 251 MiB, with
  heap and external memory level. Resident memory alone does not tell a leak here; the engines' own counts do.

#### Query-heavy workloads

Informative. Three processes per engine; times in milliseconds, p95 and highest, and the total of the workload.

| | TS | native | wasm |
|---|---|---|---|
| NPSP, references to the 12 most common names: p95, total | 152, 647 | 124, 567 | 150, 704 |
| NPSP, 1,500 hovers in `ADDR_Addresses_TEST.cls`: p95 / highest, total | 0.04 / 0.19, 27 | 0.55 / 0.84, 763 | 0.94 / 1.3, 1,298 |
| NPSP, completion per keystroke: p95 / highest | 2.8 / 9.9 | 1.8 / 5.8 | 3.0 / 8.2 |
| NPSP, references while typing: p95 / highest | 6.6 / 8.2 | 4.0 / 7.5 | 7.0 / 7.9 |
| NPSP, references to `TDTM_Runnable.run` (7 found) | 17.6 | 16.1 | 21.9 |
| NebulaLogger, references to the 12 most common names: p95, total | 30, 148 | 18, 115 | 26, 163 |
| NebulaLogger, 1,500 hovers in `Logger_Tests.cls`: p95 / highest, total | 0.24 / 0.92, 205 | 4.4 / 5.3, 6,177 | 6.2 / 7.8, 8,653 |
| NebulaLogger, completion per keystroke: p95 / highest | 8.8 / 13.5 | 8.9 / 12.7 | 13.3 / 18.2 |
| NebulaLogger, references while typing: p95 / highest | 3.6 / 3.9 | 8.0 / 8.5 | 10.7 / 11.2 |
| NebulaLogger, references to `Id` while typing: p95 | 0.17 | 4.4 | 6.2 |
| NebulaLogger, hovers in `LogEntryEventBuilder_Tests.cls`: p95, total | 0.48, 643 | 1.4, 1,888 | 1.8, 2,587 |
| fflib, references to common names: p95 | 5.5 | 3.4 | 6.8 |
| fflib, 1,500 hovers in the largest file: p95, total | 0.04, 26 | 0.25, 352 | 0.43, 604 |
| apex-recipes, 1,500 hovers in the largest file: p95, total | 0.02, 12 | 0.14, 176 | 0.22, 305 |

- **References to common names:** native is faster than the baseline on every corpus, and WebAssembly within 10%
  except on fflib (1.23x). The slowest single question is NPSP's `get`, written 5,240 times: 152 ms on the baseline, 120 native,
  150 WebAssembly.
- **A burst over one file:** the Rust engine costs the same at every place, as each question lexes the whole file.
  1,500 hovers in NebulaLogger's largest file take 6.2 s native and 8.7 s WebAssembly, against 0.2 s.
- **Typing:** completion per keystroke is within 1.5 times the baseline everywhere, with no question over 19 ms.
  References while typing in NebulaLogger's largest file are 2.2 (native) and 3.0 (WebAssembly) times the baseline.
- **References to `Id` and `name`:** none of the engines finds any (they are the platform's type and a field name);
  the Rust engine still takes 4.3 to 6.5 ms to say so in `Logger_Tests.cls`, the baseline 0.02 to 0.3 ms.

#### The cause of the failures

Every warm-query failure is the cost of reading the file again for each question. A profile of hovers in
`Logger_Tests.cls` (native, `sample`, 3 s) puts most of the main thread in three places:

- a full parse (`syntax::sink::drive` with the tree builder, the syntax lexer, the parser): `query_place` in
  `semantic_db/questions.rs` opens a `Document` of the whole text whenever the word `select` appears anywhere in it,
  to ask whether the offset is inside a query;
- lexing the file again for the resolver (`lexer::tokenize`, `Resolver::new`, `Source::new`);
- converting the 682 KB string for the call (`String::Utf8Length` and UTF-8 encoding in V8).

The same text with `select` spelled otherwise answers in 3.0 ms instead of 5.8 (WebAssembly) and 2.4 instead of 4.1
(native). The smallest fix to try first: in `query_place`, look for `select` only between the offset and the nearest
`[` before it, as `soql_place` does with `has_select_before`, so a file with a query elsewhere is not parsed. Then
reuse the lexed source of a file between questions while its text is unchanged, which the open-document store
already holds.

The memory growth without rescans is the engine's interned names: names that no file mentions any more are not
freed. The smallest fix to try: drop such names when a file's update leaves them unused, or rebuild the table once
most of it is unused.

#### Limits of this evidence

- One machine, one operating system, one Node version. Resident memory on macOS includes pages the allocator has
  freed but not returned.
- Other agents shared the machine. A lock kept their measurements and editor tests out, not their other work; load
  averages were 2.5 to 7 on 18 cores.
- The workloads are a plan per corpus, not recorded editor sessions. The edit and the questions sit in one method of
  the largest file; other files and kinds of edits may behave otherwise.
- p95 of 30 to 40 first edits rests on the two highest samples. Borderline results were repeated, as shown.
- Soaks ran on two small corpora; NPSP and NebulaLogger were not soaked. The rule's floor decides small trends: a
  200-cycle run did not flag the growth that a 400-cycle run did.
- Before the consolidation the engine answered fewer questions, so its warm-query times were not compared.

### Results of 2026-12-22, after the two fixes

The same machine, method and plans as the results of 2026-12-21, on da1ccdb: questions about an open document are
answered from the document store (bd71631, 4227730), names and type slots no file holds are freed (b9387bf), and an
unterminated literal in `Label.get` no longer panics (da1ccdb). 10 sessions and 30 starts per engine; NPSP and
apex-recipes were repeated (10 sessions and 5 starts; 4 sessions and 60 starts) because two rows were near their
limits, and the verdicts pool every sample taken on da1ccdb.

**Every timing and peak-memory budget passes, on all four corpora, native and WebAssembly** (248 rows). The cells
show the binding measure closest to its limit.

| Corpus | Build | Cold init | Warm p95, largest file | Edit-to-query p95 | Peak RSS |
|---|---|---|---|---|---|
| NPSP | native | 345 vs 474, 0.73 | hover 0.033 vs 0.019 (limit 0.52); was 0.55 | structural 1.21 vs 2.19, 0.56 | 336 vs 350, 0.96 |
| NPSP | wasm | 444 vs 474, 0.94 | hover 0.059 (limit 0.52); was 0.91 to 0.99 | first 4.53 vs 4.33, 1.05 | 361 vs 349, 1.03 (was 334) |
| NebulaLogger | native | 122 vs 152, 0.80 | completion 0.37 vs 0.85 (limit 1.35); hover was 3.9 | structural 6.1 vs 7.5, 0.81 | 239 vs 334, 0.72 |
| NebulaLogger | wasm | 152 vs 152, 1.00 | completion 0.86 (limit 1.35); hover 0.30, was 5.4 | typed completion 10.0 vs 8.4, 1.19 | 248 vs 334, 0.74 |
| fflib-apex-common | native | 6.2 vs 15.1, 0.41 | hover 0.061 (limit 0.53) | structural 0.50 vs 0.60, 0.84 | 84 vs 119, 0.70 |
| fflib-apex-common | wasm | 17.9 vs 15.1, 1.18 | hover 0.086 (limit 0.53) | first 2.61 vs 1.42, 1.84 | 114 vs 119, 0.95 |
| apex-recipes | native | 29 vs 39, 0.76 | completion 0.024 (limit 0.55) | structural 0.29 vs 0.41, 0.71 | 84 vs 112, 0.75 |
| apex-recipes | wasm | index only p95 48.6 vs 42.1, 1.15 (interval 1.02–1.62) | hover 0.027 (limit 0.51) | first 3.24 vs 1.93, 1.68 | 118 vs 112, 1.06 |

- **The closest margins** are WebAssembly's: cold initialization on apex-recipes (p95 of 90 starts, 1.15; single
  runs of 40 starts gave 1.10 to 1.39, as isolated starts of 60 to 67 ms fall on either engine) and on fflib
  (median 1.18), and the first edit on fflib (1.84 of 2.0).
- **References asked the first time on NPSP** are bimodal: of 48 questions per session, most take about 2 ms and a
  few common names 120 to 150 ms, so the p95 of 480 samples falls between the two groups and moves with small
  changes. Single runs gave 0.94 to 1.21 for WebAssembly; pooled, 1.11. One earlier session, slowed throughout by
  about eight times, gave 4.4; it is not counted here.
- **Edits did not get slower.** Edit-to-query improved or held on every corpus against 7eb900e (native NebulaLogger
  structural 6.1 against 8.7 ms, WebAssembly 8.8 against 12.8).
- **Peak memory rose on the two large corpora**, as each open document now keeps its tokens: NebulaLogger 239
  against 202 MiB at 7eb900e native and 248 against 215 WebAssembly; NPSP 336 against 317 and 361 against 334. It
  stays within budget (0.72 to 1.03 times the baseline). fflib and apex-recipes did not change.

**Against v0.3.2** (its recording of 2026-12-21): the largest file now answers in 0.09 to 0.12 times v0.3.2's time
native and 0.16 to 0.22 times on WebAssembly (NebulaLogger hover 0.13 and 0.29 against 1.45 ms). WebAssembly's cold
initialization still fails against v0.3.2 on fflib (1.47) and apex-recipes (1.67), as on 2026-12-21; the TypeScript
engine that set the budgets is itself 1.25 and 1.52 times v0.3.2 there. WebAssembly's references on NPSP pass
against v0.3.2 pooled (1.04 answered, 1.11 first asked). Completion and signature help cannot be compared.

#### Memory growth after the fix

Soaks on the fflib and apex-recipes plans: 400 cycles twice on fflib, once on apex-recipes, and 800 on fflib.

- **The engine's own memory no longer grows.** Over 400 cycles on fflib it ends where it starts: native 1.39 MiB
  (was 1.72 to 2.70), WebAssembly 1.00 (was 1.21 to 1.76), WebAssembly's linear memory 3.6 to 3.75 (was 3.9 to
  4.6). Over 800 cycles: 1.38 and 1.00 MiB throughout. The JavaScript heap and external memory are level too.
- **Resident memory takes one step and then stays level.** In each fflib run it rises once by about 11 MiB, at the
  same cycle in both 400-cycle runs (317 to 318) and at cycle 258 in the 800-cycle run, then holds: 130.2 to 131.5
  MiB native and 147.2 to 148.3 MiB WebAssembly over the last 540 cycles. By the rule as written, the two 400-cycle
  fflib runs fail on resident memory, because the step falls in their last third; the 800-cycle run and the
  apex-recipes run pass every metric. Every other metric passes in every run.

#### Query-heavy workloads after the fix

Informative; three processes per engine, as before. p95 in milliseconds, then the total of the workload.

| | TS | native | wasm |
|---|---|---|---|
| NebulaLogger, 1,500 hovers in `Logger_Tests.cls`: p95, total | 0.23, 202 | 0.67, 755 (was 4.4, 6,177) | 0.85, 1,024 (was 6.2, 8,653) |
| NebulaLogger, hovers in `LogEntryEventBuilder_Tests.cls`: p95, total | 0.46, 623 | 1.5, 1,662 | 2.0, 2,150 |
| NebulaLogger, references to `Id` while typing: p95 | 0.17 | 0.69 (was 4.4) | 0.96 (was 6.2) |
| NebulaLogger, completion per keystroke: p95 / highest | 8.5 / 13.6 | 6.3 / 10.5 | 9.9 / 16.0 |
| NPSP, 1,500 hovers in `ADDR_Addresses_TEST.cls`: p95, total | 0.04, 28 | 0.09, 98 (was 0.55, 763) | 0.11, 133 (was 0.94, 1,298) |
| NPSP, references to the 12 most common names: p95, total | 149, 649 | 124, 566 | 153, 711 |
| fflib, 1,500 hovers in the largest file: p95, total | 0.04, 24 | 0.06, 70 (was 0.25, 352) | 0.08, 100 (was 0.43, 604) |
| apex-recipes, 1,500 hovers in the largest file: p95, total | 0.02, 13 | 0.02, 30 (was 0.14, 176) | 0.04, 46 (was 0.22, 305) |

A burst over one file is still about three to five times the TypeScript engine's total, but each question is now
under a millisecond; what remains per question is reading the place in the file and the answer's crossing.

### Results of 2026-12-22, after the consolidation

The same machine, method and plans, on e5c5a6b: engine panics contained, open documents freed on dispose, and Apex
answers in key order whatever the edit history (#258). 10 sessions and 30 starts per engine, and the rows near their
limits again with 30 sessions and 90 starts.

- **Every timing and peak-memory budget passes but one, which sits at its limit:** WebAssembly's cold
  initialization on fflib, 1.20 (intervals 1.19–1.21 and 1.20–1.21 in two runs of 90 starts, one passing and one
  failing by about 0.1 ms; 1.20, 1.16–1.25, in the 30-start run). On 25628aa it was 1.18. Measured in one session
  against 25628aa, 18.4 against 18.0 ms: the ordered map of types that makes answers deterministic costs about 0.4 ms
  there, of which indexing alone is about 0.17 ms. Native is 0.41. The owner accepted this result on 2026-12-22,
  for its cause; the budget is unchanged.
- **References asked the first time on apex-recipes,** WebAssembly, gave 1.39 (1.17–1.60) in one 10-session run and
  0.99 (0.96–1.01) with 30 sessions, as on earlier commits (0.96 to 1.02): a noisy row, not a change.
- Answers are identical to 25628aa's on every corpus.

## Heavy reference searches

`scripts/reference-benchmark.mjs` times Find All References where a search has
the most to read: a field and a method written many times in a generated
workspace with small and large files, and NPSP's five method names and five
custom fields written in the most Apex files. Run it for any change to how a
search reads files or queries:

```sh
node scripts/reference-benchmark.mjs --checkout <before> --out before.json
node scripts/reference-benchmark.mjs --checkout <after> --out after.json
node scripts/reference-benchmark.mjs --compare before.json after.json
```

It needs both checkouts built and the pinned NPSP that `pnpm baseline:compare`
clones. `--compare` fails when an answer differs, so a change that only speeds a
search up must leave it passing. It has no budget; time the builds alternately
on an idle machine.

### Young generation and resident memory, 2026-12-27

Apple M5 Pro, macOS, Node 24. 240 cycles without a rescan, then 120 with one each, on apex-recipes and
fflib-apex-common, native and WebAssembly, at 5311d358 and 46836a93.

- **As the extension runs the server:** every memory row of both builds passes. The young generation stays at 8 MiB
  and resident memory rises by at most 7 MiB, for example native on apex-recipes from 83 to 88 MiB, then 90 to 95
  with rescans.
- **Under default flags:** seven resident-memory rows fail, spread over both commits. Every step in resident memory
  comes with a doubling of the young generation (8 to 16, 32, 64 and at most 128 MiB), while the heap, external memory
  and the engine's memory stay level. Which commit fails depends on where its steps land: 46836a93 allocates less and
  so grows the young generation later, and at 60 cycles 5311d358 passed where 46836a93 failed. Once a run's young
  generation is at its size, resident memory is level.
- **Speed and memory budgets on 46836a93 as the extension runs the server,** 10 sessions and 30 starts per engine:
  every row passes but WebAssembly's cold initialization on fflib, 18.1 against 14.8 ms, 1.22 (1.21–1.23), limit 1.2.
  Default flags gave the same row, 18.0 against 15.0 ms.

### WebAssembly's cold initialization on fflib, 2026-12-27

This is the row accepted at 1.20 on 2026-12-22. In one session of 150 fresh processes each, loading and indexing took
18.33 ms on e5c5a6b, the commit accepted then, 18.61 ms on 46836a93, and 15.05 ms in the TypeScript engine. The
WebAssembly module grew from 926 kB to 1.1 MB between them. None of these closes the gap: compiling eagerly moves
about 4 ms from indexing into loading without lowering the sum; dropping the name section changes nothing; building
for size (`opt-level = "s"`) saves 0.3 ms and was not measured warm. The row fails, and the limit is unchanged.
