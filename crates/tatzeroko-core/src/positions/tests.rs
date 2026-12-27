//! What a position's syntax is, on complete and half-typed code.

use super::soql::{self, SoqlPlace};
use super::{CallSyntax, CompletionSyntax, PositionSyntax, Range, clause, position_syntax};
use crate::syntax::Document;

const PREFIX: &str = "class C {\n void m(Integer p, List<String> q) {\n";

/// The syntax at `|` in a body, and the text it was read from.
fn at(body: &str) -> (PositionSyntax, String) {
    let cursor = body.find('|').expect("a cursor");
    let text = format!("{PREFIX}{}", body.replacen('|', "", 1));
    let doc = Document::open(text.clone());
    let offset = u32::try_from(PREFIX.len() + cursor).expect("a short text");
    (position_syntax(&doc, offset), text)
}

fn text_of(text: &str, range: Option<Range>) -> Option<&str> {
    range.map(|(start, end)| &text[start as usize..end as usize])
}

fn call_name(body: &str) -> Option<(String, CallSyntax)> {
    let (syntax, text) = at(body);
    let call = syntax.call?;
    Some((text_of(&text, Some(call.name))?.to_owned(), call))
}

#[test]
fn an_unclosed_call_at_end_of_file_holds_the_position() {
    let (name, call) = call_name("x.foo(a, bar(1), |").expect("a call");
    assert_eq!(name, "foo");
    assert_eq!(call.active_parameter, 2);
    assert!(!call.is_closed);
}

#[test]
fn the_innermost_call_counts_its_own_commas() {
    let (name, call) = call_name("foo(1, bar(2, |3), 4); }}").expect("a call");
    assert_eq!(name, "bar");
    assert_eq!(call.active_parameter, 1);
    assert!(call.is_closed);
}

#[test]
fn a_call_holds_positions_from_after_its_open_to_its_close() {
    assert!(call_name("foo(|); }}").is_some());
    assert!(call_name("foo|(); }}").is_none());
    assert!(call_name("foo()|; }}").is_none());
}

#[test]
fn new_gives_its_dotted_type_and_open() {
    let (syntax, text) = at("x = new Outer.Inner(1, |");
    let call = syntax.call.expect("a call");
    assert!(call.is_new);
    assert_eq!(text_of(&text, Some(call.name)), Some("Inner"));
    assert_eq!(text_of(&text, call.type_range), Some("Outer.Inner"));
    assert_eq!(&text[call.open as usize..=call.open as usize], "(");
    assert_eq!(syntax.completion, CompletionSyntax::Argument);
}

#[test]
fn comments_and_literals_hold_no_call_and_nothing_to_complete() {
    for body in [
        "foo('a|b'); }}",
        "foo(1 // a|\n); }}",
        "foo(/* a| */); }}",
        "foo(12|34); }}",
    ] {
        let (syntax, _) = at(body);
        assert_eq!(syntax.call, None, "{body}");
        assert_eq!(syntax.completion, CompletionSyntax::None, "{body}");
    }
}

#[test]
fn a_member_after_a_dot_gives_the_whole_receiver() {
    for body in ["a.b(c).d.|", "a.b(c).d.na|", "x = a.b(c).d.e|(); }}"] {
        let (syntax, text) = at(body);
        let CompletionSyntax::Member { receiver } = syntax.completion else {
            panic!("{body}: {:?}", syntax.completion);
        };
        assert_eq!(text_of(&text, Some(receiver)), Some("a.b(c).d"), "{body}");
    }
}

#[test]
fn a_dot_before_the_next_lines_declaration_is_still_a_member() {
    let (syntax, text) = at("obj.inner.|\n Integer x = 1; }}");
    let CompletionSyntax::Member { receiver } = syntax.completion else {
        panic!("{:?}", syntax.completion);
    };
    assert_eq!(text_of(&text, Some(receiver)), Some("obj.inner"));
}

