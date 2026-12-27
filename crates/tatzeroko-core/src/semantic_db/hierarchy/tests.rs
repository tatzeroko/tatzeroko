use super::{Implementations, Subtypes, Supertypes};
use crate::semantic_db::{
    ClassifiedItem, DependencySpec, NoSchema, PackageUnit, ProjectSpec, SymbolKey, WorkspaceIndex,
    WorkspaceLayout, answer,
};

fn key(file: &str, path: &[&str]) -> SymbolKey {
    SymbolKey {
        file: file.into(),
        path: path.iter().map(|name| (*name).to_owned()).collect(),
        member: None,
    }
}

/// Container and name of each item, in order.
fn names(items: &[ClassifiedItem]) -> Vec<String> {
    items
        .iter()
        .map(|found| {
            assert_eq!(found.class, crate::semantic_db::Certainty::Confirmed);
            match &found.item.container {
                Some(container) => format!("{container}.{}", found.item.name),
                None => found.item.name.clone(),
            }
        })
        .collect()
}

fn supertypes(index: &WorkspaceIndex, file: &str, path: &[&str]) -> Supertypes {
    index.supertypes(&key(file, path)).expect("a type")
}

fn subtypes(index: &WorkspaceIndex, file: &str, path: &[&str]) -> Subtypes {
    index.subtypes(&key(file, path)).expect("a type")
}

/// The implementations of the type declared at the first `name` in `file`.
fn implementations(index: &WorkspaceIndex, file: &str, text: &str, name: &str) -> Implementations {
    let byte = text.find(name).expect("the name in the text");
    let offset = text[..byte].encode_utf16().count() as u32;
    index
        .implementations_at(&NoSchema, file, text, offset)
        .expect("a type")
}

const CHAIN: [(&str, &str); 7] = [
    ("/w/Base.cls", "public virtual class Base {}"),
    ("/w/Mid.cls", "public virtual class Mid extends Base {}"),
    ("/w/Leaf.cls", "public class Leaf extends Mid {}"),
    ("/w/Shape.cls", "public interface Shape {}"),
    (
        "/w/Colored.cls",
        "public interface Colored extends Shape {}",
    ),
    (
        "/w/Circle.cls",
        "public abstract class Circle implements Shape {}",
    ),
    (
        "/w/Square.cls",
        "public class Square extends Leaf implements Colored {}",
    ),
];

fn chain() -> WorkspaceIndex {
    WorkspaceIndex::from_files(WorkspaceLayout::default(), CHAIN)
}

#[test]
fn one_level_up_and_down_a_chain() {
    let index = chain();
    let leaf = supertypes(&index, "/w/Leaf.cls", &["leaf"]);
    assert_eq!(names(&leaf.items), ["Mid"]);
    assert!(leaf.complete);
    let square = supertypes(&index, "/w/Square.cls", &["square"]);
    assert_eq!(names(&square.items), ["Leaf", "Colored"]);
    assert!(square.complete);

    let base = subtypes(&index, "/w/Base.cls", &["base"]);
    assert_eq!(names(&base.items), ["Mid"]);
    assert!(base.complete);
    // An interface's subtypes are the interfaces that extend it and the
    // classes that implement it, in key order.
    let shape = subtypes(&index, "/w/Shape.cls", &["shape"]);
    assert_eq!(names(&shape.items), ["Circle", "Colored"]);
    assert!(shape.complete);
    assert_eq!(subtypes(&index, "/w/Square.cls", &["square"]).items, []);
}

#[test]
fn implementations_of_a_type_are_its_classes_at_any_depth() {
    let index = chain();
    let shape = implementations(&index, "/w/Shape.cls", CHAIN[3].1, "Shape");
    // Abstract classes included, interfaces left out.
    assert_eq!(names(&shape.items), ["Circle", "Square"]);
    assert!(shape.complete);
    let base = implementations(&index, "/w/Base.cls", CHAIN[0].1, "Base");
    assert_eq!(names(&base.items), ["Leaf", "Mid", "Square"]);

    // At a use as at the declaration.
    let at_use = implementations(&index, "/w/Square.cls", CHAIN[6].1, "Colored");
    assert_eq!(names(&at_use.items), ["Square"]);
}

