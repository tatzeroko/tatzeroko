use std::fmt::Write;

use super::{Rank, Scratch, SymbolKey, WorkspaceSymbol, is_word_start, matches_word_starts};
use crate::semantic_db::{
    DependencySpec, MemberKind, PackageUnit, ProjectSpec, Schema, SchemaObject, SymbolKind,
    WorkspaceIndex, WorkspaceLayout, answer,
};

fn project(root: &str, namespace: &str, units: &[&str]) -> ProjectSpec {
    ProjectSpec {
        root: root.into(),
        namespace: namespace.into(),
        units: units
            .iter()
            .map(|&root| PackageUnit {
                root: root.into(),
                ..PackageUnit::default()
            })
            .collect(),
    }
}

fn layout(projects: Vec<ProjectSpec>) -> WorkspaceLayout {
    WorkspaceLayout {
        projects,
        ..WorkspaceLayout::default()
    }
}

/// Name, kind, container and project of each symbol, in order.
fn listed(index: &WorkspaceIndex, query: &str) -> Vec<String> {
    let symbols = index.workspace_symbols(query, 256);
    assert!(symbols.complete);
    symbols.items.iter().map(describe).collect()
}

fn describe(symbol: &WorkspaceSymbol) -> String {
    let mut line = format!("{:?} {}", symbol.kind, symbol.name);
    if let Some(container) = &symbol.container {
        write!(line, " in {container}").expect("a string takes any text");
    }
    if let Some(project) = &symbol.project {
        write!(line, " @{project}").expect("a string takes any text");
    }
    if !symbol.namespace.is_empty() {
        write!(line, " ns {}", symbol.namespace).expect("a string takes any text");
    }
    if let Some(directory) = &symbol.package_directory {
        write!(line, " dir {directory}").expect("a string takes any text");
    }
    line
}

/// The UTF-16 text at a symbol's name.
fn name_at(text: &str, symbol: &WorkspaceSymbol) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let start = symbol.name_offset as usize;
    String::from_utf16(&units[start..start + symbol.name.encode_utf16().count()])
        .expect("whole characters")
}

fn rank(query: &str, name: &str) -> Option<Rank> {
    super::Matcher::new(query).rank(name, &mut Scratch::default())
}

#[test]
fn ranks_exact_then_prefix_then_word_starts_then_subsequence() {
    assert_eq!(rank("account", "Account"), Some(Rank::Exact));
    assert_eq!(rank("Acc", "AccountService"), Some(Rank::Prefix));
    assert_eq!(rank("AS", "AccountService"), Some(Rank::WordStarts));
    assert_eq!(rank("accser", "AccountService"), Some(Rank::WordStarts));
    assert_eq!(rank("ser", "AccountService"), Some(Rank::WordStarts));
    assert_eq!(rank("rvice", "AccountService"), Some(Rank::Subsequence));
    assert_eq!(rank("acsv", "AccountService"), Some(Rank::Subsequence));
    assert_eq!(rank("sa", "AccountService"), None);
    assert_eq!(rank("x", "AccountService"), None);
    // White space is dropped, so a query typed with spaces still matches.
    assert_eq!(rank("acc ser", "AccountService"), Some(Rank::WordStarts));
    assert_eq!(rank("", "AccountService"), Some(Rank::Prefix));
    // Case is ignored as Apex ignores it: in ASCII letters only.
    assert_eq!(rank("é", "Café"), Some(Rank::Subsequence));
    assert_eq!(rank("É", "Café"), None);
}

#[test]
fn finds_word_starts_where_a_first_alignment_fails() {
    // `A` first fits at 0, but `c` then neither continues it nor starts a
    // word; the second `A` with its `c` does.
    assert!(matches_word_starts(
        &['a', 'c'],
        "AbAc",
        &mut Scratch::default()
    ));
    assert!(!matches_word_starts(
        &['b', 'c'],
        "AbAc",
        &mut Scratch::default()
    ));
}