#[test]
fn a_query_gives_its_clause_object_and_relationship() {
    let (syntax, text) = at("r = [SELECT Id, (SELECT | FROM Contacts) FROM Account]; }}");
    let CompletionSyntax::SoqlField {
        clause: code,
        object,
        relationship_of,
    } = syntax.completion
    else {
        panic!("{:?}", syntax.completion);
    };
    assert_eq!(code, clause::SELECT);
    assert_eq!(text_of(&text, object), Some("Contacts"));
    assert_eq!(text_of(&text, relationship_of), Some("Account"));

    let (syntax, text) = at("r = [SELECT Id, (SELECT Id FROM |) FROM Account]; }}");
    let CompletionSyntax::SoqlObject {
        is_relationship,
        outer_object,
    } = syntax.completion
    else {
        panic!("{:?}", syntax.completion);
    };
    assert!(is_relationship);
    assert_eq!(text_of(&text, outer_object), Some("Account"));

    let (syntax, _) = at("r = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM |)]; }}");
    assert_eq!(
        syntax.completion,
        CompletionSyntax::SoqlObject {
            is_relationship: false,
            outer_object: None
        }
    );
}

#[test]
fn query_clauses_are_read_as_core_reads_them() {
    let clause_of = |body: &str| match at(body).0.completion {
        CompletionSyntax::SoqlField { clause, .. } => Some(clause),
        _ => None,
    };
    assert_eq!(
        clause_of("r = [SELECT Id FROM Account WHERE N|]; }}"),
        Some(clause::WHERE)
    );
    assert_eq!(
        clause_of("r = [SELECT Id FROM Account ORDER BY N|]; }}"),
        Some(clause::ORDER_BY)
    );
    assert_eq!(
        clause_of("r = [SELECT Id FROM Account WHERE (N|)]; }}"),
        Some(clause::WHERE)
    );
    // `TYPEOF … END` holds no clause words.
    assert_eq!(
        clause_of("r = [SELECT TYPEOF What WHEN Account THEN Name ELSE | END FROM Event]; }}"),
        Some(clause::SELECT)
    );
    assert_eq!(
        clause_of("r = [SELECT Id FROM Account ALL ROWS |]; }}"),
        Some(clause::ALL_ROWS)
    );
}

#[test]
fn a_bind_is_apex() {
    let (syntax, _) = at("r = [SELECT Id FROM Account WHERE Name = :na|]; }}");
    assert_eq!(syntax.completion, CompletionSyntax::Statement);
    assert!(syntax.is_in_bind);
    let (syntax, _) = at("r = [SELECT Id FROM Account WHERE Name = :|]; }}");
    assert_eq!(syntax.completion, CompletionSyntax::Statement);
    assert!(syntax.is_in_bind);
    let (syntax, _) = at("r = [SELECT Id FROM Account WHERE Name = :x.|]; }}");
    assert!(matches!(syntax.completion, CompletionSyntax::Member { .. }));
    let (syntax, _) = at("Integer n = [SELECT COUNT() FROM Account]|; }}");
    assert_eq!(syntax.completion, CompletionSyntax::Statement);
    assert!(!syntax.is_in_bind);
}

#[test]
fn outside_bodies_there_is_nothing_to_complete() {
    let doc = Document::open("class C { Integer |x; }".replace('|', ""));
    let syntax = position_syntax(&doc, 18);
    assert_eq!(syntax.completion, CompletionSyntax::None);
    let doc = Document::open("class C { Integer x = y; }".to_owned());
    assert_eq!(
        position_syntax(&doc, 23).completion,
        CompletionSyntax::Statement
    );
}

/// The completion at `|` in a whole file.
fn completion_in_file(marked: &str) -> CompletionSyntax {
    let offset = u32::try_from(marked.find('|').expect("a cursor")).expect("a short text");
    position_syntax(&Document::open(marked.replacen('|', "", 1)), offset).completion
}

