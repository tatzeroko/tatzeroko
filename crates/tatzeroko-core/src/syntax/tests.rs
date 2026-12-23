use crate::syntax::incremental::{Reparse, edit};
use crate::syntax::*;

fn body(stmts: &str) -> String {
    format!("class C {{ void m(Integer p) {{ {stmts} }} }}")
}

fn tree_of(src: &str) -> String {
    let t = parse_tree(src);
    assert_eq!(t.rebuild(src), src, "lossless");
    t.debug(src)
}

/// The debug form of the first statement in `m`.
fn stmt(s: &str) -> String {
    let src = body(s);
    let d = tree_of(&src);
    let i = d.find("(BLOCK {").unwrap();
    format!("{})", d[i + 8..].trim_end_matches([')', '}', ' ']).trim())
}

#[test]
fn precedence_and_compound_operators() {
    assert_eq!(
        stmt("x = a + b * c == d && !e || f ?? g;"),
        "(EXPR_STMT (ASSIGN_EXPR (NAME_REF x) = (BIN_EXPR (BIN_EXPR (BIN_EXPR (BIN_EXPR (BIN_EXPR (NAME_REF a) + (BIN_EXPR (NAME_REF b) * (NAME_REF c))) == (NAME_REF d)) && (PREFIX_EXPR ! (NAME_REF e))) || (NAME_REF f)) ?? (NAME_REF g))) ;)"
    );
    assert_eq!(
        stmt("y = a?.b.c(1)[0] >= 2 ? x >> 1 : z >>>= 3;"),
        // As in Java, a conditional's else branch cannot hold an assignment: `(c ? x : z) >>>= 3`.
        "(EXPR_STMT (ASSIGN_EXPR (NAME_REF y) = (ASSIGN_EXPR (TERNARY_EXPR (BIN_EXPR (INDEX_EXPR (CALL_EXPR (FIELD_EXPR (FIELD_EXPR (NAME_REF a) ?. b) . c) (ARG_LIST ( (LITERAL 1) ))) [ (LITERAL 0) ]) >= (LITERAL 2)) ? (BIN_EXPR (NAME_REF x) >> (LITERAL 1)) : (NAME_REF z)) >>>= (LITERAL 3))) ;)"
    );
}

#[test]
fn generics_close_with_adjacent_angles() {
    assert_eq!(
        stmt("Map<Id, List<List<T>>> m = new Map<Id, List<List<T>>>();"),
        "(LOCAL_VAR_STMT (TYPE_REF Map (TYPE_ARGS < (TYPE_REF Id) , (TYPE_REF List (TYPE_ARGS < (TYPE_REF List (TYPE_ARGS < (TYPE_REF T) >)) >)) >)) (DECLARATOR m = (NEW_EXPR new (TYPE_REF Map (TYPE_ARGS < (TYPE_REF Id) , (TYPE_REF List (TYPE_ARGS < (TYPE_REF List (TYPE_ARGS < (TYPE_REF T) >)) >)) >)) (ARG_LIST ( )))) ;)"
    );
    assert!(
        stmt("x = (List<Account>) JSON.deserialize(s, List<Account>.class);")
            .contains("(CAST_EXPR ( (TYPE_REF List")
    );
    assert!(stmt("if (i < n && j > 0) {}").contains(
        "(BIN_EXPR (BIN_EXPR (NAME_REF i) < (NAME_REF n)) && (BIN_EXPR (NAME_REF j) > (LITERAL 0)))"
    ));
}

