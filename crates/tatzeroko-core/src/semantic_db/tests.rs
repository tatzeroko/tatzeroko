use super::*;

const CLIENT: &str = "/consumer/app/Client.cls";

/// An unpackaged-looking consumer whose package depends on a provider's.
fn layout() -> WorkspaceLayout {
    WorkspaceLayout {
        projects: vec![
            project(
                "/consumer",
                "",
                vec![unit("/consumer/app", "App", &["Core"])],
            ),
            project("/provider", "", vec![unit("/provider/core", "Core", &[])]),
        ],
        cross_project_apex: false,
    }
}

fn project(root: &str, namespace: &str, units: Vec<PackageUnit>) -> ProjectSpec {
    ProjectSpec {
        root: root.into(),
        namespace: namespace.into(),
        units,
    }
}

fn unit(root: &str, name: &str, dependencies: &[&str]) -> PackageUnit {
    PackageUnit {
        root: root.into(),
        package_name: Some(name.into()),
        dependencies: dependencies
            .iter()
            .copied()
            .map(DependencySpec::name)
            .collect(),
        ..PackageUnit::default()
    }
}

fn index(files: &[(&str, &str)]) -> WorkspaceIndex {
    WorkspaceIndex::from_files(layout(), files.iter().copied())
}

/// Takes a marker out of a source; returns the source and where it was.
fn take(source: &str, marker: char) -> (String, u32) {
    let at = source.find(marker).expect("a marked source");
    (source.replacen(marker, "", 1), at as u32)
}

/// What the name after `^` stands for, as declared.
fn declared_at(index: &WorkspaceIndex, file: &str, source: &str, offset: u32) -> Vec<Declared> {
    index
        .names_at(&NoSchema, file, source, offset)
        .names
        .into_iter()
        .map(|name| match name {
            ApexName::Declared(declared) => declared,
            other => panic!("expected a declaration, not {other:?}"),
        })
        .collect()
}

/// Asserts that the name after `^` stands for the declaration after `$`, or
/// for nothing without a `$`.
#[track_caller]
fn assert_resolves(source: &str) {
    let place = |marker: char, other: char| {
        let at = source.find(marker)?;
        Some((at - source[..at].matches(other).count()) as u32)
    };
    let (usage, declaration) = (place('^', '$').expect("a marked use"), place('$', '^'));
    let source = source.replace(['^', '$'], "");
    let index = index(&[(CLIENT, &source)]);
    let found: Vec<_> = declared_at(&index, CLIENT, &source, usage)
        .into_iter()
        .map(|declared| declared.offset)
        .collect();
    assert_eq!(found, Vec::from_iter(declaration), "{source}");
}

/// Asserts that the name after `^` stands for every declaration after a `$`.
#[track_caller]
fn assert_resolves_to_each(source: &str) {
    let mut usage = None;
    let mut declarations = Vec::new();
    let mut text = String::new();
    for c in source.chars() {
        let at = u32::try_from(text.len()).unwrap();
        match c {
            '^' => usage = Some(at),
            '$' => declarations.push(at),
            _ => text.push(c),
        }
    }
    let index = index(&[(CLIENT, &text)]);
    let mut found: Vec<_> = declared_at(&index, CLIENT, &text, usage.expect("a marked use"))
        .into_iter()
        .map(|declared| declared.offset)
        .collect();
    found.sort_unstable();
    assert_eq!(found, declarations, "{text}");
}

fn files_named(index: &WorkspaceIndex, name: &str, from: &str) -> Vec<(String, Visibility)> {
    index
        .resolve_declaration_types(from, name)
        .into_iter()
        .map(|found| (found.declaration.file, found.visibility))
        .collect()
}

#[test]
fn receivers_resolve_through_chains_overloads_and_inheritance() {
    let types = "class Parent { public Integer value; \
         public String choose(Integer count) { return ''; } \
         public Integer choose(String text) { return 1; } } \
         class Child extends Parent { public Parent next() { return null; } } ";
    let marked = types.replace("String choose", "String $choose");
    assert_resolves(&format!(
        "{marked} class Use {{ String run(Child child) {{ return child.next().^choose(1); }} }}"
    ));
    assert_resolves(&format!(
        "{} class Use {{ void run(Child child) {{ child.^next().choose(1); }} }}",
        types.replace("Parent next", "Parent $next")
    ));
    assert_resolves(&format!(
        "{} class Use {{ Integer run(Child child) {{ return child.^value; }} }}",
        types.replace("Integer value", "Integer $value")
    ));
}

#[test]
fn static_receivers_are_types_until_a_variable_shadows_them() {
    let factory = "class Factory { public static String $build(Integer size) { return ''; } }";
    assert_resolves(&format!(
        "{factory} class Use {{ String run() {{ return Factory.^build(1); }} }}"
    ));
    assert_resolves(
        "class Factory { public static String build() { return ''; } } class Other {} \
         class Use { void run(Other Factory) { Factory.^build(); } }",
    );
}

#[test]
fn fields_and_nested_types_of_one_name_follow_the_place() {
    assert_resolves(
        "class Outer { public Configuration Configuration { get; set; } \
         public class Configuration { public Boolean $Flag { get; set; } } \
         void run() { Boolean value = Configuration.^Flag; } }",
    );
    assert_resolves(
        "class Outer { public static String $lastCall; public class LastCall {} } \
         class Use { void run() { String value = Outer.^LastCall; } }",
    );
    assert_resolves(
        "class Outer { public static String lastCall; public class $LastCall {} } \
         class Use { void run() { Outer.^LastCall value; } }",
    );
}

#[test]
fn nested_types_resolve_bare_and_qualified() {
    assert_resolves(
        "class Query { enum SortOrder { $ASCENDING } \
         class Ordering { String run() { return SortOrder.^ASCENDING.name(); } } }",
    );
    assert_resolves(
        "class Outer { public enum $Mode { FAST } } \
         class Use { String run() { return Outer.^Mode.FAST.name(); } }",
    );
    assert_resolves(
        "class Outer { public interface $Contract {} } \
         class Use { void run(Outer.^Contract value) {} }",
    );
    assert_resolves(
        "class Outer { public class Made { public static void $make() {} } } \
         class Use { void run() { Outer.Made.^make(); } }",
    );
}

#[test]
fn this_and_super_start_from_the_enclosing_type() {
    assert_resolves("class C { String $value; String read() { return this.^value; } }");
    assert_resolves(
        "class Parent { public virtual String $read() { return ''; } } \
         class Child extends Parent { \
         public override String read() { return super.^read(); } }",
    );
    assert_resolves(
        "class Query { List<Query> children; String $toSOQL() { return ''; } \
         void run() { for (Query child : children) { child.^toSOQL(); } } }",
    );
}

#[test]
fn a_bare_name_in_an_inner_class_reaches_only_statics_of_its_outer_class() {
    // Navigation: the outer's instance field and method are not in scope.
    assert_resolves("class Outer { Integer kept; class Inner { void run() { kep^t = 1; } } }");
    assert_resolves("class Outer { void work() {} class Inner { void run() { wor^k(); } } }");
    assert_resolves(
        "class Outer { static void $work() {} class Inner { void run() { wor^k(); } } }",
    );
    // A static overload is chosen over an instance one that is out of scope.
    assert_resolves(
        "class Outer { void work(Object o) {} static void $work(String s) {} \
         class Inner { void run() { wor^k('x'); } } }",
    );
    // A receiver spelled like an outer instance field is the class of that
    // name, so its static is reached and the field's type is not.
    assert_resolves(
        "class Outer { Other helper; class Helper { static void $work() {} } \
         class Other { void work() {} } class Inner { void run() { helper.wo^rk(); } } }",
    );
    // Signature help lists the statics alone.
    assert_eq!(
        signatures(
            "class Outer { void work(Integer i) {} static void work(String s) {} \
             class Inner { void run() { work(^); } } }"
        ),
        ["void work(String s)"]
    );
}

#[test]
fn an_inner_class_header_names_the_interface_not_the_outer_property() {
    // Apex names ignore case, so `Gateway` also spells the property, which an
    // inner class cannot reach.
    assert_resolves(
        "class Outer { public interface $Gateway {} Gateway gateway { get; set; } \
         public class Impl implements Gate^way {} }",
    );
}

#[test]
fn local_variables_hide_members_only_inside_their_block() {
    let (source, inner) = take(
        "class C { Integer item; void run() { { Integer item = 1; use(^item); } use(item); } }",
        '^',
    );
    let index = index(&[(CLIENT, &source)]);
    let outer = source.rfind("item").unwrap() as u32;
    let field = source.find("item").unwrap() as u32;

    assert_eq!(declared_at(&index, CLIENT, &source, inner), []);
    assert_eq!(declared_at(&index, CLIENT, &source, outer)[0].offset, field);
}

#[test]
fn overloads_match_platform_types_with_and_without_their_namespace() {
    assert_resolves(
        "class Use { void run() { Schema.SObjectField token; Checks.^read(token); } } \
         class Checks { public static void read(String name) {} \
         public static void $read(SObjectField token) {} }",
    );
}