#[test]
fn statements_of_anonymous_apex_are_a_body() {
    for text in [
        "Integer a = |1;",
        "Integer a = 1;\nb|",
        "for (Account a : all) { b| }",
        "void m() {}\nb|",
    ] {
        assert_eq!(
            completion_in_file(text),
            CompletionSyntax::Statement,
            "{text}"
        );
    }
    assert!(matches!(
        completion_in_file("a.b.|"),
        CompletionSyntax::Member { .. }
    ));
    assert!(matches!(
        completion_in_file("List<Account> a = [SELECT Na| FROM Account];"),
        CompletionSyntax::SoqlField { .. }
    ));
}

#[test]
fn a_file_with_a_type_or_only_its_first_word_has_no_anonymous_statements() {
    for text in [
        "// a new file\ncla|",
        "class C {} b|",
        "class C { void m() {} } }\nb = c|;",
        "trigger T on Account (before insert) {} b|",
        "public static Integer m(Integer |a) ;",
    ] {
        assert_eq!(completion_in_file(text), CompletionSyntax::None, "{text}");
    }
}

#[test]
fn a_trigger_body_is_a_body() {
    let doc = Document::open("trigger T on Account (before insert) { x }".to_owned());
    assert_eq!(
        position_syntax(&doc, 40).completion,
        CompletionSyntax::Statement
    );
}

#[test]
fn an_unclosed_call_is_not_closed_by_a_nested_calls_paren() {
    let (name, call) = call_name("if (x) {\n m.get(\n String.valueOf(e.Q)\n |").expect("a call");
    assert_eq!(name, "get");
    assert!(!call.is_closed);
    let (name, _) = call_name("m.get(String.valueOf(e.Q)|").expect("a call");
    assert_eq!(name, "get");
}

#[test]
fn after_a_bodys_closing_brace_is_between_members() {
    let text = "class C { void m() { x(); } void n() {} }";
    let doc = Document::open(text.to_owned());
    let after = u32::try_from(text.find("} void n").expect("the brace") + 1).expect("short");
    assert_eq!(
        position_syntax(&doc, after).completion,
        CompletionSyntax::None
    );
    let inner = "class C { void m() { if (x) { y(); } } }";
    let doc = Document::open(inner.to_owned());
    let after = u32::try_from(inner.find("} }").expect("the brace") + 1).expect("short");
    assert_eq!(
        position_syntax(&doc, after).completion,
        CompletionSyntax::Statement
    );
}

/// The place at `|`, in the document's first query.
fn place(marked: &str) -> Option<SoqlPlace> {
    let offset = u32::try_from(marked.find('|').expect("a cursor")).expect("a short text");
    let text = marked.replace('|', "");
    soql::soql_place(&Document::open(text), offset)
}

fn field(object: &str, path: &[&str], segment: u32, parent: Option<&str>) -> SoqlPlace {
    SoqlPlace::Field {
        object: object.to_owned(),
        path: path.iter().map(|name| (*name).to_owned()).collect(),
        segment,
        parent: parent.map(str::to_owned),
    }
}

#[test]
fn a_field_path_names_the_object_and_the_segment_the_cursor_is_in() {
    assert_eq!(
        place("class C { void m() { r = [SELECT Na|me FROM Account]; } }"),
        Some(field("Account", &["Name"], 0, None))
    );
    // The cursor at the path's first token is in it too.
    assert_eq!(
        place("class C { void m() { r = [SELECT |Name FROM Account]; } }"),
        Some(field("Account", &["Name"], 0, None))
    );
    assert_eq!(
        place("class C { void m() { r = [SELECT Owner.Na|me FROM Account]; } }"),
        Some(field("Account", &["Owner", "Name"], 1, None))
    );
    assert_eq!(
        place("class C { void m() { r = [SELECT Owner|.Name FROM Account]; } }"),
        Some(field("Account", &["Owner", "Name"], 0, None))
    );
    assert_eq!(
        place("class C { void m() { r = [SELECT Owner.Name| FROM Account]; } }"),
        Some(field("Account", &["Owner", "Name"], 1, None))
    );
}

