# Comparing builds

Two kinds of comparison, and they answer different questions:

- **Answers:** does a change alter what core answers? `pnpm baseline:compare` answers this exactly, record by
  record. It is the check for any core change meant to preserve behaviour, and for changes meant to alter answers,
  to list what they alter.
- **Speed and memory:** `node scripts/core-baseline.mjs time` reports a median per phase. Timings vary between runs
  and machines; they never decide whether answers are right.

## Comparing answers

```sh
pnpm baseline:compare                          # main against the working tree
pnpm baseline:compare --base @tatzeroko/language-server@0.3.1   # a release as the base
pnpm baseline:compare --expect "typings,source map"
pnpm baseline:compare --full                   # record answers in full, not hashed
```

It builds the base revision in a temporary worktree outside the repository and removes it afterwards. It builds the
working tree in place, uncommitted changes included. It records both with `scripts/core-baseline.mjs record` on the
same corpora, then compares them:

- the fixture of the VS Code extension;
- pinned public projects (NPSP, NebulaLogger, apex-recipes, fflib-apex-common, lwc-recipes);
- a small in-memory set of SObject describe files.

The public projects are cloned into `.corpora` on first use (ignored by git), or into the folder `--corpora` names.
Nothing is written into them.

### When to run it

- **Every change to `packages/core`.** A refactor or performance change must show `same` everywhere.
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
- Apex: `facts`, `index facts`, `resolve`, `member accesses`, `types in`, `definitions`,
  `definitions after removing Account`, `apex hover`, `references`;
- components and metadata: `lwc`, `lwc entry`, `links`, `link uses`, `component uses`, `named`, `module at`;
- templates: `template hover`, `template completion`;
- declarations: `typings`, `source map`;
- half-typed source: `truncated facts`, `truncated resolve`, `truncated member accesses`, `truncated definitions`,
  `truncated template completion`;
- updates: `incremental`, `incremental other`, `update`.

## Measuring speed and memory

- **Builds and machine:** build both revisions in separate worktrees outside the workspace. Run them alternately on
  the same idle machine and Node version, with a warm file cache.
- **Rounds:** discard the first, cold round. NebulaLogger's load measured 883 ms cold and 212 ms warm. Run at least
  two more rounds per build.
- **Reporting:** report ranges, not single numbers, with the public project measured. A difference smaller than the
  spread between rounds is noise.
- **Hot paths:** a change to a hot loop in core can change the generated code. Measure it before and after, and keep
  or revert it on the measurement.

`node scripts/core-baseline.mjs time <core dist/index.js> <runs> [corpora]` reports the median of each phase:
loading, Apex facts, resolving every identifier, typings and sampled references. Per-request latency, incremental
updates, memory and the TypeScript 7 overlay are not covered yet (#67).