#[test]
fn implementations_are_asked_at_one_type_or_member_only() {
    let text = "public class User { void run() { Integer count; } }";
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        CHAIN.into_iter().chain([("/w/User.cls", text)]),
    );
    for name in ["count", "Integer", "void"] {
        let byte = text.find(name).expect("in the text");
        let offset = text[..byte].encode_utf16().count() as u32;
        assert_eq!(
            index.implementations_at(&NoSchema, "/w/User.cls", text, offset),
            None,
            "{name}"
        );
    }
    // A member answers too; this one is private by default, so it has none.
    let byte = text.find("run").expect("in the text");
    let run = index
        .implementations_at(&NoSchema, "/w/User.cls", text, byte as u32)
        .expect("a member");
    assert_eq!(run.items, []);
    assert!(run.complete);
}

#[test]
fn inner_types_resolve_from_their_file_first() {
    let text = "public class Outer {
    public interface Inner {}
    public class Impl implements Inner {}
}";
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/Outer.cls", text),
            ("/w/Inner.cls", "public interface Inner {}"),
        ],
    );
    let impl_supertypes = supertypes(&index, "/w/Outer.cls", &["outer", "impl"]);
    assert_eq!(names(&impl_supertypes.items), ["Outer.Inner"]);
    assert_eq!(impl_supertypes.items[0].item.key.path, ["outer", "inner"]);
    let inner = subtypes(&index, "/w/Outer.cls", &["outer", "inner"]);
    assert_eq!(names(&inner.items), ["Outer.Impl"]);
    assert_eq!(subtypes(&index, "/w/Inner.cls", &["inner"]).items, []);
}

#[test]
fn platform_and_managed_supertypes_are_outside_as_written() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [(
            "/w/Job.cls",
            "public class Job implements Database.Batchable<SObject>, Schedulable, fflib.Missing {}",
        )],
    );
    let job = supertypes(&index, "/w/Job.cls", &["job"]);
    assert_eq!(job.items, []);
    assert_eq!(
        job.outside,
        [
            "Database.Batchable<SObject>",
            "Schedulable",
            "fflib.Missing"
        ]
    );
    assert!(!job.complete);
}

fn unit(root: &str, package: Option<&str>, dependencies: &[&str]) -> PackageUnit {
    PackageUnit {
        root: root.into(),
        package_name: package.map(str::to_owned),
        dependencies: dependencies
            .iter()
            .map(|&name| DependencySpec::name(name))
            .collect(),
        ..PackageUnit::default()
    }
}

fn project(root: &str, namespace: &str, units: Vec<PackageUnit>) -> ProjectSpec {
    ProjectSpec {
        root: root.into(),
        namespace: namespace.into(),
        units,
    }
}

#[test]
fn an_ambiguous_supertype_is_listed_with_its_candidates_and_leaves_both_ends_open() {
    // Sibling package directories of one project see each other undeclared,
    // so two of them declaring Util make Util ambiguous from a third.
    let layout = WorkspaceLayout {
        projects: vec![project(
            "/w",
            "",
            vec![
                unit("/w/a", Some("A"), &[]),
                unit("/w/b", Some("B"), &[]),
                unit("/w/c", Some("C"), &[]),
            ],
        )],
        ..WorkspaceLayout::default()
    };
    let index = WorkspaceIndex::from_files(
        layout,
        [
            ("/w/a/Util.cls", "public virtual class Util {}"),
            ("/w/b/Util.cls", "public virtual class Util {}"),
            ("/w/c/Child.cls", "public class Child extends Util {}"),
        ],
    );
    let child = supertypes(&index, "/w/c/Child.cls", &["child"]);
    assert_eq!(child.items, []);
    assert_eq!(child.ambiguous.len(), 1);
    assert_eq!(child.ambiguous[0].written, "Util");
    let files: Vec<_> = child.ambiguous[0]
        .candidates
        .iter()
        .map(|item| item.file.as_str())
        .collect();
    assert_eq!(files, ["/w/a/Util.cls", "/w/b/Util.cls"]);
    assert!(!child.complete);

    // Child may extend either Util: neither lists it, and neither is sure.
    for file in ["/w/a/Util.cls", "/w/b/Util.cls"] {
        let util = subtypes(&index, file, &["util"]);
        assert_eq!(util.items, [], "{file}");
        assert!(!util.complete, "{file}");
        let text = "public virtual class Util {}";
        assert!(!implementations(&index, file, text, "Util").complete);
    }
}