#[test]
fn the_object_after_from_is_the_queried_object() {
    let object = Some(SoqlPlace::Object {
        object: "Account".to_owned(),
    });
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM Acc|ount]; } }"),
        object.clone()
    );
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM |Account]; } }"),
        object
    );
}

#[test]
fn a_child_subquery_reads_a_relationship_of_the_outer_object() {
    assert_eq!(
        place(
            "class C { void m() { r = [SELECT Id, (SELECT Na|me FROM Contacts) FROM Account]; } }"
        ),
        Some(field("Contacts", &["Name"], 0, Some("Account")))
    );
    assert_eq!(
        place("class C { void m() { r = [SELECT Id, (SELECT Id FROM Cont|acts) FROM Account]; } }"),
        Some(SoqlPlace::Relationship {
            parent: "Account".to_owned(),
            relationship: "Contacts".to_owned(),
        })
    );
}

#[test]
fn a_semi_join_subquery_is_queried_for_itself() {
    assert_eq!(
        place(
            "class C { void m() { r = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId| FROM Contact)]; } }"
        ),
        Some(field("Contact", &["AccountId"], 0, None))
    );
}

#[test]
fn a_bind_holds_the_cursor_for_itself() {
    for marked in [
        "class C { void m() { r = [SELECT Id FROM Account WHERE Name = :na|me]; } }",
        "class C { void m() { r = [SELECT Id FROM Account WHERE Name = :x.|]; } }",
        "class C { void m() { r = [SELECT Id FROM Account WHERE Name = :x.|y]; } }",
        "class C { void m() { r = [SELECT Id FROM Account WHERE Id IN (:a|bc)]; } }",
        // A parenthesised operand ends with `)`, so the bind reads as closed:
        // only its own place keeps the cursor out of the query's.
        "class C { void m() { r = [SELECT Id FROM Account WHERE Id IN (:(a|bc))]; } }",
        "class C { void m() { r = [SELECT Id FROM Account WHERE Id IN (:(ab|c))]; } }",
    ] {
        assert_eq!(place(marked), None, "{marked}");
    }
    // `:` with no operand core would read is not a bind: the query's.
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM Account WHERE Name = :|]; } }"),
        Some(SoqlPlace::Other)
    );
    // The parser binds a string literal; core does not, so the query's.
    assert_eq!(
        place(
            "class C { void m() { r = [SELECT Id FROM Account WHERE Name = :'BDI_Mana|geAdvancedMappingCtrl']; } }"
        ),
        Some(SoqlPlace::Other)
    );
    // An operator after the operand ends the bind: the rest is the query's.
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM Account WHERE Name = :x + |y]; } }"),
        Some(field("Account", &["y"], 0, None))
    );
}

#[test]
fn a_from_alias_is_not_a_field() {
    for marked in [
        "class C { void m() { r = [SELECT Id FROM Account acc|]; } }",
        "class C { void m() { r = [SELECT Id FROM Account a|cc]; } }",
    ] {
        assert_eq!(place(marked), Some(SoqlPlace::Other), "{marked}");
    }
}

#[test]
fn a_field_may_be_qualified_by_the_queried_object() {
    assert_eq!(
        place("class C { void m() { r = [SELECT Account.Na|me FROM Account]; } }"),
        Some(field("Account", &["Name"], 0, None))
    );
    assert_eq!(
        place(
            "class C { void m() { r = [SELECT Id FROM Contact WHERE Contact.Account.Na|me = 'x']; } }"
        ),
        Some(field("Contact", &["Account", "Name"], 1, None))
    );
    assert_eq!(
        place("class C { void m() { r = [SELECT Acco|unt.Name FROM Account]; } }"),
        Some(SoqlPlace::Object {
            object: "Account".into()
        })
    );
}

