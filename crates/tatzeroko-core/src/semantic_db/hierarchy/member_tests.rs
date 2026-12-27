//! The implementations of methods and properties.

use crate::semantic_db::{Certainty, Implementations, NoSchema, WorkspaceIndex, WorkspaceLayout};

/// The implementations at the `at`-th character of the first `needle` in a
/// file of `files`.
fn at(files: &[(&str, &str)], file: &str, needle: &str) -> Implementations {
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), files.iter().copied());
    let text = files
        .iter()
        .find(|(path, _)| *path == file)
        .expect("the file")
        .1;
    let byte = text.find(needle).expect("the needle in the text");
    let offset = text[..byte].encode_utf16().count() as u32;
    index
        .implementations_at(&NoSchema, file, text, offset)
        .expect("one declaration at the place")
}

/// `Container.name class` per item.
fn lines(found: &Implementations) -> Vec<String> {
    found
        .items
        .iter()
        .map(|classified| {
            let class = match classified.class {
                Certainty::Confirmed => "confirmed",
                Certainty::Possible => "possible",
                Certainty::Ambiguous => "ambiguous",
                Certainty::Incomplete => "incomplete",
            };
            format!(
                "{}.{} {class}",
                classified.item.container.as_deref().unwrap_or(""),
                classified.item.name
            )
        })
        .collect()
}

const ANIMALS: [(&str, &str); 3] = [
    (
        "/w/Animal.cls",
        "public abstract class Animal {\n\tpublic abstract String sound();\n\tpublic virtual String describe() { return sound(); }\n}",
    ),
    (
        "/w/Dog.cls",
        "public virtual class Dog extends Animal {\n\tpublic override String sound() { return 'woof'; }\n}",
    ),
    (
        "/w/Puppy.cls",
        "public class Puppy extends Dog {\n\tpublic override String sound() { return 'yip'; }\n\tpublic override String describe() { return 'small'; }\n}",
    ),
];

#[test]
fn an_abstract_method_lists_the_overrides_below_it_not_itself() {
    let found = at(&ANIMALS, "/w/Animal.cls", "sound");
    assert_eq!(
        lines(&found),
        ["Dog.sound confirmed", "Puppy.sound confirmed"]
    );
    assert!(found.complete);
}

#[test]
fn a_method_with_a_body_is_its_own_implementation() {
    assert_eq!(
        lines(&at(&ANIMALS, "/w/Dog.cls", "sound")),
        ["Dog.sound confirmed", "Puppy.sound confirmed"]
    );
    assert_eq!(
        lines(&at(&ANIMALS, "/w/Animal.cls", "describe")),
        ["Animal.describe confirmed", "Puppy.describe confirmed"]
    );
    // From a use too.
    assert_eq!(
        lines(&at(&ANIMALS, "/w/Animal.cls", "sound(); }")),
        ["Dog.sound confirmed", "Puppy.sound confirmed"]
    );
}