#[test]
fn a_cut_list_leaves_open_what_it_could_still_name() {
    let files = [
        ("/w/Base.cls", "public virtual class Base {}"),
        ("/w/Other.cls", "public virtual class Other {}"),
        ("/w/Runner.cls", "public interface Runner {}"),
        ("/w/Stopper.cls", "public interface Stopper {}"),
        (
            "/w/Cut.cls",
            "public class Cut extends Base implements Runner, {}",
        ),
    ];
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), files);
    let cut = supertypes(&index, "/w/Cut.cls", &["cut"]);
    assert_eq!(names(&cut.items), ["Base", "Runner"]);
    assert_eq!(cut.outside, Vec::<String>::new());
    assert!(!cut.complete);

    // Cut is listed below Runner already; another interface may follow in
    // its list, but a class cannot.
    assert!(subtypes(&index, "/w/Runner.cls", &["runner"]).complete);
    let stopper = subtypes(&index, "/w/Stopper.cls", &["stopper"]);
    assert_eq!(stopper.items, []);
    assert!(!stopper.complete);
    assert!(subtypes(&index, "/w/Other.cls", &["other"]).complete);

    // A cut extends clause may name any class it sees, and through it reach
    // any type that class inherits.
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/Runner.cls", "public interface Runner {}"),
            (
                "/w/Impl.cls",
                "public virtual class Impl implements Runner {}",
            ),
            ("/w/Open.cls", "public class Open extends {}"),
        ],
    );
    // Open cannot implement Runner directly through its extends clause.
    assert!(subtypes(&index, "/w/Runner.cls", &["runner"]).complete);
    // But it may extend Impl, and so implement Runner.
    let runner = implementations(
        &index,
        "/w/Runner.cls",
        "public interface Runner {}",
        "Runner",
    );
    assert_eq!(names(&runner.items), ["Impl"]);
    assert!(!runner.complete);
    assert!(!subtypes(&index, "/w/Impl.cls", &["impl"]).complete);
}

#[test]
fn a_cut_list_that_cannot_see_the_type_leaves_it_complete() {
    let layout = WorkspaceLayout {
        projects: vec![
            project("/a", "", vec![unit("/a/src", Some("A"), &[])]),
            project("/b", "", vec![unit("/b/src", Some("B"), &[])]),
        ],
        ..WorkspaceLayout::default()
    };
    let index = WorkspaceIndex::from_files(
        layout,
        [
            ("/a/src/Runner.cls", "public interface Runner {}"),
            ("/b/src/Cut.cls", "public class Cut implements Stopper, {}"),
        ],
    );
    assert!(subtypes(&index, "/a/src/Runner.cls", &["runner"]).complete);
}

#[test]
fn triggers_are_no_subtypes_and_have_no_supertypes() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/Account.cls", "public virtual class Account {}"),
            (
                "/w/AccountTrigger.trigger",
                "trigger AccountTrigger on Account (before insert) {}",
            ),
        ],
    );
    let account = subtypes(&index, "/w/Account.cls", &["account"]);
    assert_eq!(account.items, []);
    assert!(account.complete);
    let trigger = supertypes(&index, "/w/AccountTrigger.trigger", &["accounttrigger"]);
    assert_eq!(trigger.items, []);
    assert_eq!(trigger.outside, Vec::<String>::new());
    assert!(trigger.complete);
}

