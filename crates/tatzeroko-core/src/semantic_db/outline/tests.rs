use std::fmt::Write;

use super::{DocumentSymbol, DocumentSymbols, SymbolKind, document_symbols};
use crate::documents::Documents;

/// The text of a UTF-16 range.
fn slice(text: &str, start: u32, end: u32) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16(&units[start as usize..end as usize]).expect("whole characters")
}

/// One line per symbol, nested by indentation: kind, name, the extras, and
/// the declaration's text with line breaks shown. Checks on the way that
/// the name is the text at its offset and lies in the range, and that
/// children lie in their parent and follow each other without overlap.
fn render(text: &str, symbols: &DocumentSymbols) -> Vec<String> {
    fn walk(text: &str, symbol: &DocumentSymbol, depth: usize, lines: &mut Vec<String>) {
        let name_end = symbol.name_offset + symbol.name_length;
        assert_eq!(slice(text, symbol.name_offset, name_end), symbol.name);
        assert!(symbol.start <= symbol.name_offset && name_end <= symbol.end);
        let mut extras = String::new();
        for annotation in &symbol.annotations {
            write!(extras, " @{annotation}").expect("a string takes any text");
        }
        if let Some(parameters) = &symbol.parameters {
            write!(extras, " ({})", parameters.join(", ")).expect("a string takes any text");
        }
        if symbol.incomplete {
            extras.push_str(" incomplete");
        }
        if let Some(object) = &symbol.object {
            write!(extras, " on {object}").expect("a string takes any text");
        }
        let written = slice(text, symbol.start, symbol.end)
            .replace('\r', "\\r")
            .replace('\n', "\\n");
        lines.push(format!(
            "{}{:?} {}{extras}: {written}",
            "  ".repeat(depth),
            symbol.kind,
            symbol.name
        ));
        let mut previous_end = symbol.start;
        for child in &symbol.children {
            assert!(previous_end <= child.start && child.end <= symbol.end);
            previous_end = child.end;
            walk(text, child, depth + 1, lines);
        }
    }
    let mut lines = Vec::new();
    for item in &symbols.items {
        walk(text, item, 0, &mut lines);
    }
    lines
}

fn outline(text: &str) -> (Vec<String>, bool) {
    let symbols = document_symbols(text);
    (render(text, &symbols), symbols.complete)
}

#[test]
fn lists_each_kind_nested_in_source_order() {
    let text = "\
@IsTest
public class Outer {
    private Integer first;
    public String label { get; private set; }
    public Outer(Integer a, List<String> b) {}
    @IsTest static void check() {}
    public class Inner { void ping() {} }
    public interface Port { void open(Map<Id, Account> byId); }
    public enum Mode { ON, OFF }
}";
    let (lines, complete) = outline(text);
    assert!(complete);
    let class_text = text.replace('\n', "\\n");
    assert_eq!(
        lines,
        [
            format!("Class Outer @IsTest: {class_text}"),
            "  Field first: private Integer first;".to_owned(),
            "  Property label: public String label { get; private set; }".to_owned(),
            "  Constructor Outer (Integer, List<String>): public Outer(Integer a, List<String> b) {}"
                .to_owned(),
            "  Method check @IsTest (): @IsTest static void check() {}".to_owned(),
            "  Class Inner: public class Inner { void ping() {} }".to_owned(),
            "    Method ping (): void ping() {}".to_owned(),
            "  Interface Port: public interface Port { void open(Map<Id, Account> byId); }"
                .to_owned(),
            "    Method open (Map<Id,Account>): void open(Map<Id, Account> byId);".to_owned(),
            "  Enum Mode: public enum Mode { ON, OFF }".to_owned(),
            "    EnumValue ON: ON".to_owned(),
            "    EnumValue OFF: OFF".to_owned(),
        ]
    );
}