#[test]
fn starts_words_at_capitals_underscores_and_numbers() {
    let starts = |name: &str| -> String {
        let chars: Vec<char> = name.chars().collect();
        (0..chars.len())
            .filter(|&at| is_word_start(&chars, at))
            .map(|at| chars[at])
            .collect()
    };
    assert_eq!(starts("AccountService"), "AS");
    assert_eq!(starts("HTTPRequest"), "HR");
    assert_eq!(starts("my_field__c"), "mfc");
    assert_eq!(starts("Base64Encoder"), "B6E");
    assert_eq!(starts("getURL"), "gU");
}

#[test]
fn orders_equal_ranks_by_project_root_then_key() {
    // The nested project's file sorts before the outer project's by path,
    // but its root after the outer root.
    let index = WorkspaceIndex::from_files(
        layout(vec![
            project(
                "/w/outer/force-app/nested",
                "",
                &["/w/outer/force-app/nested/src"],
            ),
            project("/w/outer", "", &["/w/outer/force-app"]),
        ]),
        [
            ("/w/outer/force-app/zz/Helper.cls", "public class Helper {}"),
            (
                "/w/outer/force-app/nested/src/Helper.cls",
                "public class Helper {}",
            ),
            (
                "/w/outer/force-app/aa/Helpers.cls",
                "public class Helpers {}",
            ),
        ],
    );
    assert_eq!(
        listed(&index, "helper"),
        [
            "Class Helper @/w/outer dir /w/outer/force-app",
            "Class Helper @/w/outer/force-app/nested dir /w/outer/force-app/nested/src",
            "Class Helpers @/w/outer dir /w/outer/force-app",
        ]
    );
}

#[test]
fn lists_every_project_with_its_namespace_and_package_directory() {
    let index = WorkspaceIndex::from_files(
        layout(vec![
            project("/w/alpha", "", &["/w/alpha/force-app"]),
            project("/w/beta", "beta", &["/w/beta/force-app"]),
            project("/w/gamma", "", &["/w/gamma/force-app"]),
        ]),
        [
            (
                "/w/alpha/force-app/Util.cls",
                "public class Util { public void go() {} }",
            ),
            (
                "/w/beta/force-app/Util.cls",
                "global class Util { global void go() {} }",
            ),
            ("/w/gamma/force-app/Gamma.cls", "public class Gamma {}"),
            ("/w/loose/Util.cls", "public class Util {}"),
            ("/w/gamma/other/Util.cls", "public class Util {}"),
        ],
    );
    assert_eq!(
        listed(&index, "Util"),
        [
            "Class Util @/w/alpha dir /w/alpha/force-app",
            "Class Util @/w/beta ns beta dir /w/beta/force-app",
            "Class Util @/w/gamma",
            "Class Util",
        ]
    );
    assert_eq!(
        listed(&index, "go"),
        [
            "Method go in Util @/w/alpha dir /w/alpha/force-app",
            "Method go in Util @/w/beta ns beta dir /w/beta/force-app",
        ]
    );
}

#[test]
fn lists_every_project_whether_or_not_resolution_crosses_projects() {
    // `cross_project_apex` decides what a name in a file resolves to; a
    // workspace symbol query is asked from no file, so it lists alike.
    let files = [
        ("/w/a/Util.cls", "public class Util {}"),
        ("/w/b/Util.cls", "public class Util {}"),
    ];
    let listing = |cross_project_apex| {
        let layout = WorkspaceLayout {
            cross_project_apex,
            ..layout(vec![project("/w/a", "", &[]), project("/w/b", "", &[])])
        };
        listed(&WorkspaceIndex::from_files(layout, files), "Util")
    };
    assert_eq!(listing(false), ["Class Util @/w/a", "Class Util @/w/b"]);
    assert_eq!(listing(true), listing(false));
}

