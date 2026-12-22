# Language tooling

Lexers, parsers, syntax trees and the semantic models built on them. Their
inputs are mostly unfinished code, and their output is trusted by people
navigating it, so a confident wrong answer costs more than a missing one.

## Lossless syntax

**Decided** (decision 8): the Rust syntax tree is lossless. Every byte of the
text belongs to exactly one token, trivia included, and the tree rebuilds the
text exactly.

- Keep it so. A token kind for something the lexer skips (whitespace,
  comments, a stray character) costs a few bytes and makes rebuilding,
  doc comments, formatting and incremental splicing possible.
- Syntax kinds are one explicit enum shared by tokens and nodes, including an
  `ERROR` kind.
- Spans are token indexes in the tree; byte offsets live in the token array
  only. See [rust](rust.md#allocation-and-compact-data) for the layout.
- Rebuilding the text from the tree is a property test, and a fuzz check.

## Error recovery

A parser over editor text never fails. It returns a tree with errors and
keeps as much of the surrounding structure as the text supports.

- **Contain the damage.** A token that fits nowhere becomes an `ERROR` node
  and parsing continues. Nesting beyond a fixed limit is read flat rather
  than recursing further.
- **Resume where the code resumes.** An unclosed construct ends at the
  points the surrounding language makes certain: `{`, the start of a member,
  a statement keyword that cannot continue the construct. Reserved words are
  strong anchors: no type is named `try`, so `new` followed by `try` is an
  error, not a type.
- **Shared words stay shared.** Where an embedded language (a query) and the
  host language share a word, that word cannot end the embedded construct.
- **Keep recovery local.** Recovery that looks past a block boundary makes a
  block parse differently alone and in place, which breaks incremental
  reparsing. Lookahead in recovery stops at `{`.
- **Score recovery against the intact file.** Damage a correct file
  (truncate it, insert a brace, remove a statement) and compare the answers
  with the undamaged file's: real declarations lost, declarations invented.
  An invented declaration is worse than a lost one.
- **Measured** (decision 8, #214, #220; *checkpoint only*): on damaged
  corpus files, Rust's recovery lost far fewer real declarations than core's.
  An editing study that retyped code a character at a time still found
  states where only Rust broke an answer, all from unclosed constructs (a
  query missing `]`, `new Map<String,` before `try`, an unclosed argument
  list), and one gave a wrong answer rather than none. #214 and #220 fixed
  them, each with a syntax test that fails without the fix.

## Semantic models over incomplete code

- **Never guess.** Where the text does not decide an answer, give none. An
  answer carries how certain it is, and code that cannot be certain says so
  rather than choosing the likely candidate.
- **Names as written, positions exact.** Facts keep declared names as the
  source spells them, with offsets that point at them; interning happens in
  one place, after extraction.
- **Unfinished code is local.** Typing inside one member should not change
  answers outside it. Measure that: answers outside the edited region, at
  each intermediate state, against the finished text's answers.
- **What is offered must exist.** A completion item or definition must name
  something that is declared, in source or metadata; check one-sided items
  against every declaration in the inputs.
- Readers that rebuild structure from tokens for one request (the enclosing
  body, query boundaries, locals) must recover as the parser does, or the two
  disagree on the same text. A gap in a shared reader affects every backend
  that uses it.

## Unicode and positions

- **Decided** (decision 8): offsets are UTF-16 code units at every boundary,
  as JavaScript and LSP count them. Inside Rust, offsets are UTF-8 bytes,
  converted through a map that is empty for ASCII text.
- Never split a surrogate pair. A range that starts or ends inside one is
  refused, not rounded.
- A lexer that must match JavaScript token for token reads UTF-16, so lone
  surrogates become tokens just as `charCodeAt` sees them.
- Lines end at `\n`, `\r\n` and `\r` by the protocol, but count lines the way
  the consumer counts them, and in one place. An editor-side line index
  updated incrementally can disagree with a fresh count after an edit joins
  `\r` and `\n`; take positions through the same index the caller uses.
- Test with CRLF, astral characters, a lone surrogate, an empty text, a text
  ending inside a comment or string, and the last offset of the text.

## Differential testing and fuzzing

**Decided** (decisions 7, 8 and 9): differential harnesses are a
precondition of any port. Until a subsystem passes decision 9's reliability
gates, its TypeScript implementation is the reference for well-formed code,
and Rust answers nothing in editors without an explicit setting. Afterwards
the recorded conformance inputs remain as Rust's regression tests, as they
do for Apex, whose TypeScript engine is removed.

- **Measured** (decision 7, *checkpoint only*): every defect found on either
  side during the experiments was a logic error, and each was found by
  comparing two implementations, not prevented by either language.
- **Layers of comparison:** recorded conformance inputs in `cargo test`;
  both bindings against the recorded answers and each other on those inputs
  and on generated text; native against WebAssembly on every corpus file
  (`test:corpora`, in CI); the behavioural baseline over the whole server
  ([verification](verification.md#a-behavioural-baseline)).
- **Conform to correct behaviour, not to defects.** A difference that fixes
  a reference defect is allowed with evidence (the input, both answers, why
  the new one is right, and a test) and is recorded as expected, never
  hidden.
- **Damaged code has no reference.** The implementations recover
  differently, and neither is assumed right: compare both with the intact
  file, and compare the two bindings with each other.
- **Edge cases beat volume.** A small recorded case caught a defect that every
  corpus file missed. Add one for every defect fixed.
- **Fuzzing** runs on a schedule, separately from the build, over the lexers,
  facts and reparsing, seeded from the conformance inputs. Fuzz the
  properties, not only the absence of panics: deterministic output, the tree
  rebuilds the text, incremental equals fresh. Every finding becomes a
  regression test (#211 came from fuzzing).
- Incremental code is tested against fresh computation after every change:
  see [incremental computation](incremental.md#incremental-equals-fresh).