#[test]
fn keywords_numbers_and_typeof_hold_no_name() {
    for marked in [
        "class C { void m() { r = [SELECT Id FROM Account WH|ERE Name = 'x']; } }",
        "class C { void m() { r = [SELECT Id FROM Account LIMIT |1]; } }",
        "class C { void m() { r = [SELECT TYPEOF Wh|at WHEN Account THEN Name ELSE Id END FROM Event]; } }",
    ] {
        assert_eq!(place(marked), Some(SoqlPlace::Other), "{marked}");
    }
}

#[test]
fn names_around_a_typeof_clause_are_read() {
    for marked in [
        "class C { void m() { r = [SELECT Na|me, TYPEOF What WHEN Account THEN Phone END FROM Event]; } }",
        "class C { void m() { r = [SELECT TYPEOF What WHEN Account THEN Phone END, Na|me FROM Event]; } }",
        "class C { void m() { r = [SELECT TYPEOF What WHEN Account THEN Phone END FROM Event WHERE Na|me = 'x']; } }",
    ] {
        assert_eq!(
            place(marked),
            Some(field("Event", &["Name"], 0, None)),
            "{marked}"
        );
    }
}

#[test]
fn a_query_left_unclosed_is_read_to_the_end_of_its_statement() {
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM Account|"),
        Some(SoqlPlace::Object {
            object: "Account".to_owned(),
        })
    );
    // The next statement does not join the query's extent.
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM Acco|unt\n Integer x = 1; } }"),
        Some(SoqlPlace::Object {
            object: "Account".to_owned(),
        })
    );
}

#[test]
fn a_search_and_the_apex_around_a_query_hold_no_place() {
    assert_eq!(
        place("class C { void m() { r = [FIND {x} IN ALL FIELDS RETURNING Acco|unt]; } }"),
        None
    );
    assert_eq!(place("class C { void m() { Integer x = 1;| } }"), None);
}

#[test]
fn a_field_in_a_nested_subquery_is_read_through_its_relationships() {
    assert_eq!(
        place(
            "class C { void m() { r = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact WHERE Acc|ount.Name = 'x')]; } }"
        ),
        Some(field("Contact", &["Account", "Name"], 0, None))
    );
}

#[test]
fn the_cursor_at_a_nodes_own_start_belongs_to_the_query() {
    // The subquery's `(`: a node holds the cursor only strictly after its
    // own start.
    assert_eq!(
        place("class C { void m() { r = [SELECT Id, (|SELECT Id FROM Contacts) FROM Account]; } }"),
        Some(SoqlPlace::Other)
    );
    // A bind's colon: the query's, not the bind's.
    assert_eq!(
        place("class C { void m() { r = [SELECT Id FROM Account WHERE Name = |:name]; } }"),
        Some(SoqlPlace::Other)
    );
}

#[test]
fn nothing_inside_a_subquery_left_unclosed_is_certain() {
    for marked in [
        "class C { void m() { r = [SELECT Id, (SELECT Na|me FROM Contacts FROM Account]; } }",
        "class C { void m() { r = [SELECT Id, (SELECT Id FROM Cont|acts FROM Account]; } }",
    ] {
        assert_eq!(place(marked), None, "{marked}");
    }
}

