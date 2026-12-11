# Verification

Verify against the real artifact before saying something works, and say
exactly what was checked.

## Choosing checks

- Start narrow: the formatter and linter on changed files, type checking of the
  affected package, its unit tests.
- Widen only with a reason: a build when packaging or exports may change,
  integration tests when behaviour crosses a process or editor boundary.
- Prefer the repository's own scripts and test infrastructure to ad hoc
  commands.
- Run an expensive suite once, deliberately. Re-run it only after a change that
  could affect its result.
- Type-check tests too when the package's config excludes them.
- In Rust: `cargo fmt`, `clippy` with warnings denied for every target the
  crate builds for (WebAssembly included), and `cargo test`; benchmarks only
  for a performance claim. The repository's CI file names the exact flags.
- A change to a binding, or to what crosses it, runs the conformance tests
  through every build, not only the Rust tests.

## Preserving behaviour

- Existing assertions are a specification. Do not weaken, delete or rewrite
  expected values to fit an implementation. Changing test call sites for a
  renamed API is fine; say so.
- Add a focused regression test when a refactor touches behaviour no existing
  test covers.
- For structural refactors, compare old and new behaviour on the same inputs
  where practical: build the previous commit's code in a scratch location, drive
  both through the same session and diff normalised outputs. Mask only values
  that are random by design, and confirm the probes return real answers, not
  empty ones.
- Check guarantees directly: if the code must never write to a workspace, list
  the workspace before and after.

### A behavioural baseline

For a refactor of code with many inputs and few tests per case, such as a
parser, an index or a resolver, record what it answers and compare recordings.

- Use real inputs, pinned to exact versions, plus small hand-made ones for
  paths the real ones never reach.
- Record answers per input, and compare record by record, so a difference
  names the input that changed.
- Prove the baseline can fail: record the same build twice and get identical
  output, then make a small deliberate change and see it detected.
- Check that the probes return real answers. A recording of empty results
  agrees with everything.
- Record what the result depends on: the runtime version, a hash of the build,
  the input versions.

### Differential and property tests

Where a second implementation exists, compare answers with it; where an
algorithm has an invariant, test the invariant on generated input. Both are
covered in [language tooling](language-tooling.md#differential-testing-and-fuzzing)
and [incremental computation](incremental.md#incremental-equals-fresh).

### Build outputs

Some compilers do not delete outputs of modules that were moved or deleted,
and module resolution may still prefer them: `./name.js` before
`./name/index.js`. After moving or deleting modules, clean the output
folder before building, testing or measuring.

## Platforms, lifecycle and artifacts

Native code can pass every test and still fail on another platform, at exit,
or in the package a user installs.

- A change to native code, threads or packaging is checked on every
  operating system CI runs, not only locally. Say which ones ran.
- Test teardown as well as use: objects disposed, collected and left to the
  environment's end, in processes and in worker threads. A crash after the
  last test passed is a failure.
- A check that races the operating system (counting threads, timing
  cleanup) is not a regression test; it will fail on a correct build.
- Test the packaged artifact where it runs: its contents, then installed.
  See [native integration](native-integration.md#verifying-artifacts).

## Isolation

- Run editor and integration tests only through isolated infrastructure: a
  fresh profile, fresh extensions and a copy of the test workspace. Never use
  the human's own editor profile or extensions.
- Copy fixtures before mutating them. Keep scratch scripts and outputs out of
  the repository.

## Reporting results

- List each check with its outcome: "22/22 tests pass", "lint clean",
  "build succeeds".
- Take counts and timings from the tool's output. Do not add them up by hand
  in a report; if a total matters, have the tool print it.
- Say what was not run and why.
- Separate verified behaviour ("the old and new transcripts are identical"),
  reported behaviour ("the docs say symlinks are supported") and assumptions.
- Never claim performance or correctness beyond what the checks show.