#[test]
fn lists_a_file_under_overlapping_package_directories_once() {
    let index = WorkspaceIndex::from_files(
        layout(vec![project(
            "/w",
            "",
            &["/w/force-app", "/w/force-app/feature"],
        )]),
        [("/w/force-app/feature/Widget.cls", "public class Widget {}")],
    );
    assert_eq!(
        listed(&index, "Widget"),
        ["Class Widget @/w dir /w/force-app/feature"]
    );
}

#[test]
fn names_containers_inner_types_triggers_and_every_member_kind() {
    let text = "public class Outer {\n\
        Integer count, total;\n\
        public String label { get; set; }\n\
        public Outer() {}\n\
        void run(Integer times) {}\n\
        enum Mode { FAST, SLOW }\n\
        class Inner { void step() {} }\n\
    }";
    let trigger = "trigger AccountTrigger on Account (before insert) {}";
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/Outer.cls", text),
            ("/w/AccountTrigger.trigger", trigger),
        ],
    );
    let all = index.workspace_symbols("", 256);
    assert!(all.complete);
    assert_eq!(
        all.items.iter().map(describe).collect::<Vec<_>>(),
        [
            "Trigger AccountTrigger",
            "Class Outer",
            "Field count in Outer",
            "Field total in Outer",
            "Property label in Outer",
            "Constructor Outer in Outer",
            "Method run in Outer",
            "Class Inner in Outer",
            "Method step in Outer.Inner",
            "Enum Mode in Outer",
            "EnumValue FAST in Outer.Mode",
            "EnumValue SLOW in Outer.Mode",
        ]
    );
    for symbol in &all.items {
        let source = if symbol.file.ends_with(".trigger") {
            trigger
        } else {
            text
        };
        assert_eq!(name_at(source, symbol), symbol.name);
    }
    assert_eq!(all.items[0].kind, SymbolKind::Trigger);
}

#[test]
fn caps_the_answer_and_says_so() {
    let classes: Vec<_> = (0..10)
        .map(|n| {
            (
                format!("/w/C{n}.cls"),
                format!("public class C{n} {{ void c{n}() {{}} }}"),
            )
        })
        .collect();
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        classes
            .iter()
            .map(|(path, text)| (path.as_str(), text.as_str())),
    );
    let all = index.workspace_symbols("c", 256);
    assert_eq!((all.items.len(), all.complete), (20, true));
    let capped = index.workspace_symbols("c", 5);
    assert!(!capped.complete);
    assert_eq!(capped.items, all.items[..5]);
    let exact = index.workspace_symbols("c", 20);
    assert_eq!((exact.items.len(), exact.complete), (20, true));
    let none = index.workspace_symbols("c", 0);
    assert_eq!((none.items.len(), none.complete), (0, false));
    let unmatched = index.workspace_symbols("zzz", 0);
    assert_eq!((unmatched.items.len(), unmatched.complete), (0, true));
}

#[test]
fn keeps_the_best_when_capped() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/a/Xaccount.cls", "public class Xaccount {}"),
            ("/w/b/AccountService.cls", "public class AccountService {}"),
            ("/w/c/Account.cls", "public class Account {}"),
        ],
    );
    let capped = index.workspace_symbols("account", 2);
    assert!(!capped.complete);
    assert_eq!(
        capped.items.iter().map(describe).collect::<Vec<_>>(),
        ["Class Account", "Class AccountService"]
    );
}

