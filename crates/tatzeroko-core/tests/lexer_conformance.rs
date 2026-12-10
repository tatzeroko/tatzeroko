//! The Rust lexer against what core's TypeScript lexer recorded for each
//! input in `packages/native/conformance/apex` (see `record-conformance.mjs`).

use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use tatzeroko_core::lexer::tokenize_str;

/// The tokens in the recorded format: `kind start end`, then `doc next start end`.
fn describe(text: &str) -> String {
    let tokens = tokenize_str(text);
    let mut out = String::new();
    for i in 0..tokens.len() {
        writeln!(
            out,
            "{} {} {}",
            tokens.kind[i], tokens.start[i], tokens.end[i]
        )
        .unwrap();
    }
    for doc in tokens.docs.chunks(3) {
        writeln!(out, "doc {} {} {}", doc[0], doc[1], doc[2]).unwrap();
    }
    out
}

#[test]
fn matches_the_typescript_lexer_on_every_recorded_input() {
    let folder =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/native/conformance/apex");
    let mut compared = 0;
    for entry in fs::read_dir(&folder).unwrap() {
        let path = entry.unwrap().path();
        if path
            .extension()
            .is_some_and(|extension| extension == "tokens" || extension == "facts")
        {
            continue;
        }
        let recorded = fs::read_to_string(format!("{}.tokens", path.display()))
            .unwrap_or_else(|_| panic!("{} has no recording", path.display()));
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(describe(&text), recorded, "{}", path.display());
        compared += 1;
    }
    assert!(
        compared >= 5,
        "only {compared} inputs in {}",
        folder.display()
    );
}
