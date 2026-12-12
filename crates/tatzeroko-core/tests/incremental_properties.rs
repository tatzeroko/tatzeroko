//! Incremental reparsing gives exactly the tree a full parse gives, for any
//! edit: block-local ones and those that fall back to a full parse alike.

use proptest::prelude::*;
use tatzeroko_core::syntax::incremental::{Reparse, edit};
use tatzeroko_core::syntax::{Document, Tree, parse_tree};

const BASE: &str = "/** Doc. */\npublic class C {\n    Integer f = 1;\n    void a(Integer p) {\n        if (p > 0) { f += p; }\n        List<String> xs = new List<String>{ 'a', 'é' };\n        for (String x : xs) { System.debug(x); }\n    }\n    String b() { return [SELECT Id FROM Account LIMIT 1].Id; }\n}\n";

fn same_tree(a: &Tree, b: &Tree) -> bool {
    a.tok_kind == b.tok_kind
        && a.tok_start == b.tok_start
        && a.node_kind == b.node_kind
        && a.node_parent == b.node_parent
        && a.node_end == b.node_end
        && a.node_first_tok == b.node_first_tok
        && a.node_tok_end == b.node_tok_end
}

/// An edit as a byte range of the current text, on character boundaries, and an insertion.
fn edits() -> impl Strategy<Value = Vec<(usize, usize, String)>> {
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
        "Integer y = 2;",
        "é",
        "\n",
        "if (a) {",
        "@",
        // Words and operators unclosed argument lists look ahead at.
        "do",
        "do {",
        ">",
        ">=",
        "x >= 1",
        "use(",
    ]);
    prop::collection::vec(
        (any::<usize>(), 0usize..6, insert.prop_map(str::to_string)),
        1..12,
    )
}

fn floor_char(text: &str, at: usize) -> usize {
    let mut at = at.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

proptest! {
    #[test]
    fn an_edited_document_equals_a_fresh_parse(steps in edits()) {
        let mut doc = Document::open(BASE.to_string());
        let mut local = 0;
        for (seed, length, insert) in steps {
            let start = floor_char(&doc.text, seed % (doc.text.len() + 1));
            let end = floor_char(&doc.text, start + length);
            if edit(&mut doc, start as u32, end as u32, &insert) != Reparse::Full {
                local += 1;
            }
            let fresh = parse_tree(&doc.text);
            prop_assert!(same_tree(&doc.tree, &fresh), "after {local} local reparses: {:?}", doc.text);
            prop_assert_eq!(doc.tree.rebuild(&doc.text), doc.text.clone());
        }
    }
}

/// Found by fuzzing: a block parsed alone counts its nesting from 0, so near
/// the parser's limit it read deep blocks that a full parse reads flat.
#[test]
fn an_edit_in_deeply_nested_blocks_equals_a_fresh_parse() {
    for depth in [100, 127, 128, 129, 200, 255, 256, 300] {
        let text = format!(
            "class C {{ void m() {}x;{} }}",
            "{".repeat(depth),
            "}".repeat(depth)
        );
        let at = u32::try_from(text.find('x').unwrap()).unwrap();
        let mut doc = Document::open(text);
        edit(&mut doc, at, at + 1, "y");
        let fresh = parse_tree(&doc.text);
        assert!(same_tree(&doc.tree, &fresh), "{depth} blocks deep");
    }
}