/// Places recorded from the TypeScript reader this one replaced, by the
/// tests that specified it. One answer differs: that reader said nothing about
/// a name after an unclosed bind index.
#[test]
fn soql_places_are_read_as_the_reader_it_replaced() {
    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        text: String,
        answer: Option<serde_json::Value>,
    }
    let cases: Vec<Case> = serde_json::from_str(include_str!("../../tests/data/soql_places.json"))
        .expect("the recorded cases");
    let mut wrong = Vec::new();
    for Case { name, text, answer } in cases {
        let found = place(&text).map(|place| match place {
            SoqlPlace::Field {
                object,
                path,
                segment,
                parent,
            } => {
                let mut field = serde_json::json!({
                    "kind": "field", "object": object, "path": path, "segment": segment,
                });
                if let Some(parent) = parent {
                    field["parent"] = parent.into();
                }
                field
            }
            SoqlPlace::Object { object } => {
                serde_json::json!({ "kind": "object", "object": object })
            }
            SoqlPlace::Relationship {
                parent,
                relationship,
            } => serde_json::json!({
                "kind": "relationship", "parent": parent, "relationship": relationship,
            }),
            SoqlPlace::Other => serde_json::json!({ "kind": "other" }),
        });
        if found != answer {
            wrong.push(format!(
                "{name}: {text:?}\n  gave {found:?}, not {answer:?}"
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} wrong:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

/// Texts with queries, subqueries, binds, searches, unclosed and malformed
/// queries, `select` outside queries and characters outside ASCII.
const QUERY_TEXTS: &[&str] = &[
    "",
    "[",
    "[select",
    "class C { void m() { x = [ select Id from Account]; } }",
    "class C { void m() { x = [\n  /* é */ SELECT Id, (SELECT Name FROM Contacts) FROM Account WHERE Id = :a.b(c) AND Name IN :names]; } }",
    "class C { // select\n void m() { y = 'ü'; x = [SELECT Id FROM Account WHERE Name = :s + 'x' LIMIT :n]; } }",
    "class C { void m() { x = [FIND 'acme' IN ALL FIELDS RETURNING Account(Name)]; z = [select id from contact where accountid in (select id from account)]; } }",
    "class C { void m() { x = [SELECT Id, Owner. FROM Contact WHERE ",
    "class C { void m() { x = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM ",
    "class C { void m() { x = [select from]; y = [selectx Id from A]; w = [ /*c*/select\tName from B where c = :new Foo(1).bar]; } }",
    "class C { String selectName = 'select'; void m() { x = [SELECT Id FROM Account WHERE Name = :selectName]; } }",
    "class 😀 { void m() { x = [SELECT Ünï FROM Account]; } }",
];

/// Every place, at every character boundary, is the one the scan of the
/// whole text and tree found.
#[test]
fn soql_places_read_near_the_offset_are_those_a_full_scan_finds() {
    let recorded: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../tests/data/soql_places.json"))
            .expect("the recorded cases");
    let texts = recorded
        .iter()
        .map(|case| case["text"].as_str().expect("a text").replacen('|', "", 1))
        .chain(QUERY_TEXTS.iter().map(|&text| text.to_owned()));
    let mut compared = 0;
    for text in texts {
        let doc = Document::open(text.clone());
        let boundaries = (0..=text.len()).filter(|&at| text.is_char_boundary(at));
        for offset in boundaries {
            let offset = u32::try_from(offset).expect("a short text");
            assert_eq!(
                soql::soql_place(&doc, offset),
                soql::soql_place_by_scan(&doc, offset),
                "{text:?} at {offset}"
            );
            compared += 1;
        }
    }
    assert!(compared > 5_000, "{compared}");
}

/// An offset between `[` and its `select` is answered only when a `select`
/// word comes before it, as callers that skip parsing without one require.
#[test]
fn an_offset_before_the_queries_own_select_needs_an_earlier_one() {
    let alone = "x = [  select Id from Account];";
    let after_another = "y = 1; // select\nx = [  select Id from Account];";
    for text in [alone, after_another] {
        let doc = Document::open(text.to_owned());
        let offset = u32::try_from(text.find("[ ").expect("a query") + 1).expect("short");
        assert_eq!(
            soql::soql_place(&doc, offset),
            soql::soql_place_by_scan(&doc, offset),
            "{text}"
        );
    }
    let doc = Document::open(alone.to_owned());
    assert_eq!(soql::soql_place(&doc, 5), None);
}