#[test]
fn answers_alike_whatever_the_order_of_edits() {
    let files = [
        ("/w/b/B.cls", "public class B { void alpha() {} }"),
        (
            "/w/a/A.cls",
            "public class A { void alpha() {} class Alpha {} }",
        ),
        ("/w/c/Alpha.cls", "public class Alpha {}"),
    ];
    let fresh = WorkspaceIndex::from_files(WorkspaceLayout::default(), files);
    let mut edited = WorkspaceIndex::default();
    for (path, text) in files.iter().rev() {
        edited.update_file(path, "public class Placeholder {}");
        edited.update_file(path, text);
    }
    edited.update_file("/w/d/Gone.cls", "public class AlphaGone {}");
    edited.remove_file("/w/d/Gone.cls");
    assert_eq!(
        edited.workspace_symbols("alpha", 256),
        fresh.workspace_symbols("alpha", 256)
    );
    assert_eq!(
        edited.workspace_symbols("", 3),
        fresh.workspace_symbols("", 3)
    );
}

#[test]
fn looks_a_symbol_up_again_by_its_key() {
    let path = "/w/Shapes.cls";
    let text = "public class Shapes { void draw(Integer a) {} void draw(String s) {} }";
    let mut index = WorkspaceIndex::from_files(WorkspaceLayout::default(), [(path, text)]);
    let symbols = index.workspace_symbols("draw", 256).items;
    let string_draw = symbols[1].key.clone();
    assert_eq!(
        string_draw
            .member
            .as_ref()
            .map(|member| member.parameters.clone()),
        Some(Some(vec!["String".to_owned()]))
    );
    assert_eq!(
        index.workspace_symbol(&string_draw).as_ref(),
        Some(&symbols[1])
    );

    // Text before moves the offset, not the key.
    let moved = format!("\n\n{text}");
    index.update_file(path, &moved);
    let found = index
        .workspace_symbol(&string_draw)
        .expect("still declared");
    assert_eq!(found.name_offset, symbols[1].name_offset + 2);
    assert_eq!(name_at(&moved, &found), "draw");

    // An overload inserted before moves the ordinal; the parameters still
    // name the member.
    let inserted =
        "public class Shapes { void draw() {} void draw(Integer a) {} void draw(String s) {} }";
    index.update_file(path, inserted);
    let found = index
        .workspace_symbol(&string_draw)
        .expect("still declared");
    assert_eq!(
        found.key.member.as_ref().map(|member| member.ordinal),
        Some(2)
    );
    assert_eq!(
        &inserted[found.name_offset as usize..][..16],
        "draw(String s) {"
    );

    // Two members with the key's parameters: the files do not say which.
    index.update_file(
        path,
        "public class Shapes { void draw(String a) {} void draw(Integer b) {} void draw(String s) {} }",
    );
    let moved_key = SymbolKey {
        member: string_draw.member.clone().map(|mut member| {
            member.ordinal = 1;
            member
        }),
        ..string_draw.clone()
    };
    assert_eq!(index.workspace_symbol(&moved_key), None);

    index.remove_file(path);
    assert_eq!(index.workspace_symbol(&string_draw), None);
    let type_key = SymbolKey {
        member: None,
        ..string_draw
    };
    assert_eq!(index.workspace_symbol(&type_key), None);
}

#[test]
fn looks_up_a_type_and_a_field() {
    let path = "/w/Box.cls";
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [(path, "public class Box { class Lid { Integer size; } }")],
    );
    for symbol in index.workspace_symbols("", 256).items {
        assert_eq!(index.workspace_symbol(&symbol.key).as_ref(), Some(&symbol));
    }
    let size = &index.workspace_symbols("size", 256).items[0];
    assert_eq!(
        size.key
            .member
            .as_ref()
            .map(|member| (member.kind, member.parameters.clone())),
        Some((MemberKind::Field, None))
    );
}

/// Objects an org describes; asking for any is a failure here.
struct OrgObjects;

impl Schema for OrgObjects {
    fn object(&self, name: &str, _: &str) -> Option<SchemaObject> {
        panic!("workspace symbols asked for the org's {name}")
    }

    fn child_relationship(&self, parent: &str, _: &str, _: &str) -> Option<String> {
        panic!("workspace symbols asked for the org's {parent}")
    }