#[test]
fn soql_binds_are_expressions_and_fields_are_not_names() {
    let s = stmt(
        "List<Account> a = [SELECT Id, (SELECT Name FROM Contacts) FROM Account WHERE Id IN :ids.keySet() AND Name = :p LIMIT 5];",
    );
    assert!(
        s.contains("(BIND : (CALL_EXPR (FIELD_EXPR (NAME_REF ids) . keySet) (ARG_LIST ( ))))"),
        "{s}"
    );
    assert!(
        s.contains("(SOQL_SUBQUERY ( (SOQL_CLAUSE SELECT Name) (SOQL_CLAUSE FROM Contacts) ))"),
        "{s}"
    );
    assert!(!s.contains("(NAME_REF Id)"));
    let s = stmt(
        "List<List<SObject>> r = [FIND :term IN ALL FIELDS RETURNING Account(Id WHERE Name = :p)];",
    );
    assert!(
        s.contains("(SOSL_EXPR [ FIND (BIND : (NAME_REF term))"),
        "{s}"
    );
}

#[test]
fn statements() {
    let src = body(
        "for (Integer i = 0; i < 10; i++) { } for (Case c : cases) { use(c); } \
         try { } catch (DmlException e) { } finally { } \
         switch on x { when 1, 2 { } when Account a { } when else { } } \
         insert acc; upsert recs Ext__c; System.runAs(u) { } do { } while (b); \
         if (a) x(); else if (b) y(); else z();",
    );
    let d = tree_of(&src);
    for k in [
        "FOR_STMT",
        "FOR_EACH_STMT",
        "TRY_STMT",
        "CATCH_CLAUSE",
        "FINALLY_CLAUSE",
        "SWITCH_STMT",
        "WHEN_TYPE_PATTERN",
        "DML_STMT",
        "RUN_AS_STMT",
        "DO_STMT",
        "ELSE_IF_CLAUSE",
        "ELSE_CLAUSE",
    ] {
        assert!(d.contains(k), "{k} in {d}");
    }
    assert!(
        parse_tree(&src).errors.is_empty(),
        "{:?}",
        parse_tree(&src).errors
    );
}

#[test]
fn recovery_never_loses_text() {
    for src in [
        "class C { void m() { if (a { x(); } }",
        "class C { void m() { x = [SELECT Id, FROM ",
        "class C { void m() { foo(a, b",
        "class C { void m() { Integer x = 1 Integer y = 2; }",
        "class C { void m() { } ) ] public void n() { }",
        "trigger T on Account (before insert) { for (Account a : Trigger.new) { a.Name = 'x'; } }",
        "@IsTest private class T { @IsTest static void t() { System.assert(true); } }",
        "class C { void m() { x = a. ; } }",
        "#é😀 class { ",
        "",
    ] {
        let t = parse_tree(src);
        assert_eq!(t.rebuild(src), src);
    }
}

#[test]
fn deep_inputs_do_not_overflow() {
    let n = 100_000;
    for src in [
        format!(
            "class C {{ void m() {{ x = {}1{}; }} }}",
            "(".repeat(n),
            ")".repeat(n)
        ),
        format!("class C {{ void m() {{ {}x(); }} }}", "if (a) ".repeat(n)),
        format!(
            "class C {{ void m() {{ if (a) x(); {} }} }}",
            "else if (b) y(); ".repeat(n)
        ),
        format!("class C {{ void m() {{ {} }} }}", "{".repeat(n)),
        format!("class C {{ void m() {{ x = a{}; }} }}", ".b".repeat(n)),
        format!("class C {{ void m() {{ x = a{}; }} }}", " + a".repeat(n)),
        format!("class C {{ {} }}", "class D { ".repeat(n)),
        format!(
            "class C {{ void m() {{ x = [SELECT {} Id FROM A{} FROM B]; }} }}",
            "(SELECT ".repeat(n),
            ")".repeat(n)
        ),
    ] {
        let t = parse_tree(&src);
        assert_eq!(t.rebuild(&src).len(), src.len());
    }
}

