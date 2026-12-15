use super::{Change, ChangeError, Changed, Documents};
use crate::facts;

const FILE: &str = "C.cls";

fn edit(start: u32, end: u32, text: &str) -> Change<'_> {
    Change {
        range: Some((start, end)),
        text,
    }
}

fn opened(text: &str) -> Documents {
    let mut documents = Documents::new(true);
    documents.open(FILE, 1, text.to_string());
    documents
}

fn change(documents: &mut Documents, version: i32, changes: &[Change<'_>]) -> Changed {
    let outcome = documents.change(FILE, version, changes).unwrap();
    assert_eq!(outcome.mismatches, 0);
    outcome
}

#[test]
fn counts_offsets_in_utf16_code_units() {
    let mut documents = opened("x = '😀é';");
    // 😀 is two code units: `'` is at 4, é at 7.
    change(&mut documents, 2, &[edit(7, 8, "e")]);
    assert_eq!(documents.text(FILE), Some("x = '😀e';"));
}

#[test]
fn applies_a_notification_s_changes_in_order() {
    let mut documents = opened("class C {}");
    change(
        &mut documents,
        2,
        &[edit(9, 9, " void m() {} "), edit(15, 16, "n")],
    );
    assert_eq!(documents.text(FILE), Some("class C { void n() {} }"));
    let whole = Change {
        range: None,
        text: "class D {}",
    };
    assert_eq!(change(&mut documents, 3, &[whole]).full_reparses, 1);
    assert_eq!(documents.text(FILE), Some("class D {}"));
}

#[test]
fn closes_a_document_on_a_change_it_cannot_apply_exactly() {
    let mut documents = opened("class C {}");
    let insert = [edit(0, 0, "x")];
    assert_eq!(
        documents.change(FILE, 1, &insert),
        Err(ChangeError::StaleVersion { current: 1 })
    );
    assert_eq!(documents.text(FILE), None);
    assert_eq!(
        documents.change(FILE, 2, &insert),
        Err(ChangeError::NotOpen)
    );

    for (start, end) in [(3, 1), (0, 11)] {
        documents.open(FILE, 1, "class C {}".to_string());
        assert_eq!(
            documents.change(FILE, 2, &[edit(start, end, "")]),
            Err(ChangeError::OutOfRange)
        );
        assert_eq!(documents.text(FILE), None);
    }

    documents.open(FILE, 1, "'😀'".to_string());
    assert_eq!(
        documents.change(FILE, 2, &[edit(2, 2, "x")]),
        Err(ChangeError::InsideCharacter)
    );
    assert_eq!(documents.text(FILE), None);
}

const CLASS: &str = "public class C {\n    /** Adds. */\n    public Integer add(Integer a) {\n        return a + 1;\n    }\n    public String name;\n}\n";

/// The offset of a line and column of `CLASS`, which is ASCII.
fn at(line: usize, column: u32) -> u32 {
    let start: usize = CLASS.split('\n').take(line).map(|l| l.len() + 1).sum();
    u32::try_from(start).unwrap() + column
}

#[test]
fn says_a_body_edit_on_one_line_leaves_declarations_alone() {
    let mut documents = opened(CLASS);
    let changed = change(&mut documents, 2, &[edit(at(3, 18), at(3, 19), "2")]);
    assert_eq!(changed.block_reparses, 1);
    assert!(!changed.facts && !changed.interface && !changed.declarations);

    // Longer on the same line: the type's end moves, but not by a line.
    let changed = change(&mut documents, 3, &[edit(at(3, 19), at(3, 19), " + a")]);
    assert!(!changed.declarations);
}

#[test]
fn says_a_new_line_above_a_member_moves_declarations() {
    let mut documents = opened(CLASS);
    let changed = change(&mut documents, 2, &[edit(at(3, 22), at(3, 22), "\n")]);
    assert!(changed.facts && !changed.interface && changed.declarations);
}

#[test]
fn says_a_doc_comment_edit_changes_declarations() {
    let mut documents = opened(CLASS);
    let changed = change(&mut documents, 2, &[edit(at(1, 8), at(1, 12), "Sums")]);
    assert!(!changed.interface && changed.declarations);
}

#[test]
fn says_a_renamed_member_changes_the_interface() {
    let mut documents = opened(CLASS);
    let changed = change(&mut documents, 2, &[edit(at(2, 23), at(2, 26), "sum")]);
    assert!(changed.interface && changed.declarations);
    assert_eq!(
        documents.facts(FILE),
        Some(&facts::extract(documents.text(FILE).unwrap()))
    );
}

#[test]
fn lists_the_declarations_around_an_offset() {
    let documents = opened(CLASS);
    let text = documents.text(FILE).unwrap();
    let inside = |needle: &str| u32::try_from(text.find(needle).unwrap()).unwrap();
    let names = |offset| {
        documents
            .enclosing(FILE, offset)
            .unwrap()
            .into_iter()
            .map(|d| format!("{} {}", d.kind, d.name))
            .collect::<Vec<_>>()
    };
    assert_eq!(names(inside("a + 1")), ["method add", "class C"]);
    assert_eq!(names(inside("name;")), ["field name", "class C"]);
    assert_eq!(names(0), ["class C"]);

    let method = &documents.enclosing(FILE, inside("a + 1")).unwrap()[0];
    assert_eq!(method.name_offset, inside("add("));
    assert_eq!(method.start, inside("public Integer"));
    assert_eq!(&text[method.end as usize - 1..method.end as usize], "}");
}

#[test]
fn names_the_declarator_a_field_offset_is_in() {
    let documents = opened("class C { Integer a = 1, b = 2; }");
    let text = documents.text(FILE).unwrap();
    let offset = u32::try_from(text.find("b =").unwrap()).unwrap();
    let field = &documents.enclosing(FILE, offset).unwrap()[0];
    assert_eq!((field.kind, field.name.as_str()), ("field", "b"));
}

#[test]
fn reports_diagnostics_in_utf16_offsets() {
    let documents = opened("'😀'; class C { void m( }");
    let diagnostics = documents.diagnostics(FILE).unwrap();
    assert_ne!(diagnostics, []);
    let text: Vec<u16> = documents.text(FILE).unwrap().encode_utf16().collect();
    for (offset, _) in diagnostics {
        assert!(offset as usize <= text.len());
    }
}

#[test]
fn counts_declaration_lines_at_newlines_only_as_core_does() {
    let mut documents = opened(CLASS);
    // A lone `\r` at the end of the doc comment's line starts no line for core.
    let changed = change(&mut documents, 2, &[edit(at(1, 16), at(1, 16), "\r")]);
    assert!(changed.facts && !changed.declarations);
}

#[test]
fn soql_place_counts_in_utf16_and_only_answers_for_the_open_version() {
    let text = "// ünïcödé 😀\nclass C { void m() { r = [SELECT Id FROM Account]; } }";
    let documents = opened(text);
    // The object's offset in UTF-16 code units, past the astral char.
    let cursor = u32::try_from(
        text[..text.find("Account").expect("the object")]
            .encode_utf16()
            .count(),
    )
    .expect("a short text");
    assert!(matches!(
        documents.soql_place(FILE, 1, cursor),
        Some(crate::positions::soql::SoqlPlace::Object { .. })
    ));
    // Another version's document, and an offset past the end, answer nothing.
    assert!(documents.soql_place(FILE, 2, cursor).is_none());
    let end = u32::try_from(text.encode_utf16().count()).expect("a short text");
    assert!(documents.soql_place(FILE, 1, end + 1).is_none());
}