/// Project A declares `Api`; B implements it; C extends B's class.
fn across_projects(
    b_dependencies: &[&str],
    c_dependencies: &[&str],
    cross: bool,
) -> WorkspaceIndex {
    let layout = WorkspaceLayout {
        projects: vec![
            project("/a", "", vec![unit("/a/src", Some("A"), &[])]),
            project("/b", "", vec![unit("/b/src", Some("B"), b_dependencies)]),
            project("/c", "", vec![unit("/c/src", Some("C"), c_dependencies)]),
        ],
        cross_project_apex: cross,
    };
    WorkspaceIndex::from_files(
        layout,
        [
            ("/a/src/Api.cls", API),
            (
                "/b/src/Impl.cls",
                "public virtual class Impl implements Api {}",
            ),
            ("/c/src/Leaf.cls", "public class Leaf extends Impl {}"),
        ],
    )
}

const API: &str = "public interface Api {}";

/// The classes `subtypes` reaches from a type, level by level, sorted.
fn walked_classes(index: &WorkspaceIndex, file: &str, path: &[&str]) -> Vec<String> {
    let mut found = Vec::new();
    let mut pending = vec![key(file, path)];
    while let Some(next) = pending.pop() {
        for child in index.subtypes(&next).expect("a type").items {
            if child.item.kind == crate::semantic_db::SymbolKind::Class {
                found.push(child.item.name.clone());
            }
            pending.push(child.item.key);
        }
    }
    found.sort();
    found
}

#[test]
fn subtypes_and_implementations_stay_within_the_projects_that_see_the_type() {
    // Without a dependency, B's Api does not resolve: no subtype, and Api is
    // outside for Impl.
    let apart = across_projects(&[], &[], false);
    assert_eq!(subtypes(&apart, "/a/src/Api.cls", &["api"]).items, []);
    assert_eq!(
        implementations(&apart, "/a/src/Api.cls", API, "Api").items,
        []
    );
    assert_eq!(
        supertypes(&apart, "/b/src/Impl.cls", &["impl"]).outside,
        ["Api"]
    );

    // B declares A, C declares B: each edge is judged from the file that
    // writes it, so C's Leaf, reached through B's Impl, is an
    // implementation, as a use is judged by its own project.
    let declared = across_projects(&["A"], &["B"], false);
    assert_eq!(
        names(&subtypes(&declared, "/a/src/Api.cls", &["api"]).items),
        ["Impl"]
    );
    assert_eq!(
        names(&subtypes(&declared, "/b/src/Impl.cls", &["impl"]).items),
        ["Leaf"]
    );
    assert_eq!(
        names(&implementations(&declared, "/a/src/Api.cls", API, "Api").items),
        ["Impl", "Leaf"]
    );

    // C declares nothing: its Leaf's Impl is outside, so neither lists it.
    let leaf_apart = across_projects(&["A"], &[], false);
    assert_eq!(
        names(&implementations(&leaf_apart, "/a/src/Api.cls", API, "Api").items),
        ["Impl"]
    );

    // With crossProjectApex every project is shown.
    let open = across_projects(&[], &[], true);
    assert_eq!(
        names(&implementations(&open, "/a/src/Api.cls", API, "Api").items),
        ["Impl", "Leaf"]
    );
}

#[test]
fn implementations_are_the_classes_subtypes_reach() {
    for (b, c, cross) in [
        (&[][..], &[][..], false),
        (&["A"][..], &[][..], false),
        (&["A"][..], &["B"][..], false),
        (&["A"][..], &["A", "B"][..], false),
        (&[][..], &["B"][..], false),
        (&[][..], &[][..], true),
    ] {
        let index = across_projects(b, c, cross);
        let mut listed = names(&implementations(&index, "/a/src/Api.cls", API, "Api").items);
        listed.sort();
        assert_eq!(
            listed,
            walked_classes(&index, "/a/src/Api.cls", &["api"]),
            "{b:?} {c:?} {cross}"
        );
    }
    let index = chain();
    for (file, path, text, name) in [
        ("/w/Base.cls", "base", CHAIN[0].1, "Base"),
        ("/w/Shape.cls", "shape", CHAIN[3].1, "Shape"),
    ] {
        let mut listed = names(&implementations(&index, file, text, name).items);
        listed.sort();
        assert_eq!(listed, walked_classes(&index, file, &[path]), "{name}");
    }
}