#[test]
fn lists_a_trigger_with_its_object_as_written() {
    let (lines, complete) = outline("trigger AccountTrigger on Account (before insert) { }");
    assert!(complete);
    assert_eq!(
        lines,
        [
            "Trigger AccountTrigger on Account: trigger AccountTrigger on Account (before insert) { }"
        ]
    );
    // Without an object yet, and without `on`, which the facts require.
    assert_eq!(outline("trigger T on ").0, ["Trigger T: trigger T on"]);
    assert_eq!(outline("trigger T").0, Vec::<String>::new());
}

#[test]
fn gives_each_field_declarator_its_own_range_without_overlap() {
    let text = "class C {\n    @TestVisible private static Integer a, b = 2, c;\n    String only = 'x';\n}";
    let (lines, _) = outline(text);
    assert_eq!(
        &lines[1..],
        [
            "  Field a @TestVisible: @TestVisible private static Integer a",
            "  Field b @TestVisible: b = 2",
            "  Field c @TestVisible: c;",
            "  Field only: String only = 'x';",
        ]
    );
}

#[test]
fn keeps_the_doc_comment_and_leading_comments_outside_the_range() {
    let text = "/** Type doc */\n// note\npublic class C {\n    /** Method doc */\n    // note\n    @AuraEnabled(cacheable=true)\n    public static String m() { /* inside */ return ''; } // after\n}";
    let (lines, _) = outline(text);
    assert_eq!(
        lines,
        [
            format!(
                "Class C: {}",
                text[text.find("public class").unwrap()..].replace('\n', "\\n")
            ),
            "  Method m @AuraEnabled (): @AuraEnabled(cacheable=true)\\n    public static String m() { /* inside */ return ''; }".to_owned(),
        ]
    );
}

#[test]
fn counts_offsets_in_utf16_after_astral_characters_and_across_crlf() {
    let text = "/* 😀 é */\r\nclass C {\r\n    String s = '😀😀';\r\n    // 𝔘𝔫𝔦𝔠𝔬𝔡𝔢\r\n    void m() {}\r\n}\r\n";
    let (lines, complete) = outline(text);
    assert!(complete);
    assert_eq!(
        &lines[1..],
        [
            "  Field s: String s = '😀😀';",
            "  Method m (): void m() {}",
        ]
    );
    let symbols = document_symbols(text);
    let m = &symbols.items[0].children[1];
    let utf16_offset = text[..text.find("m()").unwrap()].encode_utf16().count() as u32;
    assert_eq!(m.name_offset, utf16_offset);
    assert_ne!(m.name_offset as usize, text.find("m()").unwrap());
}

/// Each symbol's line up to the declaration's text: kind, name and extras.
fn heads(lines: &[String]) -> Vec<&str> {
    lines
        .iter()
        .map(|line| line.split(':').next().unwrap())
        .collect()
}

#[test]
fn shows_an_unfinished_parameter_list_as_parsed_and_marks_it() {
    // A parameter is kept only when what may follow one follows it. The
    // list ends at the reserved word that starts the next member, which the
    // outline keeps.
    for (text, expected) in [
        (
            "class C {\n    void m(Integer a,\n    void n() {}\n}",
            [
                "Class C",
                "  Method m (Integer) incomplete",
                "  Method n ()",
            ],
        ),
        (
            "class C {\n    void m(Integer a\n    void n() {}\n}",
            [
                "Class C",
                "  Method m (Integer) incomplete",
                "  Method n ()",
            ],
        ),
        (
            "class C {\n    void m(Integer a,\n    Integer n;\n    void k() {}\n}",
            [
                "Class C",
                "  Method m (Integer) incomplete",
                "  Method k ()",
            ],
        ),
        (
            "class C {\n    public void x(\n    public void m() {}\n}",
            ["Class C", "  Method x () incomplete", "  Method m ()"],
        ),
        (
            "class C {\n    public void x(String s, \n    public Integer f;\n}",
            ["Class C", "  Method x (String) incomplete", "  Field f"],
        ),
        (
            "class C {\n    void m(Integer a,\n    @IsTest void n() {}\n}",
            [
                "Class C",
                "  Method m (Integer) incomplete",
                "  Method n @IsTest ()",
            ],
        ),
        (
            "class C {\n    void m(\n    String n() { return null; }\n}",
            ["Class C", "  Method m () incomplete", "  Method n ()"],
        ),
    ] {
        let (lines, complete) = outline(text);
        assert!(!complete, "{text:?}");
        assert_eq!(heads(&lines), expected, "{text:?}");
    }

    let (lines, complete) = outline("class C {\n    void m(Integer a, String");
    assert!(!complete);
    assert_eq!(
        &lines[1..],
        ["  Method m (Integer) incomplete: void m(Integer a, String"]
    );
}