#[test]
fn a_setter_value_and_annotation_parameters_are_no_fields() {
    assert_resolves(
        "class C { Integer value; String name { get; set { if (true) { name = ^value.trim(); } } } }",
    );
    assert_resolves("class C { Integer $value; void run() { use(^value); } }");
    // A bind or a DML operand is no qualified type, whatever word follows.
    assert_resolves(
        "class C { String value; List<Account> q; String p { set { q = [SELECT Id FROM Account WHERE Id = :^value.Id LIMIT 1]; } } }",
    );
    assert_resolves(
        "class C { String value; String p { set { upsert ^value.Parent Account.Ext__c; } } }",
    );
    assert_resolves(
        "class C { Boolean required; @InvocableVariable(label='L' ^required=true) String x; }",
    );
    assert_resolves("class C { Boolean $done; void run() { use(^done == true); } }");
}

#[test]
fn a_setter_leaves_types_constructors_and_methods_named_value_alone() {
    let cases = [
        "class $Value {} class C { String p { set { ^Value x = null; } } }",
        "class $Value {} class C { String p { set { Object x = new ^Value(); } } }",
        "class $Value {} class C { String p { set { List<^Value> x; } } }",
        "class $Value {} class C { String p { set { Object x = (^Value) value; } } }",
        "class $Value {} class C { String p { set { Boolean b = value instanceof ^Value; } } }",
        "class $Value {} class C { String p { set { Object x = new List<^Value>(); } } }",
        "class $Value {} class C { String p { set { ^Value[] x; } } }",
        "class $Value { public class Inner {} } class C { String p { set { ^Value.Inner x; } } }",
        "class $Value {} class C { String p { set { Type t = ^Value.class; } } }",
        "class C { void $value(String s) {} String p { set { ^value(value); } } }",
    ];
    for case in cases {
        assert_resolves(case);
    }
}

#[test]
fn unknown_names_have_no_answer() {
    assert_resolves("class Use { void run() { Missing.^call(); } }");
    assert_resolves("class Use { void run(Missing value) { value.^call(); } }");
    let index = index(&[
        ("/consumer/app/One.cls", "class Twin {}"),
        ("/consumer/app/Two.cls", "class Twin {}"),
    ]);
    assert_eq!(index.types_named("Twin", CLIENT).len(), 2);
}

#[test]
fn occurrences_tell_uses_from_other_names() {
    let source = "class C { void target() {} void run() { \
         target(); missing().target(); String target = ''; } }";
    let index = index(&[(CLIENT, source)]);
    let found = index
        .occurrences(&NoSchema, CLIENT, source, "target", false)
        .expect("the indexed text");

    let resolved: Vec<_> = found.iter().map(|use_| !use_.names.is_empty()).collect();
    assert_eq!(resolved, [true, true, false, false]);
    let undecided: Vec<_> = found.iter().map(|use_| use_.is_undecided).collect();
    assert_eq!(undecided, [false, false, true, false]);
}

#[test]
fn uses_are_answered_only_for_the_text_last_indexed() {
    // #257: a file changed on disk and read before it is indexed again.
    let indexed = "class C { void foo() {} void run() { foo(); } }";
    let on_disk = "class C { void bar() {} void foo() {} void run() { foo(); } }";
    let mut index = index(&[(CLIENT, indexed)]);
    let uses = |index: &WorkspaceIndex, text: &str| {
        index
            .occurrences(&NoSchema, CLIENT, text, "foo", false)
            .map(|found| {
                found
                    .iter()
                    .map(|use_| (use_.offset, use_.names.len()))
                    .collect::<Vec<_>>()
            })
    };

    assert!(uses(&index, indexed).is_some());
    // Before the fix, the new declaration was a use of the old one, whose
    // offset no longer holds it.
    assert_eq!(uses(&index, on_disk), None);
    assert_eq!(index.label_uses(CLIENT, on_disk), None);

    // Indexed again, the text is answered as a fresh index answers it.
    index.update_file(CLIENT, on_disk);
    assert_eq!(
        uses(&index, on_disk),
        uses(&self::index(&[(CLIENT, on_disk)]), on_disk)
    );
    assert_eq!(uses(&index, indexed), None);
    // An unchanged save keeps answering.
    index.update_file(CLIENT, on_disk);
    assert!(uses(&index, on_disk).is_some());

    // A removed file is answered for no text, and again once recreated.
    index.remove_file(CLIENT);
    assert_eq!(uses(&index, on_disk), None);
    index.update_file(CLIENT, indexed);
    assert_eq!(
        uses(&index, indexed),
        uses(&self::index(&[(CLIENT, indexed)]), indexed)
    );
}

#[test]
fn relations_follow_overrides_in_both_directions() {
    let source = "public virtual class Base { public virtual void run() {} } \
         class Middle extends Base { public override void run() {} } \
         class Last extends Middle { public override void run() {} }";
    let index = index(&[(CLIENT, source)]);
    let at: Vec<_> = source
        .match_indices("run")
        .map(|(offset, _)| offset as u32)
        .collect();

    let found = index.relations([(CLIENT, at[1])]);

    let mut related: Vec<_> = found
        .related
        .iter()
        .map(|related| (related.offset, related.relation))
        .collect();
    related.sort_unstable_by_key(|&(offset, _)| offset);
    assert_eq!(
        related,
        [(at[0], Relation::MayDispatch), (at[2], Relation::Override)]
    );
    assert!(found.is_complete);
}

#[test]
fn an_unfinished_parameter_list_decides_no_overload() {
    // Either may be meant until `m(String s` is finished.
    assert_resolves_to_each(
        "class C { void $m(Integer a) {} void $m(String s; void run() { ^m(1); } }",
    );
    // The parameters read so far do not rule it out.
    assert_resolves_to_each("class C { void $m(Integer a, ; void run() { ^m(1, 2); } }");
    // Nor does it hide the method it may override.
    assert_resolves_to_each(
        "virtual class P { public virtual void $m(Integer a) {} } \
         class K extends P { public override void $m(Integer a; void run() { ^m(1); } }",
    );
}

#[test]
fn relations_are_incomplete_beside_an_unfinished_override() {
    let sources = [
        "public virtual class Base { public virtual void run(Integer a) {} } \
         virtual class Middle extends Base {} \
         class Last extends Middle { public override void run(Integer a; }",
        "public virtual class Base { public virtual void run(Integer a; } \
         virtual class Middle extends Base {} \
         class Last extends Middle { public override void run(Integer a) {} }",
        // Reached through an interface that a subclass's superclass implements.
        "public interface Runs { void run(Integer a); } \
         public virtual class Base { public virtual void run(Integer a; } \
         class Last extends Base implements Runs {}",
    ];
    for source in sources {
        let index = index(&[(CLIENT, source)]);
        for (offset, _) in source.match_indices("run") {
            let found = index.relations([(CLIENT, offset as u32)]);
            assert_eq!(found.related, [], "{offset} in {source}");
            assert!(!found.is_complete, "{offset} in {source}");
        }
    }
}

#[test]
fn a_cut_supertype_list_leaves_what_it_inherits_open() {
    let base = (
        "/consumer/app/Base.cls",
        "public virtual class Base { public virtual void run() {} }",
    );
    let runner = (
        "/consumer/app/Runner.cls",
        "public interface Runner { void stop(); }",
    );
    let cut = |list: &str| {
        format!(
            "public class Cut extends Base implements {list} {{ \
             public override void run() {{}} public void stop() {{}} void go() {{ missing(); }} }}"
        )
    };
    let finished = cut("Runner");
    let unfinished = cut("Runner,");
    for (source, is_cut) in [(&finished, false), (&unfinished, true)] {
        let index = index(&[base, runner, (CLIENT, source)]);
        let at = |name: &str| source.find(name).expect("a declared name") as u32;

        // The supertype still to be typed may declare run() or call it.
        let found = index.relations([(CLIENT, at("run"))]);
        assert_eq!(found.is_complete, !is_cut, "{source}");
        let found = index.relations([(base.0, base.1.find("run").unwrap() as u32)]);
        assert_eq!(found.is_complete, !is_cut, "{source}");
        // It may declare a method a bare name calls.
        let uses = index
            .occurrences(&NoSchema, CLIENT, source.as_str(), "missing", false)
            .expect("the indexed text");
        assert_eq!(uses[0].is_undecided, is_cut, "{source}");
    }

    // Cutting or finishing the list changes what the declarations mean.
    let mut index = index(&[base, runner, (CLIENT, &finished)]);
    assert_eq!(
        index.update_file(CLIENT, &unfinished).kind,
        UpdateKind::SemanticChange
    );
    assert_eq!(
        index.update_file(CLIENT, &finished).kind,
        UpdateKind::SemanticChange
    );
}

#[test]
fn only_a_cut_superclass_hides_no_protected_member() {
    let offered = |head: &str| {
        let source = format!(
            "public interface Runner {{}} \
             public virtual class Other {{ protected Integer kept; }} \
             public class Cut {head} {{ void run(Other other) {{ other.^ }} }}"
        );
        let (source, offset) = take(&source, '^');
        index(&[(CLIENT, &source)])
            .completion_at(&NoSchema, CLIENT, &source, offset)
            .expect("a completion")
            .items
            .into_iter()
            .map(|item| item.label)
            .collect::<Vec<_>>()
    };
    // The superclass still to be typed may be `Other`, whose protected
    // members a subclass may use.
    assert_eq!(offered("extends"), ["kept"]);
    // An interface still to be typed never makes `Cut` a subclass.
    assert_eq!(offered("implements Runner"), Vec::<String>::new());
    assert_eq!(offered("implements Runner,"), Vec::<String>::new());
    // Nor one outside the workspace; a superclass outside it may be below
    // `Other`.
    assert_eq!(offered("implements Missing"), Vec::<String>::new());
    assert_eq!(offered("implements Missing, Runner"), Vec::<String>::new());
    assert_eq!(offered("extends Missing"), ["kept"]);
    assert_eq!(offered("extends Missing implements Runner"), ["kept"]);
}

