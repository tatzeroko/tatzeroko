//! Cases from core's `syntax-positions` tests, answered from this tree.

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