#[test]
fn takes_no_reserved_word_for_a_name() {
    // The reserved word starts the next member, which keeps its own range.
    for (text, method) in [
        ("class C {\n    Integer \n    void m() {}\n}", "void m() {}"),
        (
            "class C {\n    public Integer \n    public void m() {}\n}",
            "public void m() {}",
        ),
        (
            "class C {\n    public void \n    public void m() {}\n}",
            "public void m() {}",
        ),
        ("class C { Integer void m() {} }", "void m() {}"),
    ] {
        let (lines, complete) = outline(text);
        assert!(!complete, "{text:?}");
        assert_eq!(
            &lines[1..],
            [format!("  Method m (): {method}")],
            "{text:?}"
        );
    }

    // A field whose value is missing ends before the next method.
    let (lines, _) = outline("class C {\n    Integer x =\n    void n() {}\n}");
    assert_eq!(
        &lines[1..],
        ["  Field x: Integer x =", "  Method n (): void n() {}"]
    );

    // Reserved words name no type, enum value, declarator or parameter; words
    // Apex lets code use as names still name things.
    assert_eq!(outline("class public {}").0, Vec::<String>::new());
    assert_eq!(
        outline("trigger void on Account {}").0,
        Vec::<String>::new()
    );
    assert_eq!(
        heads(&outline("enum E { A, void, B }").0),
        ["Enum E", "  EnumValue A", "  EnumValue B"]
    );
    assert_eq!(
        heads(&outline("class C { Integer a, static; }").0),
        ["Class C", "  Field a"]
    );
    assert_eq!(
        heads(&outline("class C { void m(Integer a, Integer if) {} }").0),
        ["Class C", "  Method m (Integer) incomplete"]
    );
    assert_eq!(
        heads(&outline("class C { Integer get; String set; Id after; void sharing() {} }").0),
        [
            "Class C",
            "  Field get",
            "  Field set",
            "  Field after",
            "  Method sharing ()"
        ]
    );
}

#[test]
fn lists_what_the_parser_recovered_from_a_missing_brace_and_a_truncated_file() {
    let text = "class C {\n    void a() {\n        x = 1;\n\n    public void b() {}\n}";
    let (lines, complete) = outline(text);
    assert!(!complete);
    let names: Vec<&str> = lines
        .iter()
        .map(|line| line.split(':').next().unwrap())
        .collect();
    assert_eq!(names, ["Class C", "  Method a ()", "  Method b ()"]);

    let text =
        "public class Half {\n    public Integer f;\n    public class In {\n        void m() {";
    let (lines, complete) = outline(text);
    assert!(!complete);
    let names: Vec<&str> = lines
        .iter()
        .map(|line| line.split(':').next().unwrap())
        .collect();
    assert_eq!(
        names,
        ["Class Half", "  Field f", "  Class In", "    Method m ()"]
    );
    assert!(lines[3].ends_with("void m() {"));

    // A property left open ends with its last token.
    let (lines, _) = outline("class C {\n    String p { get;");
    assert_eq!(&lines[1..], ["  Property p: String p { get;"]);
}