#[test]
fn a_type_that_extends_itself_is_not_its_own_sub_or_supertype() {
    let text = "public virtual class Loop extends Loop {}";
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), [("/w/Loop.cls", text)]);
    let up = supertypes(&index, "/w/Loop.cls", &["loop"]);
    assert_eq!(up.items, []);
    assert!(!up.complete);
    let down = subtypes(&index, "/w/Loop.cls", &["loop"]);
    assert_eq!(down.items, []);
    assert!(down.complete);
    assert_eq!(
        implementations(&index, "/w/Loop.cls", text, "Loop").items,
        []
    );
}

#[test]
fn types_in_an_inheritance_cycle_confirm_neither_end_of_it() {
    let files = [
        ("/w/A.cls", "public virtual class A extends B {}"),
        ("/w/B.cls", "public virtual class B extends C {}"),
        ("/w/C.cls", "public virtual class C extends A {}"),
        // Below the cycle, not in it: its own edge is as written.
        ("/w/D.cls", "public class D extends A {}"),
    ];
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), files);
    for name in ["A", "B", "C"] {
        let file = format!("/w/{name}.cls");
        let path = [name.to_ascii_lowercase()];
        let path = [path[0].as_str()];
        let up = supertypes(&index, &file, &path);
        assert_eq!(up.items, [], "{name}");
        assert!(!up.complete, "{name}");
        let down = subtypes(&index, &file, &path);
        let expected: &[&str] = if name == "A" { &["D"] } else { &[] };
        assert_eq!(names(&down.items), expected, "{name}");
        assert!(!down.complete, "{name}");
    }
    let found = implementations(&index, "/w/B.cls", files[1].1, "B");
    assert_eq!(found.items, []);
    assert!(!found.complete);

    let below = supertypes(&index, "/w/D.cls", &["d"]);
    assert_eq!(names(&below.items), ["A"]);
    assert!(below.complete);
}

#[test]
fn interfaces_in_a_cycle_keep_their_edges_out_of_it() {
    let files = [
        ("/w/Top.cls", "public interface Top {}"),
        ("/w/A.cls", "public interface A extends B, Top {}"),
        ("/w/B.cls", "public interface B extends A {}"),
    ];
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), files);
    let up = supertypes(&index, "/w/A.cls", &["a"]);
    assert_eq!(names(&up.items), ["Top"]);
    assert!(!up.complete);
    // B is below Top only through an edge in the cycle.
    let down = subtypes(&index, "/w/Top.cls", &["top"]);
    assert_eq!(names(&down.items), ["A"]);
    assert!(down.complete);
    let found = implementations(&index, "/w/Top.cls", files[0].1, "Top");
    assert_eq!(found.items, []);
    assert!(!found.complete);
}

#[test]
fn a_method_in_a_cycle_lists_no_override_from_across_it() {
    let text = "public virtual class A extends B { public virtual void run() {} }";
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/A.cls", text),
            (
                "/w/B.cls",
                "public virtual class B extends A { public override void run() {} }",
            ),
        ],
    );
    let found = implementations(&index, "/w/A.cls", text, "run");
    assert_eq!(names(&found.items), ["A.run"]);
    assert_eq!(found.items[0].item.file, "/w/A.cls");
    assert!(!found.complete);
}

#[test]
fn an_empty_extends_clause_leaves_the_supertypes_open() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [("/w/X.cls", "public class X extends {}")],
    );
    let up = supertypes(&index, "/w/X.cls", &["x"]);
    assert_eq!(up.items, []);
    assert_eq!(up.outside, Vec::<String>::new());
    assert!(!up.complete);
}

