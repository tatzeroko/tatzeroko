//! Type resolution expectations recorded from `packages/core/test/workspace.test.ts`.

use tatzeroko_core::semantic_db::{
    DependencySpec, PackageUnit, ProjectSpec, Visibility, WorkspaceIndex, WorkspaceLayout,
};

fn recorded_monorepo() -> (WorkspaceLayout, Vec<(&'static str, &'static str)>) {
    let layout = WorkspaceLayout {
        projects: vec![
            ProjectSpec {
                root: "/w".into(),
                namespace: String::new(),
                units: vec![
                    PackageUnit {
                        root: "/w/force-app".into(),
                        ..PackageUnit::default()
                    },
                    PackageUnit {
                        root: "/w/pkgs/sales".into(),
                        package_name: Some("Sales".into()),
                        dependencies: vec![DependencySpec {
                            name: String::new(),
                            version_id: Some("04t-core".into()),
                            ..DependencySpec::default()
                        }],
                        ..PackageUnit::default()
                    },
                    PackageUnit {
                        root: "/w/pkgs/core".into(),
                        package_name: Some("Core".into()),
                        version_ids: vec!["04t-core".into()],
                        ..PackageUnit::default()
                    },
                    PackageUnit {
                        root: "/w/pkgs/other".into(),
                        package_name: Some("Other".into()),
                        ..PackageUnit::default()
                    },
                ],
            },
            ProjectSpec {
                root: "/w/managed".into(),
                namespace: "mgd".into(),
                units: vec![PackageUnit {
                    root: "/w/managed/src".into(),
                    package_name: Some("Managed".into()),
                    ..PackageUnit::default()
                }],
            },
            ProjectSpec {
                root: "/w-sibling".into(),
                namespace: String::new(),
                units: vec![PackageUnit {
                    root: "/w-sibling/src".into(),
                    ..PackageUnit::default()
                }],
            },
        ],
    };
    let files = vec![
        ("/w/force-app/Util.cls", "public class Util { void a() {} }"),
        (
            "/w/managed/src/Util.cls",
            "public class Util { void b() {} }",
        ),
        (
            "/w/managed/src/Api.cls",
            "global class Api { global class In {} }",
        ),
        (
            "/w/pkgs/core/Core.cls",
            "public virtual class Core { void run() {} }",
        ),
        ("/w/pkgs/other/Shared.cls", "public class Shared {}"),
        ("/w/pkgs/core/Shared.cls", "public class Shared {}"),
        (
            "/w/pkgs/sales/Sale.cls",
            "public class Sale extends Core {}",
        ),
    ];
    (layout, files)
}

#[test]
fn matches_recorded_typescript_namespace_and_project_lookup_cases() {
    let (layout, files) = recorded_monorepo();
    let index = WorkspaceIndex::from_files(layout, files);

    let force_util = index.resolve_type("/w/force-app/X.cls", None, "Util");
    assert_eq!(force_util.len(), 1);
    assert_eq!(force_util[0].key.file, "/w/force-app/Util.cls");
    assert_eq!(force_util[0].visibility, Visibility::Own);

    let managed_util = index.resolve_type("/w/managed/src/X.cls", None, "Util");
    assert_eq!(managed_util.len(), 1);
    assert_eq!(managed_util[0].key.file, "/w/managed/src/Util.cls");
    assert_eq!(
        index.resolve_type("/w/force-app/X.cls", None, "mgd.Api")[0]
            .key
            .file,
        "/w/managed/src/Api.cls"
    );
    assert_eq!(
        index.resolve_type("/w/force-app/X.cls", None, "Api"),
        Vec::new()
    );
    assert_eq!(
        index.resolve_type("/w/force-app/X.cls", None, "mgd.Util"),
        Vec::new()
    );
    assert_eq!(
        index.resolve_type("/elsewhere/X.cls", None, "Api"),
        Vec::new()
    );
}

#[test]
fn matches_recorded_typescript_dependency_preference_and_ambiguity_cases() {
    let (layout, files) = recorded_monorepo();
    let index = WorkspaceIndex::from_files(layout, files);

    let shared = index.resolve_type("/w/pkgs/sales/Sale.cls", None, "Shared");
    assert_eq!(shared.len(), 1);
    assert_eq!(shared[0].key.file, "/w/pkgs/core/Shared.cls");
    assert_eq!(shared[0].visibility, Visibility::Declared);

    let ambiguous = index.resolve_type("/w/force-app/X.cls", None, "Shared");
    assert_eq!(ambiguous.len(), 2);
    assert!(
        ambiguous
            .iter()
            .all(|candidate| candidate.visibility == Visibility::Own)
    );
}

