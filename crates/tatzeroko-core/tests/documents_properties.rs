//! An open document changed as an editor changes it stays exactly what the
//! editor holds: its text, the tree a fresh parse gives, and the facts a
//! fresh extraction gives.

use proptest::prelude::*;
use tatzeroko_core::documents::{Change, ChangeError, Documents};
use tatzeroko_core::facts;
use tatzeroko_core::semantic_db::document_symbols;

const BASE: &str = "/** Doc. */\r\npublic class C {\r\n    Integer f = 1;\n    void a(Integer p) {\n        if (p > 0) { f += p; }\r        String s = '😀é';\n    }\n    String b() { return [SELECT Id FROM Account LIMIT 1].Id; }\n}\n";

fn splits_a_pair(units: &[u16], offset: usize) -> bool {
    offset > 0
        && offset < units.len()
        && (0xD800..0xDC00).contains(&units[offset - 1])
        && (0xDC00..0xE000).contains(&units[offset])
}

fn steps() -> impl Strategy<Value = Vec<(u32, u32, String)>> {
    let insert = prop::sample::select(vec![
        "",
        "x",
        " ",
        ";",
        "{",
        "}",
        "(",
        ")",
        "'",
        "/*",
        "*/",
        "\n",
        "\r\n",
        "\r",
        "😀",
        "é",
        "Integer y = 2;",
        "if (a) {",
        "@",
        "void m() {}",
    ]);
    prop::collection::vec(
        (0u32..200, 0u32..24, insert.prop_map(str::to_string)),
        1..16,
    )
}

proptest! {
    #[test]
    fn a_changed_document_is_its_text_parsed_afresh(steps in steps()) {
        let mut documents = Documents::new(true);
        documents.open("C.cls", 0, BASE.to_string());
        let mut units: Vec<u16> = BASE.encode_utf16().collect();
        for (version, (start, length, insert)) in (1..).zip(steps) {
            let end = start + length;
            let result = documents.change("C.cls", version, &[Change { range: Some((start, end)), text: &insert }]);
            let (start, end) = (start as usize, end as usize);
            if end > units.len() {
                prop_assert_eq!(result, Err(ChangeError::OutOfRange));
                return Ok(());
            }
            if splits_a_pair(&units, start) || splits_a_pair(&units, end) {
                prop_assert_eq!(result, Err(ChangeError::InsideCharacter));
                return Ok(());
            }
            prop_assert_eq!(result.unwrap().mismatches, 0);

            units.splice(start..end, insert.encode_utf16());
            let text = String::from_utf16(&units).unwrap();
            prop_assert_eq!(documents.text("C.cls"), Some(text.as_str()));
            prop_assert_eq!(documents.facts("C.cls"), Some(&facts::extract(&text)));
        }
    }
}

proptest! {
    /// As an editor edits without the store's verification: the kept facts,
    /// declaration ranges included, and the outline read from them are those
    /// of the text read afresh.
    #[test]
    fn an_edited_document_outlines_as_its_text(steps in steps()) {
        let mut documents = Documents::new(false);
        documents.open("C.cls", 0, BASE.to_string());
        let mut units: Vec<u16> = BASE.encode_utf16().collect();
        for (version, (start, length, insert)) in (1..).zip(steps) {
            let end = start + length;
            let (from, to) = (start as usize, end as usize);
            if to > units.len() || splits_a_pair(&units, from) || splits_a_pair(&units, to) {
                return Ok(());
            }
            documents
                .change("C.cls", version, &[Change { range: Some((start, end)), text: &insert }])
                .unwrap();
            units.splice(from..to, insert.encode_utf16());
            let text = String::from_utf16(&units).unwrap();
            prop_assert_eq!(documents.facts("C.cls"), Some(&facts::extract(&text)));
            let generation = documents.generation("C.cls").unwrap();
            let kept = documents
                .question_text("C.cls", generation, units.len() as u32)
                .unwrap();
            prop_assert_eq!(document_symbols(kept), document_symbols(text.as_str()));
        }
    }
}

#[test]
fn repairing_an_incomplete_method_keeps_fresh_facts() {
    let mut documents = Documents::new(true);
    let source = "class C { void broken() { if (ready { work(); }";
    documents.open("C.cls", 0, source.to_string());

    let result = documents
        .change(
            "C.cls",
            1,
            &[Change {
                range: Some((
                    source.encode_utf16().count() as u32,
                    source.encode_utf16().count() as u32,
                )),
                text: " }",
            }],
        )
        .unwrap();

    let text = format!("{source} }}");
    assert_eq!(result.mismatches, 0);
    assert_eq!(documents.text("C.cls"), Some(text.as_str()));
    assert_eq!(documents.facts("C.cls"), Some(&facts::extract(&text)));
}