    fn object_names(&self, _: &str) -> Vec<String> {
        panic!("workspace symbols asked for the org's objects")
    }

    fn child_relationship_names(&self, parent: &str, _: &str) -> Vec<String> {
        panic!("workspace symbols asked for the org's {parent}")
    }
}

#[test]
fn never_reads_the_org_schema() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [(
            "/w/AccountTrigger.trigger",
            "trigger AccountTrigger on Account (before insert) {}",
        )],
    );
    let answered = answer(
        &index,
        &OrgObjects,
        r#"{"kind":"workspaceSymbols","query":"Account","limit":256}"#,
        "".into(),
    )
    .expect("a known question");
    assert!(answered.contains("AccountTrigger"));
    assert_eq!(answered.matches(r#""name":"#).count(), 1);
}

#[test]
fn crosses_as_json() {
    let mut index = WorkspaceIndex::new(layout(vec![ProjectSpec {
        root: "/w".into(),
        namespace: "ns".into(),
        units: vec![PackageUnit {
            root: "/w/app".into(),
            package_name: Some("App".into()),
            dependencies: vec![DependencySpec::name("Core")],
            ..PackageUnit::default()
        }],
    }]));
    let text = "public class C { void m(Integer a) {} }";
    index.update_file("/w/app/C.cls", text);
    let ask = |question: &str, text: &str| {
        answer(&index, &OrgObjects, question, text.into()).expect("a known question")
    };
    assert_eq!(
        ask(r#"{"kind":"workspaceSymbols","query":"m","limit":1}"#, ""),
        r#"{"items":[{"key":{"file":"/w/app/C.cls","path":["c"],"member":{"kind":"method","name":"m","ordinal":0,"parameters":["Integer"]}},"kind":"method","name":"m","container":"C","project":"/w","namespace":"ns","packageDirectory":"/w/app","file":"/w/app/C.cls","nameOffset":22}],"complete":true}"#
    );
    assert_eq!(
        ask(
            r#"{"kind":"workspaceSymbol","key":{"file":"/w/app/C.cls","path":["c"]}}"#,
            ""
        ),
        r#"{"key":{"file":"/w/app/C.cls","path":["c"]},"kind":"class","name":"C","project":"/w","namespace":"ns","packageDirectory":"/w/app","file":"/w/app/C.cls","nameOffset":13}"#
    );
    assert_eq!(
        ask(
            r#"{"kind":"workspaceSymbol","key":{"file":"/w/app/D.cls","path":["d"]}}"#,
            ""
        ),
        "null"
    );
    assert_eq!(
        ask(r#"{"kind":"holdsText","file":"/w/app/C.cls"}"#, text),
        "true"
    );
    assert_eq!(
        ask(
            r#"{"kind":"holdsText","file":"/w/app/C.cls"}"#,
            "class C {}"
        ),
        "false"
    );
    assert_eq!(
        ask(r#"{"kind":"holdsText","file":"/w/app/D.cls"}"#, text),
        "false"
    );
}

#[test]
fn compares_parameter_types_without_ascii_case() {
    let path = "/w/Same.cls";
    let before = "public class Same { void m(Integer b) {} void m(String s) {} }";
    let mut index = WorkspaceIndex::from_files(WorkspaceLayout::default(), [(path, before)]);
    let key = index.workspace_symbols("m", 256).items[1].key.clone();

    let lower = "public class Same { void m(Integer b) {} void m(string s) {} }";
    index.update_file(path, lower);
    let found = index
        .workspace_symbol(&key)
        .expect("a case-only change keeps the member");
    assert_eq!(&lower[found.name_offset as usize..][..11], "m(string s)");

    index.update_file(
        path,
        "public class Same { void m(string a) {} void m(Integer b) {} void m(String s) {} }",
    );
    assert!(
        index.workspace_symbol(&key).is_none(),
        "two members of the same signature, ASCII case aside, are ambiguous"
    );
}