#[test]
fn incremental_block_reparse_matches_full() {
    let src = "class C {\n void a() { Integer x = 1; x++; }\n void b() { String s = 'q'; if (s != null) { s += 'r'; } }\n}";
    let mut doc = Document::open(src.to_string());
    let at = src.find("s += 'r'").unwrap() as u32;
    let how = edit(&mut doc, at, at + 1, "t");
    assert!(matches!(how, Reparse::Block { .. }), "{how:?}");
    let full = parse_tree(&doc.text);
    assert_eq!(doc.tree.debug(&doc.text), full.debug(&doc.text));
    assert_eq!(doc.tree.node_parent, full.node_parent);
    assert_eq!(doc.tree.node_end, full.node_end);
    assert_eq!(doc.tree.tok_start, full.tok_start);
    // An edit that opens a comment cannot stay in the block.
    let at = doc.text.find("x++").unwrap() as u32;
    assert_eq!(edit(&mut doc, at, at, "/*"), Reparse::Full);
}

#[test]
fn typing_an_incomplete_statement_reparses_only_its_block() {
    let src = "class C {\n void a() { Integer x = 1; }\n void b() { String s = 'q'; s += 'r'; }\n}";
    let mut doc = Document::open(src.to_string());
    // Most steps leave `b`'s body with a syntax error, as typing does.
    let mut with_errors = 0;
    for typed in ["x", ".", "y(", "1", ","] {
        let at = doc.text.find(" s += 'r'").unwrap() as u32;
        let how = edit(&mut doc, at, at, typed);
        assert!(matches!(how, Reparse::Block { .. }), "{typed}: {how:?}");
        let fresh = parse_tree(&doc.text);
        with_errors += usize::from(!fresh.errors.is_empty());
        assert_eq!(doc.tree.debug(&doc.text), fresh.debug(&doc.text), "{typed}");
        assert_eq!(doc.tree.node_parent, fresh.node_parent);
        assert_eq!(doc.tree.node_end, fresh.node_end);
        assert_eq!(doc.tree.node_first_tok, fresh.node_first_tok);
        assert_eq!(doc.tree.node_tok_end, fresh.node_tok_end);
        assert_eq!(doc.tree.tok_start, fresh.tok_start);
        let (mut spliced, mut fresh) = (doc.tree.errors.clone(), fresh.errors);
        spliced.sort_unstable();
        fresh.sort_unstable();
        assert_eq!(spliced, fresh, "{typed}");
    }
    assert!(with_errors >= 3, "{with_errors} steps with errors");
    // A brace opened and not closed leaves the block without its own `}`.
    let at = doc.text.find(" s += 'r'").unwrap() as u32;
    assert_eq!(edit(&mut doc, at, at, " if (s) {"), Reparse::Full);
    assert_eq!(
        doc.tree.debug(&doc.text),
        parse_tree(&doc.text).debug(&doc.text)
    );
}

#[test]
fn incremental_edit_of_an_incomplete_method_matches_fresh_parse() {
    // The missing method brace makes the original block uncertain. Repairing
    // it must use the same recovered tree as a fresh parse, rather than
    // retaining the old malformed method shape.
    let source = "class C { void broken() { if (ready { work(); }";
    let mut doc = Document::open(source.to_string());
    let at = doc.text.len() as u32;
    assert_eq!(edit(&mut doc, at, at, " }"), Reparse::Full);

    let fresh = parse_tree(&doc.text);
    assert_eq!(doc.tree.debug(&doc.text), fresh.debug(&doc.text));
    assert_eq!(doc.tree.rebuild(&doc.text), doc.text);
}

#[test]
fn corpus_grammar_gaps() {
    for s in [
        "x = (a * .01).setScale(2);",
        "if (a <> b) {}",
        "insert as user acc;",
        "update as system recs.values();",
        "delete as system [SELECT Id FROM A];",
    ] {
        let src = body(s);
        let t = parse_tree(&src);
        assert!(t.errors.is_empty(), "{s}: {:?} {}", t.errors, t.debug(&src));
    }
    let s = stmt("x = a <> .5;");
    assert!(s.contains("(BIN_EXPR (NAME_REF a) <> (LITERAL .5))"), "{s}");
}