#[test]
fn a_namespaced_supertype_carries_its_namespace() {
    let layout = WorkspaceLayout {
        projects: vec![
            project("/m", "mng", vec![unit("/m/src", Some("Managed"), &[])]),
            project("/s", "", vec![unit("/s/src", Some("Sub"), &["Managed"])]),
        ],
        ..WorkspaceLayout::default()
    };
    let index = WorkspaceIndex::from_files(
        layout,
        [
            ("/m/src/Base.cls", "global virtual class Base {}"),
            ("/s/src/Ext.cls", "public class Ext extends mng.Base {}"),
        ],
    );
    let ext = supertypes(&index, "/s/src/Ext.cls", &["ext"]);
    assert_eq!(names(&ext.items), ["Base"]);
    assert_eq!(ext.items[0].item.namespace, "mng");
    assert!(ext.items[0].item.modifiers.contains(&"global".to_owned()));
    assert_eq!(
        names(&subtypes(&index, "/m/src/Base.cls", &["base"]).items),
        ["Ext"]
    );
}

#[test]
fn keys_follow_edits_and_name_types_only() {
    let mut index = chain();
    let leaf = key("/w/Leaf.cls", &["leaf"]);
    let member = SymbolKey {
        member: Some(crate::semantic_db::MemberSymbolKey {
            kind: crate::semantic_db::MemberKind::Method,
            name: "m".into(),
            ordinal: 0,
            parameters: Some(Vec::new()),
        }),
        ..leaf.clone()
    };
    assert_eq!(index.supertypes(&member), None);
    assert_eq!(index.subtypes(&member), None);

    index.update_file("/w/Leaf.cls", "public class Leaf extends Base {}");
    assert_eq!(
        names(&index.supertypes(&leaf).expect("a type").items),
        ["Base"]
    );
    assert_eq!(
        names(&subtypes(&index, "/w/Base.cls", &["base"]).items),
        ["Leaf", "Mid"]
    );
    index.remove_file("/w/Leaf.cls");
    assert_eq!(index.supertypes(&leaf), None);
    assert_eq!(index.subtypes(&leaf), None);
}

#[test]
fn every_subtype_has_its_type_among_its_supertypes() {
    let index = chain();
    for (file, _) in CHAIN {
        let name = file
            .trim_start_matches("/w/")
            .trim_end_matches(".cls")
            .to_ascii_lowercase();
        let below = subtypes(&index, file, &[&name]);
        for child in &below.items {
            let above = index.supertypes(&child.item.key).expect("a type");
            assert!(
                above.items.iter().any(|parent| parent.item.file == file),
                "{file} above {:?}",
                child.item.key
            );
        }
    }
}

#[test]
fn crosses_as_json() {
    let index = chain();
    let square = r#"{"file":"/w/Square.cls","path":["square"]}"#;
    let json = answer(
        &index,
        &NoSchema,
        &format!(r#"{{"kind":"supertypes","key":{square}}}"#),
        "".into(),
    )
    .expect("known");
    assert_eq!(
        json,
        serde_json::to_string(&supertypes(&index, "/w/Square.cls", &["square"])).expect("json")
    );
    assert!(
        json.contains(r#""ambiguous":[],"outside":[],"complete":true"#),
        "{json}"
    );

    let shape = r#"{"file":"/w/Shape.cls","path":["shape"]}"#;
    let json = answer(
        &index,
        &NoSchema,
        &format!(r#"{{"kind":"subtypes","key":{shape}}}"#),
        "".into(),
    )
    .expect("known");
    assert_eq!(
        json,
        serde_json::to_string(&subtypes(&index, "/w/Shape.cls", &["shape"])).expect("json")
    );

    let question = r#"{"kind":"implementationsAt","file":"/w/Shape.cls","offset":17}"#;
    let json = answer(&index, &NoSchema, question, CHAIN[3].1.into()).expect("known");
    assert!(json.starts_with(r#"{"items":[{"item":"#), "{json}");
    assert!(!json.contains("outside"), "{json}");
    let gone = r#"{"kind":"subtypes","key":{"file":"/w/None.cls","path":["none"]}}"#;
    assert_eq!(
        answer(&index, &NoSchema, gone, "".into()).expect("known"),
        "null"
    );
    let nothing = r#"{"kind":"implementationsAt","file":"/w/Shape.cls","offset":0}"#;
    assert_eq!(
        answer(&index, &NoSchema, nothing, CHAIN[3].1.into()).expect("known"),
        "null"
    );
}