#[test]
fn moving_a_supertype_between_clauses_changes_what_it_means() {
    let extends = "public class C extends Missing {}";
    let implements = "public class C implements Missing {}";
    let mut index = index(&[(CLIENT, extends)]);
    for text in [implements, extends] {
        assert_eq!(
            index.update_file(CLIENT, text).kind,
            UpdateKind::SemanticChange
        );
    }
}

#[test]
fn a_cut_interface_list_leaves_only_interface_questions_open() {
    let source = "public interface Runner {} public interface Other {} \
         public virtual class Shape {} public class Cut implements Runner, {}";
    let index = index(&[(CLIENT, source)]);
    let declarations = declarations::Declarations::new(&index);
    let id = |name: &str| declarations.resolve_one(name, CLIENT).expect("one type");
    let cut = id("Cut");
    assert_eq!(declarations.is_subtype(cut, id("Runner")), Some(true));
    assert_eq!(declarations.is_subtype(cut, id("Other")), None);
    assert_eq!(declarations.is_subtype(cut, id("Shape")), Some(false));
}

#[test]
fn a_trigger_is_no_subtype_of_a_class_named_like_its_object() {
    let index = index(&[
        ("/consumer/app/Foo.cls", "public virtual class Foo {}"),
        ("/consumer/app/Sub.cls", "public class Sub extends Foo {}"),
        (
            "/consumer/app/Foo.trigger",
            "trigger OnFoo on Foo (before insert) {}",
        ),
    ]);
    let declarations = declarations::Declarations::new(&index);
    let foo = declarations.resolve_one("Foo", CLIENT).expect("one Foo");
    let below: Vec<_> = declarations
        .descendants(foo)
        .into_iter()
        .map(|id| declarations.item(id).name.as_str())
        .collect();
    assert_eq!(below, ["Sub"]);
}

#[test]
fn a_use_whose_only_candidate_is_unfinished_is_incomplete() {
    let use_of = |declared: &str, call: &str, name: &str| {
        let caller = format!("class Caller {{ void go() {{ {call}; }} }}");
        let index = index(&[("/consumer/app/Only.cls", declared), (CLIENT, &caller)]);
        let uses = index
            .occurrences(&NoSchema, CLIENT, caller.as_str(), name, false)
            .expect("the indexed text");
        assert_eq!(uses.len(), 1, "{declared}");
        (uses[0].names.len(), uses[0].is_incomplete)
    };

    // The only candidate: listed, but not decided.
    assert_eq!(
        use_of(
            "public class Only { public static void solo(Integer count, }",
            "Only.solo(1)",
            "solo"
        ),
        (1, true)
    );
    assert_eq!(
        use_of(
            "public class Only { public void solo(Integer count, }",
            "new Only().solo(1)",
            "solo"
        ),
        (1, true)
    );
    // Beside a finished overload it is one of two, which is ambiguity.
    assert_eq!(
        use_of(
            "public class Only { public static void two(String text) {} \
             public static void two(Integer count, }",
            "Only.two('x')",
            "two"
        ),
        (2, false)
    );
    // A finished one decides it.
    assert_eq!(
        use_of(
            "public class Only { public static void solo(Integer count) {} }",
            "Only.solo(1)",
            "solo"
        ),
        (1, false)
    );
}

#[test]
fn nested_types_are_no_more_visible_than_the_types_around_them() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout {
            projects: vec![
                project(
                    "/managed",
                    "mgd",
                    vec![unit("/managed/src", "Managed", &[])],
                ),
                project("/peer", "mgd", vec![unit("/peer/src", "Peer", &[])]),
                project(
                    "/foreign",
                    "ext",
                    vec![unit("/foreign/src", "Foreign", &[])],
                ),
            ],
            cross_project_apex: true,
        },
        [(
            "/managed/src/Bags.cls",
            "public class Bag { global class GlobalIn {} } \
             @NamespaceAccessible public class SharedBag { \
               @NamespaceAccessible public class SharedIn {} } \
             public class Restricted { @NamespaceAccessible public class SharedIn {} } \
             global class WideBag { private class SecretIn {} } \
             global class OpenBag { global class OpenIn {} }",
        )],
    );
    let seen = |from: &str, name: &str| index.types_named(name, from).len();

    assert_eq!(seen("/foreign/src/Use.cls", "mgd.Bag.GlobalIn"), 0);
    assert_eq!(seen("/peer/src/Use.cls", "mgd.SharedBag.SharedIn"), 1);
    assert_eq!(seen("/peer/src/Use.cls", "mgd.Restricted.SharedIn"), 0);
    assert_eq!(seen("/foreign/src/Use.cls", "mgd.WideBag.SecretIn"), 0);
    assert_eq!(seen("/foreign/src/Use.cls", "mgd.OpenBag.OpenIn"), 1);
}

#[test]
fn a_namespaced_dependency_shows_only_what_it_exposes() {
    let mut managed = layout();
    managed.projects[1].namespace = "vendor".into();
    let files = [
        ("/provider/core/Hidden.cls", "class Hidden {}"),
        ("/provider/core/Open.cls", "global class Open {}"),
        (
            "/provider/core/Shared.cls",
            "@NamespaceAccessible class Shared {}",
        ),
    ];
    let outside = WorkspaceIndex::from_files(managed.clone(), files);
    assert_eq!(files_named(&outside, "Hidden", CLIENT), []);
    assert_eq!(files_named(&outside, "Open", CLIENT), []);
    assert_eq!(
        files_named(&outside, "vendor.Open", CLIENT),
        [("/provider/core/Open.cls".into(), Visibility::Declared)]
    );

    managed.projects[0].namespace = "VENDOR".into();
    let inside = WorkspaceIndex::from_files(managed, files);
    assert_eq!(
        files_named(&inside, "Shared", CLIENT),
        [("/provider/core/Shared.cls".into(), Visibility::Declared)]
    );
}

#[test]
fn dependencies_of_dependencies_count_only_when_the_project_says_so() {
    let chained = |transitive_dependencies, cross_project_apex| WorkspaceLayout {
        projects: vec![
            project(
                "/consumer",
                "",
                vec![PackageUnit {
                    transitive_dependencies,
                    ..unit("/consumer/app", "App", &["Middle"])
                }],
            ),
            project(
                "/provider",
                "",
                vec![
                    unit("/provider/middle", "Middle", &["Core"]),
                    unit("/provider/core", "Core", &[]),
                ],
            ),
        ],
        cross_project_apex,
    };
    let file = "/provider/core/Shared.cls";
    let mut index = WorkspaceIndex::from_files(chained(true, false), [(file, "class Shared {}")]);
    assert_eq!(
        files_named(&index, "Shared", CLIENT),
        [(file.into(), Visibility::Declared)]
    );

    // Not reached, it is another project's: seen only when the host allows.
    index.set_layout(chained(false, false));
    assert_eq!(files_named(&index, "Shared", CLIENT), []);
    index.set_layout(chained(false, true));
    assert_eq!(
        files_named(&index, "Shared", CLIENT),
        [(file.into(), Visibility::Undeclared)]
    );
}

#[test]
fn units_end_at_path_components_and_inside_their_project() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout {
            projects: vec![project(
                "/w",
                "",
                vec![unit("/w/src", "In", &[]), unit("/w-escape", "Out", &[])],
            )],
            cross_project_apex: false,
        },
        [
            ("/w-escape/Hidden.cls", "class Hidden {}"),
            ("/w/src/Visible.cls", "class Visible {}"),
        ],
    );
    // `/w-escape` is outside the project, so `Hidden` belongs to none.
    let client = "/w/src/Client.cls";
    assert_eq!(files_named(&index, "Hidden", client), []);
    assert_eq!(
        files_named(&index, "Visible", client),
        [("/w/src/Visible.cls".into(), Visibility::Own)]
    );
}

#[test]
fn importable_methods_come_from_reachable_packages() {
    let method = "global static String hello(Integer value) { return ''; }";
    let source = format!("global class Ctrl {{ @AuraEnabled {method} public void other() {{}} }}");
    let index = index(&[
        ("/provider/core/Ctrl.cls", &source),
        ("/provider/unpackaged/Loose.cls", &source),
    ]);

    let methods = index.importable_methods("/consumer");

    assert_eq!(methods.len(), 1);
    assert_eq!(methods[0].module, "@salesforce/apex/Ctrl.hello");
    assert_eq!(methods[0].declared.file, "/provider/core/Ctrl.cls");
    assert_eq!(methods[0].method.params[0].type_name, "Integer");
    assert!(methods[0].method.exposed.is_some());
}