#[test]
fn names_nothing_by_a_guess() {
    // No name, an unclosed type argument, a constructor of another name.
    let text = "class C {\n    void (Integer a) {}\n    List<String bar() {}\n    D() {}\n    void ok() {}\n}";
    let (lines, _) = outline(text);
    let names: Vec<&str> = lines
        .iter()
        .map(|line| line.split(':').next().unwrap())
        .collect();
    assert!(
        !names
            .iter()
            .any(|name| name.contains("bar") || name.contains(" D")),
        "{names:?}"
    );
    assert_eq!(outline("class {}").0, Vec::<String>::new());
    assert_eq!(outline("").0, Vec::<String>::new());
    assert!(outline("").1);
}

#[test]
fn nests_by_range_when_types_share_a_name() {
    let text = "class A { class B { Integer x; } }\nclass A { class C { Integer y; } }";
    let (lines, _) = outline(text);
    let names: Vec<&str> = lines
        .iter()
        .map(|line| line.split(':').next().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "Class A",
            "  Class B",
            "    Field x",
            "Class A",
            "  Class C",
            "    Field y"
        ]
    );
}

#[test]
fn reads_an_open_document_as_its_text() {
    let text = "@IsTest\npublic class C {\n    Integer a, b;\n    void m(String s) {}\n    enum E { X }\n}";
    let mut documents = Documents::new(false);
    documents.open("C.cls", 1, text.to_owned());
    let generation = documents.generation("C.cls").unwrap();
    let length = text.encode_utf16().count() as u32;
    let kept = documents
        .question_text("C.cls", generation, length)
        .expect("open at that generation");
    assert_eq!(document_symbols(kept), document_symbols(text));
    assert_eq!(document_symbols(kept).items[0].kind, SymbolKind::Class);
}

#[test]
fn crosses_as_json() {
    let text = "trigger T on Account (before insert) {}";
    let index = crate::semantic_db::WorkspaceIndex::default();
    let answer = crate::semantic_db::answer(
        &index,
        &crate::semantic_db::NoSchema,
        r#"{"kind":"documentSymbols","file":"/w/triggers/T.trigger"}"#,
        text.into(),
    )
    .expect("a known question");
    assert_eq!(
        answer,
        r#"{"items":[{"kind":"trigger","name":"T","nameOffset":8,"nameLength":1,"start":0,"end":39,"object":"Account"}],"complete":true}"#
    );
    let answer = crate::semantic_db::answer(
        &index,
        &crate::semantic_db::NoSchema,
        r#"{"kind":"documentSymbols","file":"/w/classes/C.cls"}"#,
        "class C { C(Integer a, String) {} enum E { V } }".into(),
    )
    .expect("a known question");
    assert_eq!(
        answer,
        r#"{"items":[{"kind":"class","name":"C","nameOffset":6,"nameLength":1,"start":0,"end":48,"children":[{"kind":"constructor","name":"C","nameOffset":10,"nameLength":1,"start":10,"end":33,"parameters":["Integer"],"incomplete":true},{"kind":"enum","name":"E","nameOffset":39,"nameLength":1,"start":34,"end":46,"children":[{"kind":"enumValue","name":"V","nameOffset":43,"nameLength":1,"start":43,"end":44}]}]}],"complete":false}"#
    );
}

#[test]
fn reads_no_tokens_of_an_open_document() {
    // The store reads an open document's tokens for questions that resolve
    // names, and keeps them until it changes; an outline needs only facts.
    let text = "public class C {\n    void m() { Integer x = 1; }\n}";
    let mut documents = Documents::new(false);
    documents.open("C.cls", 1, text.to_owned());
    let before = documents.heap_bytes();
    let generation = documents.generation("C.cls").unwrap();
    let length = text.encode_utf16().count() as u32;
    let kept = documents
        .question_text("C.cls", generation, length)
        .unwrap();
    assert_eq!(document_symbols(kept).items.len(), 1);
    assert_eq!(documents.heap_bytes(), before);
}
