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
        // The recorded cases rank candidates across projects too.
        cross_project_apex: true,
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

/// The file and visibility of each type a name may mean.
fn found(index: &WorkspaceIndex, from: &str, name: &str) -> Vec<(String, Visibility)> {
    index
        .resolve_declaration_types(from, name)
        .into_iter()
        .map(|found| (found.declaration.file, found.visibility))
        .collect()
}

/// The declaring type of each method a type has or inherits.
fn owners(index: &WorkspaceIndex, owner: &str, method: &str, from: &str) -> Vec<String> {
    index
        .methods_named(owner, method, from)
        .into_iter()
        .filter_map(|method| method.owner)
        .collect()
}

fn one_package(files: &[(&str, &str)]) -> WorkspaceIndex {
    WorkspaceIndex::from_files(
        WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/w".into(),
                namespace: String::new(),
                units: vec![PackageUnit {
                    root: "/w/src".into(),
                    ..PackageUnit::default()
                }],
            }],
            cross_project_apex: false,
        },
        files.iter().copied(),
    )
}

#[test]
fn matches_recorded_typescript_namespace_and_project_lookup_cases() {
    let (layout, files) = recorded_monorepo();
    let index = WorkspaceIndex::from_files(layout, files);

    assert_eq!(
        found(&index, "/w/force-app/X.cls", "Util"),
        [("/w/force-app/Util.cls".into(), Visibility::Own)]
    );
    assert_eq!(
        found(&index, "/w/managed/src/X.cls", "Util"),
        [("/w/managed/src/Util.cls".into(), Visibility::Own)]
    );
    assert_eq!(
        found(&index, "/w/force-app/X.cls", "mgd.Api")[0].0,
        "/w/managed/src/Api.cls"
    );
    // Without the option, the nested `mgd` project is another project with no
    // dependency on it, as the language server judges it (#292).
    let (mut closed, files) = recorded_monorepo();
    closed.cross_project_apex = false;
    let closed = WorkspaceIndex::from_files(closed, files);
    assert_eq!(found(&closed, "/w/force-app/X.cls", "mgd.Api"), []);
    assert_eq!(
        found(&index, "/w/force-app/X.cls", "Api"),
        [] as [(std::string::String, tatzeroko_core::semantic_db::Visibility); 0]
    );
    assert_eq!(
        found(&index, "/w/force-app/X.cls", "mgd.Util"),
        [] as [(std::string::String, tatzeroko_core::semantic_db::Visibility); 0]
    );
    assert_eq!(
        found(&index, "/elsewhere/X.cls", "Api"),
        [] as [(std::string::String, tatzeroko_core::semantic_db::Visibility); 0]
    );
}

#[test]
fn matches_recorded_typescript_dependency_preference_and_ambiguity_cases() {
    let (layout, files) = recorded_monorepo();
    let index = WorkspaceIndex::from_files(layout, files);

    assert_eq!(
        found(&index, "/w/pkgs/sales/Sale.cls", "Shared"),
        [("/w/pkgs/core/Shared.cls".into(), Visibility::Declared)]
    );
    let ambiguous = found(&index, "/w/force-app/X.cls", "Shared");
    assert_eq!(ambiguous.len(), 2);
    assert!(ambiguous.iter().all(|(_, seen)| *seen == Visibility::Own));
}

#[test]
fn matches_recorded_typescript_inherited_member_lookup() {
    let (layout, files) = recorded_monorepo();
    let index = WorkspaceIndex::from_files(layout, files);

    let inherited = index.methods_named("Sale", "RUN", "/w/pkgs/sales/Sale.cls");
    assert_eq!(inherited.len(), 1);
    assert_eq!(inherited[0].file, "/w/pkgs/core/Core.cls");
}

#[test]
fn inherited_member_lookup_terminates_on_cycles() {
    let index = one_package(&[
        ("/w/src/A.cls", "class A extends B { void local() {} }"),
        ("/w/src/B.cls", "class B extends A { void other() {} }"),
    ]);
    assert_eq!(owners(&index, "A", "other", "/w/src/A.cls"), ["B"]);
}

#[test]
fn an_overload_hides_only_the_inherited_ones_of_its_parameters() {
    let index = one_package(&[
        ("/w/src/Token.cls", "class Token {}"),
        (
            "/w/src/Base.cls",
            "class Base { void pick(Token[] values) {} void pick(Boolean value) {} }",
        ),
        (
            "/w/src/Child.cls",
            "class Child extends Base { void pick(List<Token> values) {} }",
        ),
    ]);
    let mut found = owners(&index, "Child", "pick", "/w/src/Child.cls");
    found.sort_unstable();
    assert_eq!(found, ["Base", "Child"]);
}