#[test]
fn matches_recorded_typescript_inherited_member_lookup() {
    let (layout, files) = recorded_monorepo();
    let index = WorkspaceIndex::from_files(layout, files);
    let sale = index
        .snapshot()
        .types
        .into_iter()
        .find(|item| item.key.file == "/w/pkgs/sales/Sale.cls")
        .unwrap()
        .key;

    let inherited = index.resolve_members(&sale, "RUN");

    assert_eq!(inherited.len(), 1);
    assert_eq!(inherited[0].owner.file, "/w/pkgs/core/Core.cls");
    assert_eq!(inherited[0].member.key.name, "run");
}

#[test]
fn inherited_member_lookup_terminates_on_cycles() {
    let layout = WorkspaceLayout {
        projects: vec![ProjectSpec {
            root: "/cycle".into(),
            namespace: String::new(),
            units: vec![PackageUnit {
                root: "/cycle/src".into(),
                ..PackageUnit::default()
            }],
        }],
    };
    let index = WorkspaceIndex::from_files(
        layout,
        [
            ("/cycle/src/A.cls", "class A extends B { void local() {} }"),
            ("/cycle/src/B.cls", "class B extends A { void other() {} }"),
        ],
    );
    let a = index
        .snapshot()
        .types
        .into_iter()
        .find(|item| item.key.qualified_name == ["a"])
        .unwrap()
        .key;

    let inherited = index.resolve_members(&a, "other");

    assert_eq!(inherited.len(), 1);
    assert_eq!(inherited[0].owner.qualified_name, ["b"]);
}

#[test]
fn inherited_overloads_keep_distinct_signatures_and_prefer_nearest_declarations() {
    let layout = WorkspaceLayout {
        projects: vec![ProjectSpec {
            root: "/overloads".into(),
            namespace: String::new(),
            units: vec![PackageUnit {
                root: "/overloads/src".into(),
                ..PackageUnit::default()
            }],
        }],
    };
    let index = WorkspaceIndex::from_files(
        layout,
        [
            (
                "/overloads/src/Base.cls",
                "class Base { void pick(String value) {} void pick(Boolean value) {} }",
            ),
            (
                "/overloads/src/Child.cls",
                "class Child extends Base { void pick(String value) {} void pick(Integer value) {} }",
            ),
        ],
    );
    let child = index
        .snapshot()
        .types
        .into_iter()
        .find(|item| item.key.qualified_name == ["child"])
        .unwrap()
        .key;

    let overloads = index.resolve_members(&child, "pick");

    assert_eq!(overloads.len(), 3);
    assert_eq!(
        overloads
            .iter()
            .filter(|resolution| resolution.owner.qualified_name == ["child"])
            .count(),
        2
    );
    assert_eq!(
        overloads
            .iter()
            .filter(|resolution| resolution.owner.qualified_name == ["base"])
            .count(),
        1
    );
}

#[test]
fn inherited_overloads_canonicalize_array_and_list_parameter_spelling() {
    let layout = WorkspaceLayout {
        projects: vec![ProjectSpec {
            root: "/arrays".into(),
            namespace: String::new(),
            units: vec![PackageUnit {
                root: "/arrays/src".into(),
                ..PackageUnit::default()
            }],
        }],
    };
    let index = WorkspaceIndex::from_files(
        layout,
        [
            ("/arrays/src/Token.cls", "class Token {}"),
            (
                "/arrays/src/Base.cls",
                "class Base { void pick(Token[] values) {} }",
            ),
            (
                "/arrays/src/Child.cls",
                "class Child extends Base { void pick(List<Token> values) {} }",
            ),
        ],
    );
    let child = index
        .snapshot()
        .types
        .into_iter()
        .find(|item| item.key.qualified_name == ["child"])
        .unwrap()
        .key;

    let overloads = index.resolve_members(&child, "pick");

    assert_eq!(overloads.len(), 1);
    assert_eq!(overloads[0].owner.qualified_name, ["child"]);
}