#[test]
fn recovery_keeps_later_structure() {
    // A method missing its `}`: the next member is still a method, and its locals are read.
    let src = "class C {\n void a() {\n Integer x = 1;\n public void b(String p) {\n String y = p;\n use(y);\n }\n}";
    let t = parse_tree(src);
    assert!(
        t.debug(src).matches("METHOD_DECL").count() == 2,
        "{}",
        t.debug(src)
    );
    assert!(t.debug(src).contains("(DECLARATOR y"), "{}", t.debug(src));
    // An unclosed call, a missing `;` and a half-typed query do not hide the next statement.
    // (A query missing `]` runs to the next `;` or `}`: "[SELECT Id, FROM ;".)
    for broken in [
        "foo(a, b",
        "Integer z = 1",
        "List<A> q = [SELECT Id, FROM ;",
        "if (a {",
        "x = (1 + ;",
        "x = a.;",
        "for (A a : as) {",
    ] {
        let src = format!(
            "class C {{\n void m(Integer p) {{\n {broken}\n Integer k = p;\n use(k);\n }}\n}}"
        );
        let t = parse_tree(&src);
        assert_eq!(t.rebuild(&src), src);
        assert!(
            t.debug(&src).contains("(DECLARATOR k"),
            "{broken}: {}",
            t.debug(&src)
        );
    }
}

#[test]
fn an_unclosed_query_ends_where_apex_resumes() {
    // Found by retyping corpus code: a query being typed took in the next
    // method (`@IsTest private static void ...`) or the next statements.
    for typed in [
        "[",
        "[SEL",
        "[SELECT Id, Na",
        "[SELECT Id FROM A WHERE B = :x",
    ] {
        for (next, kept) in [
            (
                "\n\n @IsTest\n private static void n() { use(GUEST); }",
                "(TYPE_REF void) n (PARAM_LIST",
            ),
            ("\n public void n() { }", "(TYPE_REF void) n (PARAM_LIST"),
            (
                "\n if (p > 0) { use(p); }\n return a;\n }",
                "(RETURN_STMT return",
            ),
            (
                "\n for (A b : as) { use(b); }\n return a;\n }",
                "(RETURN_STMT return",
            ),
            (
                "\n try { use(p); } catch (Exception e) { }\n }",
                "(TRY_STMT try",
            ),
        ] {
            let src = format!("class C {{\n void m(Integer p) {{\n List<A> a = {typed}{next}\n}}");
            let t = parse_tree(&src);
            assert_eq!(t.rebuild(&src), src);
            let d = t.debug(&src);
            assert!(d.contains(kept), "{typed} {next}: {d}");
            assert!(!d.contains("(ERROR }"), "{typed} {next}: {d}");
        }
    }
}

#[test]
fn complete_queries_keep_the_words_apex_shares_with_soql() {
    for query in [
        "[SELECT Id FROM A WHERE B = null AND C = true AND D != false]",
        "[SELECT Id FROM A WHERE Id = :p FOR UPDATE]",
        "[SELECT Id FROM A FOR VIEW]",
        "[SELECT TYPEOF What WHEN Account THEN Phone ELSE Name END FROM Event]",
        "[SELECT Id FROM A WITH SECURITY_ENFORCED]",
        "[SELECT Id FROM A WHERE Id IN :new Set<Id>{ p }]",
        "[FIND 'Acme*' IN ALL FIELDS RETURNING Account(Id WHERE Name != null) UPDATE TRACKING]",
        "[FIND :term IN NAME FIELDS RETURNING Contact(Id ORDER BY Name LIMIT 5) WITH SNIPPET]",
    ] {
        let src = body(&format!("List<SObject> a = {query}; return a;"));
        let t = parse_tree(&src);
        assert!(t.errors.is_empty(), "{query}: {:?}", t.errors);
        let d = t.debug(&src);
        assert!(d.contains("(RETURN_STMT return"), "{query}: {d}");
    }
}