#[test]
fn an_interface_method_is_implemented_by_a_method_a_class_inherits() {
    let files = [
        ("/w/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        (
            "/w/Engine.cls",
            "public virtual class Engine {\n\tpublic void run() {}\n}",
        ),
        (
            "/w/Car.cls",
            "public class Car extends Engine implements Runs {}",
        ),
        (
            "/w/Bike.cls",
            "public class Bike implements Runs {\n\tpublic void run() {}\n}",
        ),
        // A sibling of Engine's that nothing below Runs runs.
        (
            "/w/Boat.cls",
            "public class Boat {\n\tpublic void run() {}\n}",
        ),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(
        lines(&found),
        ["Bike.run confirmed", "Engine.run confirmed"]
    );
    assert!(found.complete);
}

#[test]
fn interface_methods_below_without_a_body_are_left_out() {
    let files = [
        (
            "/w/Shape.cls",
            "public interface Shape {\n\tInteger area();\n}",
        ),
        (
            "/w/Solid.cls",
            "public interface Solid extends Shape {\n\tInteger area();\n}",
        ),
        (
            "/w/Cube.cls",
            "public abstract class Cube implements Solid {\n\tpublic abstract Integer area();\n}",
        ),
        (
            "/w/Dice.cls",
            "public class Dice extends Cube {\n\tpublic override Integer area() { return 6; }\n}",
        ),
    ];
    assert_eq!(
        lines(&at(&files, "/w/Shape.cls", "area")),
        ["Dice.area confirmed"]
    );
}

#[test]
fn only_the_overload_of_the_same_parameter_types() {
    let files = [
        (
            "/w/Base.cls",
            "public virtual class Base {\n\tpublic virtual void go(Integer count) {}\n\tpublic virtual void go(String text) {}\n}",
        ),
        (
            "/w/Sub.cls",
            "public class Sub extends Base {\n\tpublic override void go(String text) {}\n}",
        ),
    ];
    assert_eq!(
        lines(&at(&files, "/w/Base.cls", "go(Integer")),
        ["Base.go confirmed"]
    );
    assert_eq!(
        lines(&at(&files, "/w/Base.cls", "go(String")),
        ["Base.go confirmed", "Sub.go confirmed"]
    );
}

#[test]
fn statics_privates_constructors_and_fields_have_none() {
    let files = [(
        "/w/Thing.cls",
        "public virtual class Thing {\n\tpublic static void make() {}\n\tprivate void hidden() {}\n\tvoid byDefault() {}\n\tpublic Thing() {}\n\tpublic Integer size;\n}",
    )];
    for needle in ["make", "hidden", "byDefault", "Thing()", "size"] {
        let found = at(&files, "/w/Thing.cls", needle);
        assert_eq!(lines(&found), Vec::<String>::new(), "{needle}");
        assert!(found.complete, "{needle}");
    }
}

#[test]
fn a_virtual_property_lists_its_overrides() {
    let files = [
        (
            "/w/Base.cls",
            "public virtual class Base {\n\tpublic virtual Integer size { get; set; }\n}",
        ),
        (
            "/w/Sub.cls",
            "public class Sub extends Base {\n\tpublic override Integer size { get; set; }\n}",
        ),
    ];
    assert_eq!(
        lines(&at(&files, "/w/Base.cls", "size")),
        ["Base.size confirmed", "Sub.size confirmed"]
    );
}

#[test]
fn an_unfinished_list_below_is_possible_and_leaves_the_answer_open() {
    let files = [
        (
            "/w/Step.cls",
            "public interface Step {\n\tvoid run(Integer count);\n}",
        ),
        (
            "/w/Partial.cls",
            "public class Partial implements Step {\n\tpublic void run(Integer count,\n}",
        ),
    ];
    let found = at(&files, "/w/Step.cls", "run");
    assert_eq!(lines(&found), ["Partial.run possible"]);
    assert!(!found.complete);

    // Types read so far that do not begin the method's are no evidence; the
    // list may still be anything, so the answer stays open.
    let files = [
        (
            "/w/Step.cls",
            "public interface Step {\n\tvoid run(Integer count);\n}",
        ),
        (
            "/w/Other.cls",
            "public class Other implements Step {\n\tpublic void run(String text,\n}",
        ),
    ];
    let found = at(&files, "/w/Step.cls", "run");
    assert_eq!(lines(&found), Vec::<String>::new());
    assert!(!found.complete);
}

#[test]
fn a_member_of_a_type_with_a_cut_list_is_read_downwards() {
    let files = [
        (
            "/w/Base.cls",
            "public virtual class Base {\n\tpublic virtual void run() {}\n}",
        ),
        (
            "/w/Runner.cls",
            "public interface Runner {\n\tvoid stop();\n}",
        ),
        (
            "/w/Cut.cls",
            "public class Cut extends Base implements Runner, {\n\tpublic override void run() {}\n\tpublic void stop() {}\n}",
        ),
    ];
    let found = at(&files, "/w/Runner.cls", "stop");
    assert_eq!(lines(&found), ["Cut.stop confirmed"]);
    assert!(found.complete);

    // A type that may still be below leaves the answer open.
    let files = [
        (
            "/w/Runner.cls",
            "public interface Runner {\n\tvoid stop();\n}",
        ),
        (
            "/w/Open.cls",
            "public class Open implements {\n\tpublic void stop() {}\n}",
        ),
    ];
    let found = at(&files, "/w/Runner.cls", "stop");
    assert_eq!(lines(&found), Vec::<String>::new());
    assert!(!found.complete);
}

#[test]
fn a_possible_implementation_crosses_as_json() {
    let files = [
        (
            "/w/Step.cls",
            "public interface Step {\n\tvoid run(Integer count);\n}",
        ),
        (
            "/w/Partial.cls",
            "public class Partial implements Step {\n\tpublic void run(Integer count,\n}",
        ),
    ];
    let json = serde_json::to_value(at(&files, "/w/Step.cls", "run")).expect("json");
    assert_eq!(json["items"][0]["class"], "possible");
    assert_eq!(json["complete"], false);
}

#[test]
fn an_unfinished_list_a_class_below_inherits_leaves_the_answer_open() {
    let files = [
        (
            "/w/Runs.cls",
            "public interface Runs {\n\tvoid run(Integer count);\n}",
        ),
        (
            "/w/Engine.cls",
            "public virtual class Engine {\n\tpublic void run(Integer count,\n}",
        ),
        (
            "/w/Car.cls",
            "public class Car extends Engine implements Runs {}",
        ),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(lines(&found), ["Engine.run possible"]);
    assert!(!found.complete);

    // Above the asked member, an unfinished list is overridden by it.
    let files = [
        (
            "/w/Top.cls",
            "public virtual class Top {\n\tpublic virtual void run(Integer count,\n}",
        ),
        (
            "/w/Mid.cls",
            "public virtual class Mid extends Top {\n\tpublic override void run(Integer count) {}\n}",
        ),
        // Low inherits from Top as well as from Mid.
        ("/w/Low.cls", "public class Low extends Mid {}"),
    ];
    let found = at(&files, "/w/Mid.cls", "run");
    assert_eq!(lines(&found), ["Mid.run confirmed"]);
    assert!(found.complete);
}

#[test]
fn a_body_deeper_in_the_superclasses_is_found_behind_an_interface() {
    let files = [
        ("/w/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        (
            "/w/A.cls",
            "public virtual class A {\n\tpublic virtual void run() {}\n}",
        ),
        ("/w/B.cls", "public virtual class B extends A {}"),
        ("/w/C.cls", "public class C extends B implements Runs {}"),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(lines(&found), ["A.run confirmed"]);
    assert!(found.complete);
}

#[test]
fn a_class_below_inheriting_from_outside_leaves_the_answer_open() {
    let files = [
        ("/w/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        (
            "/w/C.cls",
            "public class C extends ns.ManagedBase implements Runs {}",
        ),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(lines(&found), Vec::<String>::new());
    assert!(!found.complete);
    assert_eq!(found.outside, ["ns.ManagedBase"]);

    // An abstract class runs nothing of its own; one that declares the
    // method decides it.
    let files = [
        ("/w/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        (
            "/w/C.cls",
            "public abstract class C extends ns.ManagedBase implements Runs {}",
        ),
        (
            "/w/D.cls",
            "public class D extends ns.ManagedBase implements Runs {\n\tpublic void run() {}\n}",
        ),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(lines(&found), ["D.run confirmed"]);
    assert!(found.complete);
    assert_eq!(found.outside, Vec::<String>::new());
}

#[test]
fn a_class_below_with_an_ambiguous_superclass_leaves_the_answer_open() {
    use crate::semantic_db::{PackageUnit, ProjectSpec};
    let unit = |root: &str, name: &str| PackageUnit {
        root: root.into(),
        package_name: Some(name.into()),
        ..PackageUnit::default()
    };
    let layout = WorkspaceLayout {
        projects: vec![ProjectSpec {
            root: "/w".into(),
            namespace: String::new(),
            units: vec![unit("/w/a", "A"), unit("/w/b", "B"), unit("/w/c", "C")],
        }],
        ..WorkspaceLayout::default()
    };
    let files = [
        (
            "/w/a/Util.cls",
            "public virtual class Util {\n\tpublic void run() {}\n}",
        ),
        (
            "/w/b/Util.cls",
            "public virtual class Util {\n\tpublic void run() {}\n}",
        ),
        ("/w/c/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        (
            "/w/c/C.cls",
            "public class C extends Util implements Runs {}",
        ),
    ];
    let index = WorkspaceIndex::from_files(layout, files.iter().copied());
    let text = files[2].1;
    let offset = text.find("run").expect("run") as u32;
    let found = index
        .implementations_at(&NoSchema, "/w/c/Runs.cls", text, offset)
        .expect("a member");
    assert_eq!(lines(&found), Vec::<String>::new());
    assert!(!found.complete);
    // Util is in the workspace, twice: not outside.
    assert_eq!(found.outside, Vec::<String>::new());
}

#[test]
fn a_private_method_of_a_superclass_is_not_what_a_class_runs() {
    let files = [
        ("/w/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        ("/w/A.cls", "public virtual class A {\n\tvoid run() {}\n}"),
        ("/w/C.cls", "public class C extends A implements Runs {}"),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(lines(&found), Vec::<String>::new());
    assert!(found.complete);
}

#[test]
fn only_an_unresolved_superclass_may_hold_the_missing_body() {
    let files = [
        ("/w/Runs.cls", "public interface Runs {\n\tvoid run();\n}"),
        (
            "/w/Car.cls",
            "public class Car extends ns.ManagedBase implements Runs, Database.Batchable<SObject> {}",
        ),
        // Nothing but interfaces: the workspace decides it holds no body.
        (
            "/w/Bike.cls",
            "public class Bike implements Runs, Schedulable {}",
        ),
    ];
    let found = at(&files, "/w/Runs.cls", "run");
    assert_eq!(found.outside, ["ns.ManagedBase"]);
    assert!(!found.complete);
    let bike = [files[0], files[2]];
    let found = at(&bike, "/w/Runs.cls", "run");
    assert_eq!(found.outside, Vec::<String>::new());
    assert!(found.complete);
}
