//! Rust facts against what core's `extractApexFacts` recorded for each input
//! in `packages/native/conformance/apex` (see `record-conformance.mjs`, whose
//! `factsLines` writes the same format).

use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use tatzeroko_core::facts::{self, Annotation};

/// A string as `JSON.stringify` writes it.
fn json_string(text: &str) -> String {
    let mut out = String::from("\"");
    for character in text.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            control if u32::from(control) < 0x20 => {
                write!(out, "\\u{:04x}", u32::from(control)).unwrap();
            }
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

fn annotations(list: &[Annotation]) -> String {
    list.iter()
        .map(|annotation| format!("{}({})", annotation.name, json_string(&annotation.args)))
        .collect::<Vec<_>>()
        .join(",")
}

fn lines(text: &str) -> String {
    let extracted = facts::extract(text);
    let mut out = String::new();
    for t in &extracted.types {
        let kind = t.kind.as_str();
        writeln!(
            out,
            "type|{kind}|{}|{}|{}|{}|{}|{}|{}",
            t.name,
            t.outer.as_deref().unwrap_or("-"),
            t.offset,
            t.end,
            t.modifiers.join(","),
            annotations(&t.annotations),
            t.super_types.join(","),
        )
        .unwrap();
        for m in &t.members {
            let kind = m.kind.as_str();
            let doc = m
                .doc
                .map_or_else(|| "-".to_string(), |(start, end)| format!("{start}-{end}"));
            let params: Vec<String> = m
                .params
                .iter()
                .map(|p| format!("{} {}", p.type_name, p.name))
                .collect();
            writeln!(
                out,
                "member|{kind}|{}|{}|{}|{doc}|{}|{}|{}",
                m.name,
                m.type_name,
                m.offset,
                m.modifiers.join(","),
                annotations(&m.annotations),
                params.join(","),
            )
            .unwrap();
        }
    }
    writeln!(out, "ids|{}", extracted.identifiers.join(" ")).unwrap();
    out
}

#[test]
fn matches_core_facts_on_every_recorded_input() {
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
        let recorded = fs::read_to_string(format!("{}.facts", path.display()))
            .unwrap_or_else(|_| panic!("{} has no recording", path.display()));
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(lines(&text), recorded, "{}", path.display());
        compared += 1;
    }
    assert!(
        compared >= 7,
        "only {compared} inputs in {}",
        folder.display()
    );
}