#[test]
fn an_unclosed_argument_list_ends_before_the_next_statement() {
    // Found by retyping corpus code: `new T(` took in `t.x = record;` as an
    // argument, out of the local's scope, so `t` resolved as a type.
    for typed in ["new C.R(", "make(", "make(a,", "this.make(a, "] {
        for (next, kept) in [
            (
                "\n r.x = p;",
                "(EXPR_STMT (ASSIGN_EXPR (FIELD_EXPR (NAME_REF r) . x) =",
            ),
            (
                "\n Integer y = p;",
                "(LOCAL_VAR_STMT (TYPE_REF Integer) (DECLARATOR y =",
            ),
            ("\n y += p;", "(EXPR_STMT (ASSIGN_EXPR (NAME_REF y) +="),
            ("\n return r;", "(RETURN_STMT return (NAME_REF r) ;)"),
            ("\n if (p > 0) { r = null; }", "(IF_STMT if"),
        ] {
            let src = format!(
                "class C {{\n void m(Integer p) {{\n Object r = {typed}{next}\n use(r);\n }}\n void n() {{ }}\n}}"
            );
            let t = parse_tree(&src);
            assert_eq!(t.rebuild(&src), src);
            let d = t.debug(&src);
            assert!(d.contains(kept), "{typed} {next}: {d}");
            assert!(
                d.contains("(TYPE_REF void) n (PARAM_LIST"),
                "{typed} {next}: {d}"
            );
            assert!(!d.contains("(ERROR }"), "{typed} {next}: {d}");
        }
    }
    // A closed list keeps an assignment argument, and a field assignment.
    for (call, kept) in [
        (
            "use(x = 1);",
            "(ARG_LIST ( (ASSIGN_EXPR (NAME_REF x) = (LITERAL 1)) ))",
        ),
        (
            "Account a = new Account(Name = 'x');",
            "(FIELD_ASSIGN Name = (LITERAL 'x'))",
        ),
    ] {
        let d = tree_of(&body(call));
        assert!(d.contains(kept), "{call}: {d}");
    }
}

#[test]
fn a_half_typed_type_argument_leaves_the_next_statement_a_statement() {
    // Found by retyping corpus code: in `new Map<String,` the type argument
    // read `try` as a type, and the `try` block became an initializer list.
    for typed in ["new Map<String,", "new Map<String, ", "new List<"] {
        for next in [
            "try { use(p); } catch (Exception e) { }",
            "if (p > 0) { use(p); }",
            "return x;",
        ] {
            let src = format!(
                "class C {{\n void m(Integer p) {{\n Object x = {typed}\n {next}\n return x;\n }}\n void n() {{ }}\n}}"
            );
            let t = parse_tree(&src);
            assert_eq!(t.rebuild(&src), src);
            let d = t.debug(&src);
            assert!(d.contains("(RETURN_STMT return"), "{typed} {next}: {d}");
            assert!(
                d.contains("(TYPE_REF void) n (PARAM_LIST"),
                "{typed} {next}: {d}"
            );
            for wrong in ["INIT_LIST", "FIELD_DECL", "CONSTRUCTOR_DECL", "(ERROR }"] {
                assert!(!d.contains(wrong), "{typed} {next}: {d}");
            }
        }
    }
}

#[test]
fn a_half_typed_new_leaves_the_next_statement_a_statement() {
    // Found by retyping corpus code: `try {` read as a type with an initializer
    // list ended the method early; `catch` became a constructor and `return x;`
    // a field.
    for next in [
        "try { use(p); } catch (Exception e) { }",
        "if (p > 0) { use(p); }",
        "for (A a : as) { use(a); }",
    ] {
        let src = format!(
            "class C {{\n void m(Integer p) {{\n Object x = new\n {next}\n return x;\n }}\n void n() {{ }}\n}}"
        );
        let t = parse_tree(&src);
        assert_eq!(t.rebuild(&src), src);
        let d = t.debug(&src);
        assert!(d.contains("(RETURN_STMT return"), "{next}: {d}");
        for wrong in ["FIELD_DECL", "CONSTRUCTOR_DECL", "(ERROR }"] {
            assert!(!d.contains(wrong), "{next}: {d}");
        }
    }
}