#[test]
fn a_query_argument_may_be_passed_as_one_record() {
    let util = "public class Util {
        public Util() {}
        public static void one(Account x) {}
        public static void both(Account x) {}
        public static void both(List<Account> x) {}
        public static void many(List<Account> x) {}
        public static void text(String x) {}
        public static void count(Integer x) {}
        public static void any(SObject x) {}
        public static void any(List<SObject> x) {}
        public static void thing(Object x) {}
        public static void thing(Account x) {}
        public static void standard(Opportunity x) {}
    }";
    // The line of each declaration a call may mean.
    let lines = |call: &str| {
        let (source, offset) = take(
            &format!("class C {{ void m(List<Account> rows) {{ Util.^{call}; }} }}"),
            '^',
        );
        let files = [("/consumer/app/Util.cls", util), (CLIENT, source.as_str())];
        index(&files)
            .names_at(&Accounts, CLIENT, &source, offset)
            .names
            .iter()
            .map(|name| match name {
                ApexName::Declared(declared) => {
                    util[..declared.offset as usize].lines().count() - 1
                }
                other => panic!("{other:?}"),
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(lines("one([SELECT Id FROM Account])"), [2]);
    assert_eq!(lines("one([SELECT Id FROM Account LIMIT 1])"), [2]);
    // The list overload still wins, and a list of records fits it.
    assert_eq!(lines("both([SELECT Id FROM Account])"), [4]);
    assert_eq!(lines("many([SELECT Id FROM Account])"), [5]);
    // An overload that takes the list, however loosely, is the one.
    assert_eq!(lines("any([SELECT Id FROM Account])"), [9]);
    assert_eq!(lines("thing([SELECT Id FROM Account])"), [10]);
    // A standard object needs no metadata to be named after `FROM`.
    assert_eq!(lines("standard([SELECT Id FROM Opportunity])"), [12]);
    // Only the query itself: a list variable is not one record.
    assert_eq!(lines("one(rows)"), [0_usize; 0]);
    // A record is no text, and a count is no record.
    assert_eq!(lines("text([SELECT Id FROM Account])"), [0_usize; 0]);
    assert_eq!(lines("one([SELECT COUNT() FROM Account])"), [0_usize; 0]);
}

#[test]
fn importable_methods_say_when_their_parameters_are_unfinished() {
    let source = "global class Ctrl { @AuraEnabled global static String hello(Integer value, ; }";
    let index = index(&[("/provider/core/Ctrl.cls", source)]);

    let methods = index.importable_methods("/consumer");

    assert_eq!(methods.len(), 1);
    assert!(methods[0].method.incomplete);
    let mut index = index;
    let finished = source.replace(", ;", ") { return ''; }");
    let update = index.update_file("/provider/core/Ctrl.cls", &finished);
    assert_eq!(update.kind, UpdateKind::SemanticChange);
    assert!(!index.importable_methods("/consumer")[0].method.incomplete);
}

#[test]
fn updates_say_whether_declarations_changed() {
    let mut index = index(&[(CLIENT, "class C { void run() {;} }")]);
    let kinds = [
        "class C { void run() { } }",
        "/* moved */ class C { void run() {} }",
        "class C { void run(Integer count) {} }",
    ]
    .map(|text| index.update_file(CLIENT, text).kind);

    assert_eq!(
        kinds,
        [
            UpdateKind::Unchanged,
            UpdateKind::PositionsOnly,
            UpdateKind::SemanticChange
        ]
    );
    assert_eq!(index.remove_file(CLIENT).kind, UpdateKind::Removed);
    assert_eq!(index.types_named("C", CLIENT), []);
    assert_eq!(index.files_mentioning("run"), Vec::<String>::new());
}

#[test]
fn an_updated_index_equals_a_fresh_one() {
    let first = "public virtual class Base { public void run() {} }";
    let second = "public virtual class Base { public void go() {} }";
    let child = "class Child extends Base { void call() { run(); go(); } }";
    let base = "/provider/core/Base.cls";
    let mut updated = index(&[(base, first), (CLIENT, child)]);
    let go = child.rfind("go").unwrap() as u32;
    assert_eq!(declared_at(&updated, CLIENT, child, go), []);

    updated.update_file(base, second);

    let fresh = index(&[(CLIENT, child), (base, second)]);
    assert_eq!(updated.snapshot(), fresh.snapshot());
    assert_answers_alike(&updated, &fresh, &[(base, second), (CLIENT, child)]);
    for name in ["run", "go"] {
        let offset = child.rfind(name).unwrap() as u32;
        assert_eq!(
            declared_at(&updated, CLIENT, child, offset),
            declared_at(&fresh, CLIENT, child, offset)
        );
        assert_eq!(updated.files_mentioning(name), fresh.files_mentioning(name));
    }
}

#[test]
fn an_open_document_indexes_like_its_text() {
    use crate::documents::{Change, Documents};

    let text =
        "class C { /* é𝄞 */ /** Runs. */ @AuraEnabled public static void run() { work(); } }";
    let mut documents = Documents::new(false);
    documents.open(CLIENT, 1, text.to_owned());
    let mut from_store = WorkspaceIndex::new(layout());
    from_store
        .update_file_from_document(CLIENT, &documents)
        .unwrap();
    assert_eq!(from_store.snapshot(), index(&[(CLIENT, text)]).snapshot());
    assert_eq!(from_store.files_mentioning("work"), [CLIENT]);

    // After edits, from the facts the store read for them: a member added in
    // a block reparse, then a mention renamed.
    let at = u32::try_from(text[..text.find("work").unwrap()].encode_utf16().count()).unwrap();
    let edits = [(at, at, "int x; "), (at + 7, at + 11, "rest")];
    for (version, (start, end, insert)) in (2..).zip(edits) {
        let change = Change {
            range: Some((start, end)),
            text: insert,
        };
        documents.change(CLIENT, version, &[change]).unwrap();
        from_store
            .update_file_from_document(CLIENT, &documents)
            .unwrap();
        let edited = documents.text(CLIENT).unwrap();
        let fresh = index(&[(CLIENT, edited)]);
        assert_eq!(from_store.snapshot(), fresh.snapshot(), "{edited}");
        // Positions, with an exposed member's, and the text's fingerprint.
        assert!(!fresh.files[CLIENT].positions.exposed_members.is_empty());
        assert_eq!(
            from_store.files[CLIENT].positions, fresh.files[CLIENT].positions,
            "{edited}"
        );
        assert!(from_store.holds_text(CLIENT, edited));
    }
    assert_eq!(
        documents.text(CLIENT).unwrap(),
        "class C { /* é𝄞 */ /** Runs. */ @AuraEnabled public static void run() { int x; rest(); } }"
    );
    assert_eq!(from_store.files_mentioning("work"), [] as [&str; 0]);
    assert_eq!(from_store.files_mentioning("rest"), [CLIENT]);
    assert!(
        from_store
            .update_file_from_document("classes/Missing.cls", &documents)
            .is_none()
    );
}

fn signatures(source: &str) -> Vec<String> {
    let (source, offset) = take(source, '^');
    index(&[(CLIENT, &source)])
        .signature_help_at(&NoSchema, CLIENT, &source, offset)
        .map_or_else(Vec::new, |help| {
            help.signatures.into_iter().map(|it| it.label).collect()
        })
}

#[test]
fn signature_help_offers_the_overloads_a_call_can_reach() {
    let overloads = "void work(Integer value) {} static void work(String value) {}";
    assert_eq!(
        signatures(&format!(
            "class C {{ {overloads} static void run() {{ work(^); }} }}"
        )),
        ["void work(String value)"]
    );
    assert_eq!(
        signatures(&format!(
            "class C {{ {overloads} void run() {{ work(^1); }} }}"
        )),
        ["void work(Integer value)", "void work(String value)"]
    );
}

#[test]
fn signature_help_shows_an_unfinished_signature_as_unfinished() {
    assert_eq!(
        signatures("class C { void m(Integer a, ; void run() { m(^); } }"),
        ["void m(Integer a, …)"]
    );
    // No parameter is followed by `;`: `Integer a;` may be a field.
    assert_eq!(
        signatures("class C { void m(Integer a; void run() { m(^); } }"),
        ["void m(…)"]
    );
    assert_eq!(
        signatures("class C { void m(; void run() { m(^); } }"),
        ["void m(…)"]
    );
}

/// An `Account` with a lookup, and a child relationship to `Contact`.
struct Accounts;

impl Schema for Accounts {
    fn object(&self, name: &str, _: &str) -> Option<SchemaObject> {
        let field = |name: &str, kind: &str, reference_to: Option<&str>| SchemaField {
            name: name.into(),
            metadata_type: kind.into(),
            value_type: kind.into(),
            reference_to: reference_to.map(str::to_owned),
            ..SchemaField::default()
        };
        let fields = match name.to_ascii_lowercase().as_str() {
            "account" => vec![
                field("Name", "Text", None),
                field("OwnerId", "Lookup", Some("User")),
            ],
            "contact" => vec![field("Parent__c", "Lookup", Some("Account"))],
            _ => return None,
        };
        Some(SchemaObject {
            name: name.into(),
            fields,
        })
    }

    fn child_relationship(&self, parent: &str, relationship: &str, _: &str) -> Option<String> {
        (parent.eq_ignore_ascii_case("Account") && relationship.eq_ignore_ascii_case("Contacts"))
            .then(|| "Contact".into())
    }

    fn object_names(&self, _: &str) -> Vec<String> {
        vec!["Account".into(), "Contact".into()]
    }

    fn child_relationship_names(&self, _: &str, _: &str) -> Vec<String> {
        vec!["Contacts".into()]
    }
}

fn soql_name(query: &str) -> Vec<ApexName> {
    let (source, offset) = take(&format!("class C {{ Object o = [{query}]; }}"), '^');
    let found = index(&[(CLIENT, &source)]).names_at(&Accounts, CLIENT, &source, offset);
    assert!(found.is_soql);
    found.names
}

#[test]
fn queries_name_objects_fields_and_relationships() {
    assert_eq!(
        soql_name("SELECT Name FROM ^Account"),
        [ApexName::Object {
            name: "Account".into()
        }]
    );
    assert_eq!(
        soql_name("SELECT Id, (SELECT Id FROM ^Contacts) FROM Account"),
        [ApexName::Relationship {
            parent: "Account".into(),
            relationship: "Contacts".into()
        }]
    );
    let [ApexName::Field { object, field, .. }] =
        &soql_name("SELECT Parent__r.^Name FROM Contact")[..]
    else {
        panic!("a field");
    };
    assert_eq!((object.as_str(), field.as_str()), ("Account", "Name"));
}

#[test]
fn completion_offers_members_and_query_fields() {
    let complete = |source: &str| {
        let (source, offset) = take(source, '^');
        let found = index(&[(CLIENT, &source)]).completion_at(&Accounts, CLIENT, &source, offset);
        let found = found.expect("a completion");
        let mut labels: Vec<_> = found.items.into_iter().map(|item| item.label).collect();
        labels.sort_unstable();
        (found.context, labels)
    };
    let (context, labels) = complete(
        "class Gate { public Integer shown; public void open() {} } \
         class C { void run(Gate gate) { gate.^ } }",
    );
    assert_eq!(context, CompletionContext::Member);
    assert_eq!(labels, ["open", "shown"]);

    let (context, labels) = complete("class C { Object o = [SELECT ^ FROM Contact]; }");
    assert_eq!(context, CompletionContext::SoqlField);
    assert!(labels.contains(&"Parent__c".to_owned()), "{labels:?}");
}

#[test]
fn completion_items_name_the_files_only_of_types_neither_owned_nor_declared() {
    // `App` declares `Core`; `Lib` is a sibling package of the same project
    // that `App` does not declare; `/stranger` is another project, which
    // only `cross_project_apex` lets `Client` see.
    let layout = |cross_project_apex| WorkspaceLayout {
        projects: vec![
            project(
                "/consumer",
                "",
                vec![
                    unit("/consumer/app", "App", &["Core"]),
                    unit("/consumer/lib", "Lib", &[]),
                ],
            ),
            project("/provider", "", vec![unit("/provider/core", "Core", &[])]),
            project("/stranger", "", vec![unit("/stranger/src", "Odd", &[])]),
        ],
        cross_project_apex,
    };
    let declared = "/provider/core/Declared.cls";
    let sibling = "/consumer/lib/Sibling.cls";
    let stranger = "/stranger/src/Stranger.cls";
    let virtual_class = |name: &str, extends: &str, method: &str| {
        format!(
            "public virtual class {name} {extends} {{ public void {method}() {{}} \
             public void act({name} overload) {{}} public class Nested{name} {{}} \
             public static void make() {{}} }}"
        )
    };
    let files = [
        (stranger, virtual_class("Stranger", "", "odd")),
        (
            sibling,
            virtual_class("Sibling", "extends Stranger", "near"),
        ),
        (
            declared,
            virtual_class("Declared", "extends Sibling", "far"),
        ),
    ];
    let complete_with = |cross_project_apex, source: &str| {
        let (source, offset) = take(source, '^');
        let mut all: Vec<(&str, &str)> = files.iter().map(|(f, t)| (*f, t.as_str())).collect();
        all.push((CLIENT, &source));
        let index = WorkspaceIndex::from_files(layout(cross_project_apex), all);
        let found = index.completion_at(&Accounts, CLIENT, &source, offset)?;
        let mut items: Vec<(String, Vec<String>)> = found
            .items
            .into_iter()
            .map(|item| (item.label, item.files))
            .collect();
        items.sort();
        Some(items)
    };
    let complete = |source: &str| complete_with(true, source).expect("a completion");
    let files_of = |items: &[(String, Vec<String>)], label: &str| {
        let item = items.iter().find(|(known, _)| known == label);
        item.expect("an item").1.clone()
    };

    // `Client` extends the declared type, whose lineage leaves the boundary.
    let members = complete(
        "public class Client extends Declared { public void own() {} void run() { this.^ } }",
    );
    assert_eq!(files_of(&members, "own"), Vec::<String>::new());
    assert_eq!(files_of(&members, "far"), Vec::<String>::new());
    assert_eq!(files_of(&members, "near"), [sibling]);
    assert_eq!(files_of(&members, "odd"), [stranger]);
    // Overloads share one item, which names every undecided type's file.
    assert_eq!(files_of(&members, "act"), [sibling, stranger]);

    // A type the engine ranks undeclared: its members and inner types.
    for (receiver, file) in [("Stranger", stranger), ("Sibling", sibling)] {
        let items = complete(&format!(
            "public class Client {{ void run() {{ {receiver}.^ }} }}"
        ));
        assert_ne!(items.len(), 0);
        for (label, files) in &items {
            assert_eq!(files, &[file], "{receiver}.{label}");
        }
    }
    let items = complete("public class Client { void run() { Declared.^ } }");
    assert!(items.iter().all(|(_, files)| files.is_empty()), "{items:?}");

    // SObject fields and variables never carry files.
    let items = complete("public class Client { void run(Contact c) { c.^ } }");
    assert!(items.iter().all(|(_, files)| files.is_empty()));

    // Without the option, each supertype resolves from its own file:
    // `/provider` cannot see `Sibling`, so `Declared`'s lineage ends there and
    // its inherited members are unknown. A sibling package stays visible.
    let labels = |items: Vec<(String, Vec<String>)>| -> Vec<String> {
        items.into_iter().map(|(label, _)| label).collect()
    };
    let members = complete_with(
        false,
        "public class Client extends Declared { public void own() {} void run() { this.^ } }",
    );
    assert_eq!(
        labels(members.expect("a completion")),
        ["act", "far", "own", "run"]
    );
    let members = complete_with(
        false,
        "public class Client extends Sibling { void run() { this.^ } }",
    );
    assert_eq!(
        labels(members.expect("a completion")),
        ["act", "near", "run"]
    );
    let unseen = complete_with(false, "public class Client { void run() { Stranger.^ } }");
    assert_eq!(unseen, None);
}

#[test]
fn a_question_crosses_as_json() {
    let source = "class C { void run() { run(); } }";
    let index = index(&[(CLIENT, source)]);
    let offset = source.rfind("run").unwrap();
    let question = format!(r#"{{"kind":"namesAt","file":"{CLIENT}","offset":{offset}}}"#);
    let answered: serde_json::Value =
        serde_json::from_str(&answer(&index, &NoSchema, &question, source.into()).unwrap())
            .unwrap();

    assert_eq!(answered["names"][0]["kind"], "declared");
    assert_eq!(answered["names"][0]["name"], "run");
    assert_eq!(answered["names"][0]["member"]["kind"], "method");
    assert!(answer(&index, &NoSchema, r#"{"kind":"missing"}"#, "".into()).is_err());
}

#[test]
fn a_host_is_asked_for_objects_and_its_first_failure_fails_the_question() {
    use std::cell::RefCell;

    let source = "class C { void run(Account a) { a.Contacts.size(); a.Name.length(); } }";
    let index = index(&[(CLIENT, source)]);
    let offset = source.find("Contacts").unwrap();
    let question = format!(r#"{{"kind":"namesAt","file":"{CLIENT}","offset":{offset}}}"#);
    let account = r#"{"name":"Account","fields":[{"name":"Name","metadataType":"Text"}]}"#;

    let asked = RefCell::new(Vec::new());
    let answered = answer_with_host(&index, &question, source.into(), |kind, name, file| {
        asked
            .borrow_mut()
            .push(format!("{kind} {name} {}", file == CLIENT));
        Ok::<_, ()>(match kind {
            "object" => Some(account.to_owned()),
            "childRelationship" => Some(r#""Contact""#.to_owned()),
            _ => None,
        })
    })
    .unwrap();
    let answered: serde_json::Value = serde_json::from_str(&answered).unwrap();
    assert_eq!(answered["names"][0]["kind"], "field");
    assert_eq!(answered["names"][0]["field"], "Contacts");
    let asked = asked.into_inner();
    assert!(
        asked.contains(&"object Account true".to_owned()),
        "{asked:?}"
    );
    assert!(
        asked.contains(&"childRelationship Account.Contacts true".to_owned()),
        "{asked:?}"
    );

    // The first failure is the question's, though later calls answer.
    let calls = RefCell::new(0);
    let failed = answer_with_host(&index, &question, source.into(), |_, _, _| {
        *calls.borrow_mut() += 1;
        if *calls.borrow() == 1 {
            Err("first")
        } else {
            Ok(Some(account.to_owned()))
        }
    });
    assert!(*calls.borrow() > 1, "later calls were made");
    assert!(matches!(failed, Err(HostError::Host("first"))));

    let malformed = answer_with_host(&index, &question, source.into(), |_, _, _| {
        Ok::<_, ()>(Some("not JSON".to_owned()))
    });
    assert!(matches!(malformed, Err(HostError::Json(_))));
    let unknown = answer_with_host(&index, r#"{"kind":"missing"}"#, "".into(), |_, _, _| {
        Ok::<_, ()>(None)
    });
    assert!(matches!(unknown, Err(HostError::Json(_))));
}

#[test]
fn an_open_document_answers_as_its_text() {
    use crate::documents::{Change, Documents};

    // Astral characters, a query, a label, an unfinished statement and a call.
    let text = "class C { // 😀\n\tString s = Label.Greeting;\n\tvoid run(Gate gate) {\n\
                \t\tObject o = [SELECT Name, (SELECT Id FROM Contacts) FROM Account WHERE Id = :gate.id];\n\
                \t\tgate.open(1, 'é😀'); gate.\n\t}\n}\nclass Gate { public Id id; public void open(Integer a, String b) {} }";
    let mut documents = Documents::new(true);
    documents.open(CLIENT, 1, text.to_owned());
    let mut index = index(&[]);
    index.update_file_from_document(CLIENT, &documents).unwrap();

    let same_answers = |index: &WorkspaceIndex, documents: &Documents| {
        let generation = documents.generation(CLIENT).unwrap();
        let text = documents.text(CLIENT).unwrap().to_owned();
        let length = text.encode_utf16().count() as u32;
        let mut questions = vec![
            format!(r#"{{"kind":"labelUses","file":"{CLIENT}"}}"#),
            format!(r#"{{"kind":"occurrences","file":"{CLIENT}","name":"gate","isType":false}}"#),
        ];
        for offset in 0..=length {
            for kind in ["namesAt", "completionAt", "signatureHelpAt"] {
                questions.push(format!(
                    r#"{{"kind":"{kind}","file":"{CLIENT}","offset":{offset}}}"#
                ));
            }
        }
        for question in questions {
            let kept = documents.question_text(CLIENT, generation, length).unwrap();
            assert_eq!(
                answer(index, &Accounts, &question, kept).unwrap(),
                answer(index, &Accounts, &question, (&text).into()).unwrap(),
                "{question}"
            );
        }
        // Another generation or length is not the text the caller means.
        assert!(
            documents
                .question_text(CLIENT, generation - 1, length)
                .is_none()
        );
        assert!(
            documents
                .question_text(CLIENT, generation, length + 1)
                .is_none()
        );
    };
    same_answers(&index, &documents);

    // After an edit the tokens are read again from the new text.
    let at = text.find("gate.\n").unwrap();
    let at = text[..at].encode_utf16().count() as u32;
    let change = Change {
        range: Some((at, at + 4)),
        text: "this.run(null); [SELECT Id FROM Contact]",
    };
    documents.change(CLIENT, 2, &[change]).unwrap();
    index.update_file_from_document(CLIENT, &documents).unwrap();
    same_answers(&index, &documents);

    // Opened again at the same version, it is another generation.
    let generation = documents.generation(CLIENT).unwrap();
    documents.close(CLIENT);
    documents.open(CLIENT, 2, text.to_owned());
    assert_ne!(documents.generation(CLIENT), Some(generation));
}

impl WorkspaceIndex {
    /// Panics unless every name is held exactly as often as files and types
    /// hold it, forgotten names are unheld, every type slot is live or
    /// vacant, and every live type is listed under its name in key order.
    fn check_holders(&self) {
        let mut held = vec![0_u32; self.names.names.len()];
        for file in self.files.values() {
            for name in &file.mentions {
                held[name.0] += 1;
            }
        }
        for record in self.types.iter().flatten() {
            held[record.name.0] += 1;
        }
        assert_eq!(held, self.names.holders, "holders");
        for (id, name) in self.names.names.iter().enumerate() {
            let is_forgotten = self.names.forgotten.contains(&NameId(id));
            assert_eq!(is_forgotten, held[id] == 0, "{name:?}");
            if !is_forgotten {
                assert_eq!(self.names.ids.get(name), Some(&NameId(id)));
            }
        }
        assert_eq!(
            self.names.ids.len() + self.names.forgotten.len(),
            held.len()
        );
        let live = self.types.iter().flatten().count();
        assert_eq!(live, self.type_ids.len());
        let named: usize = self.by_name.values().map(Vec::len).sum();
        assert_eq!(named, live, "every type is listed by its name once");
        for (name, ids) in &self.by_name {
            let records: Vec<_> = ids.iter().map(|&id| self.record(id).unwrap()).collect();
            assert!(records.iter().all(|record| record.name == *name));
            assert!(
                records.is_sorted_by(|left, right| left.item.key < right.item.key),
                "{name:?} in key order"
            );
        }
        assert_eq!(live + self.vacant_types.len(), self.types.len());
    }
}

/// Asserts that two indexes of the same files give the same answers, in the
/// same order, to every question about the files: at each offset, about each
/// identifier they contain, and about each project.
#[track_caller]
fn assert_answers_alike(index: &WorkspaceIndex, fresh: &WorkspaceIndex, files: &[(&str, &str)]) {
    let mut identifiers: Vec<&str> = files
        .iter()
        .flat_map(|(_, text)| text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')))
        .filter(|word| word.starts_with(|c: char| c.is_ascii_alphabetic()))
        .collect();
    identifiers.sort_unstable();
    identifiers.dedup();

    let mut questions: Vec<(String, &str)> = Vec::new();
    for &(file, text) in files {
        for offset in 0..=text.encode_utf16().count() {
            for kind in ["namesAt", "completionAt", "signatureHelpAt"] {
                questions.push((
                    format!(r#"{{"kind":"{kind}","file":"{file}","offset":{offset}}}"#),
                    text,
                ));
            }
            questions.push((
                format!(
                    r#"{{"kind":"relations","members":[{{"file":"{file}","offset":{offset}}}]}}"#
                ),
                "",
            ));
        }
        for name in &identifiers {
            for kind in ["typesNamed", "resolveDeclarationTypes"] {
                questions.push((
                    format!(r#"{{"kind":"{kind}","reference":"{name}","fromFile":"{file}"}}"#),
                    "",
                ));
            }
            for is_type in [false, true] {
                questions.push((
                    format!(
                        r#"{{"kind":"occurrences","file":"{file}","name":"{name}","isType":{is_type}}}"#
                    ),
                    text,
                ));
            }
        }
    }
    for name in &identifiers {
        questions.push((
            format!(r#"{{"kind":"filesMentioning","name":"{name}"}}"#),
            "",
        ));
    }
    for project in &index.layout.projects {
        questions.push((
            format!(
                r#"{{"kind":"importableMethods","projectRoot":"{}"}}"#,
                project.root
            ),
            "",
        ));
    }
    for (question, text) in questions {
        assert_eq!(
            answer(index, &Accounts, &question, text.into()).unwrap(),
            answer(fresh, &Accounts, &question, text.into()).unwrap(),
            "{question}"
        );
    }
}

#[test]
fn answers_do_not_depend_on_edit_history() {
    const BASE: &str = "/consumer/app/Base.cls";
    const GATE_A: &str = "/consumer/app/a/Gate.cls";
    const GATE_B: &str = "/consumer/app/b/Gate.cls";
    const LAMP: &str = "/consumer/app/Lamp.cls";
    const SCRATCH: &str = "/consumer/app/Scratch.cls";
    let base = "public virtual class Base { public virtual void open() {} }";
    let gate = "public class Gate extends Base { public override void open() {} }";
    let lamp = "public class Lamp extends Base { public override void open() {} }";
    let client =
        "class Client { void run(Gate g, Base b, Lamp l) { g.open(); b.open(); l.open(); L } }";
    let files = [
        (BASE, base),
        (CLIENT, client),
        (LAMP, lamp),
        (GATE_A, gate),
        (GATE_B, gate),
    ];
    let fresh = index(&files);

    // Two files are removed, their slots given to another file's types, and
    // they come back: in new slots, and after the files they came before.
    let mut index = index(&files);
    index.remove_file(GATE_A);
    index.remove_file(LAMP);
    index.update_file(SCRATCH, "class Scratch {} class Scratch2 {}");
    index.update_file(LAMP, lamp);
    index.update_file(GATE_A, gate);
    index.remove_file(SCRATCH);
    index.check_holders();
    assert_eq!(index.snapshot(), fresh.snapshot());
    assert_answers_alike(&index, &fresh, &files);

    // Nor on the order in which the host passes the files.
    let reversed: Vec<_> = files.iter().rev().copied().collect();
    assert_answers_alike(&self::index(&reversed), &fresh, &files);
}

#[test]
fn names_and_types_typed_and_deleted_do_not_accumulate() {
    const KEPT: &str = "/consumer/app/Kept.cls";
    let kept = "class Kept { Integer shared; }";
    let mut index = index(&[(KEPT, kept), (CLIENT, "class Client { Kept k; }")]);
    let settled = |index: &WorkspaceIndex| {
        index.check_holders();
        (index.names.ids.len(), index.type_ids.len())
    };
    let start = settled(&index);

    let mut highest = (0, 0, 0);
    for round in 0..200 {
        // A new local name, a renamed class and a file added and removed.
        index.update_file(
            CLIENT,
            &format!(
                "class Client{round} {{ Kept k; void run() {{ Integer local{round} = shared; }} }}"
            ),
        );
        index.update_file(
            "/consumer/app/Scratch.cls",
            &format!("class Scratch{round} {{}} class Scratch {{}}"),
        );
        index.check_holders();
        index.remove_file("/consumer/app/Scratch.cls");
        index.check_holders();
        highest = (
            highest.0.max(index.names.names.len()),
            highest.1.max(index.types.len()),
            highest.2.max(index.memory().total_bytes()),
        );
        // What is live still answers.
        assert_eq!(index.types_named("Kept", CLIENT).len(), 1);
        assert_eq!(
            index.types_named(&format!("Scratch{round}"), CLIENT).len(),
            0
        );
        assert_eq!(index.files_mentioning("shared"), [CLIENT, KEPT]);
    }
    index.update_file(CLIENT, "class Client { Kept k; }");
    assert_eq!(settled(&index), start);
    // Slots are bounded by what was live at once, not by what was ever typed.
    assert!(highest.0 < 20 && highest.1 < 8, "{highest:?}");

    // A fresh index of the same files answers alike.
    let files = [(KEPT, kept), (CLIENT, "class Client { Kept k; }")];
    let fresh = self::index(&files);
    assert_eq!(index.snapshot(), fresh.snapshot());
    assert_answers_alike(&index, &fresh, &files);
    assert_eq!(
        index.files_mentioning("kept"),
        fresh.files_mentioning("kept")
    );
}

#[test]
fn a_type_declared_twice_in_one_file_is_held_once() {
    let mut index = index(&[(CLIENT, "class Twice {} class Twice {}")]);
    index.check_holders();
    assert_eq!(index.types_named("Twice", CLIENT).len(), 1);
    index.update_file(CLIENT, "class Once {}");
    index.check_holders();
    index.remove_file(CLIENT);
    index.check_holders();
    assert!(index.names.ids.is_empty() && index.type_ids.is_empty());
}

/// `alpha` declares `Holder`, whose field type `Gadget` it does not declare,
/// and `Base`; `gamma` declares its own `Gadget` and no dependency; `user`
/// depends on `alpha`; `mono` has two packages, and `app` does not declare
/// `lib`. Issue #292.
fn boundary_layout(cross_project_apex: bool) -> WorkspaceLayout {
    WorkspaceLayout {
        projects: vec![
            project("/alpha", "", vec![unit("/alpha/src", "Alpha", &[])]),
            project("/gamma", "", vec![unit("/gamma/src", "Gamma", &[])]),
            project("/user", "", vec![unit("/user/src", "User", &["Alpha"])]),
            project(
                "/mono",
                "",
                vec![unit("/mono/lib", "Lib", &[]), unit("/mono/app", "App", &[])],
            ),
        ],
        cross_project_apex,
    }
}

const BOUNDARY_GAMMA: &str = "/gamma/src/Client.cls";
const BOUNDARY_USER: &str = "/user/src/Client.cls";
const BOUNDARY_APP: &str = "/mono/app/Client.cls";
const BOUNDARY_CLIENT: &str = "public class Client extends Base { \
     void run() { Holder.inst.spin(1); inherited(); } }";
const BOUNDARY_APP_CLIENT: &str = "public class Client { void run() { Lib.inst.inst = null; } }";
const BOUNDARY_GADGET: &str = "public class Gadget { public void spin(Integer n) {} }";

fn boundary_files() -> Vec<(&'static str, &'static str)> {
    vec![
        (
            "/alpha/src/Holder.cls",
            "public class Holder { public static Gadget inst; }",
        ),
        (
            "/alpha/src/Base.cls",
            "public virtual class Base { public void inherited() {} }",
        ),
        ("/gamma/src/Gadget.cls", BOUNDARY_GADGET),
        (BOUNDARY_GAMMA, BOUNDARY_CLIENT),
        (BOUNDARY_USER, BOUNDARY_CLIENT),
        (
            "/mono/lib/Lib.cls",
            "public class Lib { public static Lib inst; }",
        ),
        (BOUNDARY_APP, BOUNDARY_APP_CLIENT),
    ]
}

/// The files declaring what the last `name` in `source` stands for.
fn declaring_files(index: &WorkspaceIndex, file: &str, source: &str, name: &str) -> Vec<String> {
    let offset = u32::try_from(source.rfind(name).unwrap()).unwrap();
    declared_at(index, file, source, offset)
        .into_iter()
        .map(|declared| declared.file)
        .collect()
}

#[test]
fn types_of_undeclared_projects_do_not_resolve_by_default() {
    let index = WorkspaceIndex::from_files(boundary_layout(false), boundary_files());
    let at = |file, source, name| declaring_files(&index, file, source, name);
    let none = Vec::<String>::new();

    // A chain through a type the asker cannot see, a supertype of another
    // project, and a field type its own project cannot see all stop.
    assert_eq!(at(BOUNDARY_GAMMA, BOUNDARY_CLIENT, "Holder"), none);
    assert_eq!(at(BOUNDARY_GAMMA, BOUNDARY_CLIENT, "spin"), none);
    assert_eq!(at(BOUNDARY_GAMMA, BOUNDARY_CLIENT, "inherited"), none);
    assert_eq!(
        at(BOUNDARY_USER, BOUNDARY_CLIENT, "inst"),
        ["/alpha/src/Holder.cls"]
    );
    assert_eq!(
        at(BOUNDARY_USER, BOUNDARY_CLIENT, "inherited"),
        ["/alpha/src/Base.cls"]
    );
    assert_eq!(at(BOUNDARY_USER, BOUNDARY_CLIENT, "spin"), none);

    // A sibling package of the same project stays visible, undeclared.
    assert_eq!(
        at(BOUNDARY_APP, BOUNDARY_APP_CLIENT, "inst"),
        ["/mono/lib/Lib.cls"]
    );
    assert_eq!(
        files_named(&index, "Lib", BOUNDARY_APP),
        [("/mono/lib/Lib.cls".into(), Visibility::Undeclared)]
    );
}

#[test]
fn types_of_undeclared_projects_resolve_when_the_host_allows_it() {
    let index = WorkspaceIndex::from_files(boundary_layout(true), boundary_files());
    let at = |file, source, name| declaring_files(&index, file, source, name);

    assert_eq!(
        at(BOUNDARY_GAMMA, BOUNDARY_CLIENT, "inst"),
        ["/alpha/src/Holder.cls"]
    );
    assert_eq!(
        at(BOUNDARY_GAMMA, BOUNDARY_CLIENT, "inherited"),
        ["/alpha/src/Base.cls"]
    );
    // `alpha`'s `Gadget` is read as the only one in the workspace, as the
    // option asks.
    assert_eq!(
        at(BOUNDARY_USER, BOUNDARY_CLIENT, "spin"),
        ["/gamma/src/Gadget.cls"]
    );
}

#[test]
fn types_of_several_undeclared_projects_stay_ambiguous() {
    // Two projects declaring it, neither of them the asker's own nor
    // declared, leave the name ambiguous rather than pick one.
    let mut files = boundary_files();
    files.push(("/mono/lib/Gadget.cls", BOUNDARY_GADGET));
    let index = WorkspaceIndex::from_files(boundary_layout(true), files);

    assert_eq!(
        files_named(&index, "Gadget", "/alpha/src/Holder.cls"),
        [
            ("/gamma/src/Gadget.cls".into(), Visibility::Undeclared),
            ("/mono/lib/Gadget.cls".into(), Visibility::Undeclared),
        ]
    );
    assert_eq!(
        declaring_files(&index, BOUNDARY_USER, BOUNDARY_CLIENT, "spin"),
        Vec::<String>::new()
    );
}

#[test]
fn files_that_are_not_apex_name_classes_of_undeclared_projects() {
    // A page's controller or a Flow's action is not kept to the project, as
    // the host's routing does not keep metadata to it.
    let index = WorkspaceIndex::from_files(boundary_layout(false), boundary_files());
    let holder = [("/alpha/src/Holder.cls".into(), Visibility::Undeclared)];

    assert_eq!(
        files_named(&index, "Holder", "/gamma/src/pages/P.page"),
        holder
    );
    assert_eq!(
        files_named(&index, "Holder", "/gamma/src/flows/F.flow-meta.xml"),
        holder
    );
    assert_eq!(files_named(&index, "Holder", "/gamma/src/Other.CLS"), []);
    assert_eq!(files_named(&index, "Holder", "/gamma/src/On.trigger"), []);
}

#[test]
fn pages_of_files_mentioning_a_name_list_together_what_one_question_lists() {
    let files: Vec<(String, String)> = (0..7)
        .map(|n| {
            (
                format!("/w/C{}.cls", 7 - n),
                format!(
                    "class C{n} {{ void a() {{ {} }} }}",
                    if n == 3 { "" } else { "run();" }
                ),
            )
        })
        .collect();
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        files
            .iter()
            .map(|(path, text)| (path.as_str(), text.as_str())),
    );
    let whole = index.files_mentioning("run");
    assert_eq!(whole.len(), 6);
    for limit in 1..=8 {
        let mut listed: Vec<String> = Vec::new();
        loop {
            let page = index.files_mentioning_page("run", listed.last().map(String::as_str), limit);
            assert!(page.files.len() <= limit);
            assert_eq!(
                page.has_more,
                page.files.len() == limit && listed.len() + limit < whole.len()
            );
            listed.extend(page.files);
            if !page.has_more {
                break;
            }
        }
        assert_eq!(listed, whole, "pages of {limit}");
    }
    assert_eq!(
        index.files_mentioning_page("absent", None, 2),
        FilesPage::default()
    );
    let wired = answer(
        &index,
        &NoSchema,
        r#"{"kind":"filesMentioning","name":"run","after":"/w/C2.cls","limit":2}"#,
        "".into(),
    )
    .expect("an answer");
    assert_eq!(
        wired,
        r#"{"files":["/w/C3.cls","/w/C5.cls"],"hasMore":true}"#
    );
}

#[test]
fn a_page_of_no_files_lists_one_so_that_pages_advance() {
    let index = WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [
            ("/w/A.cls", "class A { void a() { run(); } }"),
            ("/w/B.cls", "class B { void b() { run(); } }"),
        ],
    );
    let page = index.files_mentioning_page("run", None, 0);
    assert_eq!(page.files, ["/w/A.cls"]);
    assert!(page.has_more);
}

#[test]
fn windows_of_the_places_that_spell_a_name_list_together_what_one_question_lists() {
    let util = "public class Util { public static void run() {} public void run(Integer a) {} }";
    let caller = "public class Caller { void go(Util u) { Util.run(); u.run(1); run(); x.run(); Util.run(); } }";
    let files = [("/w/Util.cls", util), ("/w/Caller.cls", caller)];
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), files.iter().copied());
    let whole = index
        .occurrences(&NoSchema, "/w/Caller.cls", caller, "run", false)
        .expect("the indexed text");
    assert_eq!(whole.len(), 5);
    for limit in 1..=6 {
        let mut listed = Vec::new();
        let mut from = 0;
        loop {
            let window = index
                .occurrences_in_window(
                    &NoSchema,
                    "/w/Caller.cls",
                    caller,
                    "run",
                    false,
                    Some(Window { from, limit }),
                )
                .expect("the indexed text");
            assert!(window.occurrences.len() <= limit as usize);
            listed.extend(window.occurrences);
            match window.next {
                Some(next) => {
                    assert_eq!(next, from + limit);
                    from = next;
                }
                None => break,
            }
        }
        assert_eq!(listed, whole, "windows of {limit}");
    }
    assert!(
        index
            .occurrences_in_window(
                &NoSchema,
                "/w/Caller.cls",
                "class Caller {}",
                "run",
                false,
                None
            )
            .is_none()
    );
    let wired = answer(
        &index,
        &NoSchema,
        r#"{"kind":"occurrences","file":"/w/Caller.cls","name":"run","isType":false,"from":3,"limit":1}"#,
        caller.into(),
    )
    .expect("an answer");
    let direct = index
        .occurrences_in_window(
            &NoSchema,
            "/w/Caller.cls",
            caller,
            "run",
            false,
            Some(Window { from: 3, limit: 1 }),
        )
        .expect("the indexed text");
    assert_eq!(wired, serde_json::to_string(&direct).expect("json"));
    assert!(wired.ends_with(r#""next":4}"#), "{wired}");
}

#[test]
fn a_window_of_no_places_reads_one_so_that_windows_advance() {
    let caller = "public class Caller { void go() { run(); run(); } void run() {} }";
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), [("/w/Caller.cls", caller)]);
    let window = index
        .occurrences_in_window(
            &NoSchema,
            "/w/Caller.cls",
            caller,
            "run",
            false,
            Some(Window { from: 0, limit: 0 }),
        )
        .expect("the indexed text");
    assert_eq!(window.occurrences.len(), 1);
    assert_eq!(window.next, Some(1));
}

/// What each place that spells `name` in a query stands for: the object and
/// field, `?` where a path cannot be followed, `-` for nothing.
#[test]
fn a_search_for_a_call_reads_no_query_but_its_binds() {
    let source = "class C { String id() { Object a = [SELECT Id FROM Account WHERE Id = :id()]; return id(); } }";
    let offsets = |sought: Sought| -> Vec<u32> {
        index(&[(CLIENT, source)])
            .occurrences(&Accounts, CLIENT, source, "id", sought)
            .expect("the indexed text")
            .iter()
            .map(|found| found.offset)
            .collect()
    };
    let at = |text: &str| u32::try_from(source.find(text).expect("written")).unwrap();
    let calls = [at("id() {"), at("id()];"), at("id(); }")];
    assert_eq!(offsets(Sought::Call), calls);
    // Other searches list the query's own two words too.
    assert_eq!(offsets(Sought::Member).len(), 5);
}

fn query_uses(body: &str, name: &str) -> Vec<String> {
    let source = format!("class C {{ void m(String Name) {{ {body} }} }}");
    index(&[(CLIENT, &source)])
        .occurrences(&Accounts, CLIENT, &source, name, false)
        .expect("the indexed text")
        .iter()
        .map(|found| match &found.names[..] {
            [ApexName::Field { object, field, .. }] => format!("{object}.{field}"),
            [ApexName::Object { name }] => name.clone(),
            _ if found.is_undecided => "?".into(),
            _ => "-".into(),
        })
        .collect()
}

#[test]
fn a_search_reads_the_fields_that_queries_name() {
    assert_eq!(
        query_uses(
            "Object o = [SELECT Name FROM Account WHERE Name != null ORDER BY name];",
            "Name"
        ),
        // The parameter, then the query's three.
        ["-", "Account.Name", "Account.Name", "Account.name"]
    );
    assert_eq!(
        query_uses(
            "Object o = [SELECT Id, (SELECT Parent__c FROM Contacts) FROM Account];",
            "Parent__c"
        ),
        ["Contact.Parent__c"]
    );
    assert_eq!(
        query_uses(
            "Object o = [SELECT Id FROM Account WHERE Id IN (SELECT Parent__c FROM Contact)];",
            "Parent__c"
        ),
        ["Contact.Parent__c"]
    );
    assert_eq!(
        query_uses("Object o = [SELECT Parent__r.Name FROM Contact];", "Name")[1..],
        ["Account.Name"]
    );
    // While typing.
    assert_eq!(
        query_uses("Object o = [SELECT Name FROM Account WHERE ", "Name")[1..],
        ["Account.Name"]
    );
}

#[test]
fn a_query_name_the_schema_does_not_lead_to_is_undecided() {
    assert_eq!(
        query_uses("Object o = [SELECT Missing__r.Name FROM Contact];", "Name")[1..],
        ["?"]
    );
    // An object without the name has no such field.
    assert_eq!(
        query_uses("Object o = [SELECT Name FROM Unknown__c];", "Name")[1..],
        ["-"]
    );
}

#[test]
fn a_bind_in_a_query_stays_apex() {
    assert_eq!(
        query_uses(
            "Object o = [SELECT Id FROM Account WHERE Name = :Name];",
            "Name"
        ),
        ["-", "Account.Name", "-"]
    );
}

#[test]
fn a_query_name_is_not_an_apex_member_of_the_same_name() {
    // `Account.Missing` is no field of the schema, so the class's own
    // property is not used by the query.
    let source =
        "class C { String Missing; void m() { Object o = [SELECT Missing FROM Account]; } }";
    let found = index(&[(CLIENT, source)])
        .occurrences(&Accounts, CLIENT, source, "Missing", false)
        .expect("the indexed text");
    assert!(
        found[1].names.is_empty() && !found[1].is_undecided,
        "{found:?}"
    );
}

#[test]
fn past_an_undescribed_relationship_the_apex_rules_still_read_an_object_and_field() {
    assert_eq!(
        query_uses("Object o = [SELECT Account.Name FROM Undescribed];", "Name")[1..],
        ["Account.Name"]
    );
}

#[test]
fn each_query_of_a_file_is_read_as_the_whole_file_reads_it() {
    // Text before and inside the queries takes more bytes than UTF-16 units.
    let body = "String s = 'æ😀';
        Object a = [SELECT Name FROM Account WHERE Name != 'ø😀' AND Name != null];
        Object b = [SELECT Parent__r.Name, (SELECT Name FROM Contacts) FROM Contact];";
    let found = query_uses(body, "Name")[1..].to_vec();
    assert_eq!(found.len(), 5);
    assert_eq!(found[..4], ["Account.Name"; 4]);
    // A query left unclosed reads the whole file, with the same answers.
    let unclosed = format!("{body}\n        Object d = [SELECT Name FROM Account WHERE ");
    assert_eq!(query_uses(&unclosed, "Name")[1..][..5], found);
}

#[test]
fn a_supertype_clause_names_types_whatever_members_are_spelled_alike() {
    // Apex names ignore case. A static of the outer class, and a member of
    // the class itself, spell the interface.
    assert_resolves(
        "class Outer { public interface $Gateway {} static Gateway gateway; \
         public class Impl implements Gate^way {} }",
    );
    assert_resolves("interface $Gateway {} class C implements Gate^way { Integer gateway; }");
    assert_resolves("virtual class $Base {} class C extends Ba^se { static Integer base; }");
    assert_resolves(
        "interface Runs {} interface $Gateway {} \
         class C implements Runs, Gate^way { Integer gateway; }",
    );
    // A qualified name is one type, from its first part on.
    assert_resolves(
        "class $Outer { public interface Gateway {} } \
         class C implements Out^er.Gateway { Integer outer; }",
    );
    assert_resolves(
        "class Outer { public interface $Gateway {} } \
         class C implements Outer.Gate^way { Outer outer; static Integer gateway; }",
    );
    // An interface may extend several.
    assert_resolves(
        "interface Runs {} interface $Gateway {} \
         interface Both extends Runs, Gate^way {}",
    );
    // A platform type that a member spells is not that member.
    assert_resolves("class C implements Database.Batch^able<SObject> { Integer batchable; }");
    // Past the header, a name is read as before.
    assert_resolves(
        "interface Gateway {} class C implements Gateway { Integer $gateway; \
         void run() { gate^way = 1; } }",
    );
}