#[test]
fn a_comparison_in_an_unclosed_argument_list_is_not_an_assignment() {
    // `>=` lexes as `>` and `=`; the `=` is no sign of the next statement.
    for (src, kept) in [
        (
            "class C { void m() { assert(a.b >= c && a.b ",
            "(ARG_LIST ( (BIN_EXPR (BIN_EXPR (FIELD_EXPR (NAME_REF a) . b) >= (NAME_REF c)) &&",
        ),
        (
            "class C { void m() { assert(a >= c\n }\n void n() { } }",
            "(ARG_LIST ( (BIN_EXPR (NAME_REF a) >= (NAME_REF c)))",
        ),
    ] {
        let src = src.replace("\\n", "\n");
        let t = parse_tree(&src);
        assert_eq!(t.rebuild(&src), src);
        let d = t.debug(&src);
        assert!(d.contains(kept), "{src}: {d}");
    }
    // `>>=` is an assignment: the next statement.
    let src = "class C {\n void m() {\n use(\n x >>= 2;\n }\n}";
    let d = parse_tree(src).debug(src);
    assert!(
        d.contains("(EXPR_STMT (ASSIGN_EXPR (NAME_REF x) >>="),
        "{d}"
    );
}

#[test]
fn a_name_being_typed_that_spells_a_keyword_stays_an_argument() {
    // `Do` of `DonationSelector`, at the end of the text.
    let src = "class C { void m() { s = (D) Test.createStub(Do";
    let d = parse_tree(src).debug(src);
    assert!(d.contains("(ARG_LIST ( (NAME_REF Do)"), "{d}");
    // Without its statement's shape, a keyword is no statement either.
    let src = "class C {\n void m() {\n make(do\n }\n}";
    let d = parse_tree(src).debug(src);
    assert!(!d.contains("DO_STMT"), "{d}");
    // With it, the list ends before the statement.
    let src = "class C {\n void m() {\n make(\n do { x(); } while (y);\n }\n}";
    let d = parse_tree(src).debug(src);
    assert!(d.contains("(DO_STMT do"), "{d}");
}

#[test]
fn a_member_after_an_unfinished_expression_stays_a_member() {
    for unfinished in ["if (x.", "if (", "if (a) { use(x.", "y = x.", "while (x."] {
        let d = tree_of(&format!(
            "class C {{ void m() {{ {unfinished}\n public void next() {{}} void last() {{}} }}"
        ));
        assert_eq!(d.matches("(METHOD_DECL").count(), 3, "{unfinished}: {d}");
    }
    // A member may be named like a modifier's word where no declaration follows.
    assert!(stmt("x = y.global;").contains("(FIELD_EXPR (NAME_REF y) . global)"));
}

#[test]
fn an_unclosed_query_ends_before_a_declaration_or_another_query() {
    for next in [
        "List<Contact> c = [SELECT Id FROM Contact];",
        "Contact[] c = [SELECT Id FROM Contact];",
        "Contact c = [SELECT Id FROM Contact];",
        "c = [SELECT Id FROM Contact];",
        "Map<Id, Contact> c = byId;",
        "List<Contact> c;",
    ] {
        let d = tree_of(&body(&format!(
            "x = [SELECT Name FROM Account WHERE\n{next}"
        )));
        assert!(!d.contains("(SOQL_GROUP"), "{next}: {d}");
        assert_eq!(d.matches("_STMT").count(), 2, "{next}: {d}");
    }
    // A comparison is still the query's.
    let d =
        stmt("x = [SELECT Id FROM Account WHERE NOT Name = 'a' AND Size__c < 3 AND Total__c > 4];");
    assert!(!d.contains("ERROR"), "{d}");
}
