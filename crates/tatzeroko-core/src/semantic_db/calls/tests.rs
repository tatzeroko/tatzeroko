use super::{CallClass, CallsFrom};
use crate::semantic_db::{
    DependencySpec, Item, NoSchema, PackageUnit, ProjectSpec, SymbolKey, WorkspaceIndex,
    WorkspaceLayout, answer,
};

/// Files of a workspace, `(path, text)`.
type Files<'a> = &'a [(&'a str, &'a str)];

fn index(files: Files) -> WorkspaceIndex {
    WorkspaceIndex::from_files(WorkspaceLayout::default(), files.iter().copied())
}

/// The UTF-16 offset of the `nth` occurrence of `needle` in `text`.
fn offset(text: &str, needle: &str, nth: usize) -> u32 {
    let (byte, _) = text
        .match_indices(needle)
        .nth(nth)
        .unwrap_or_else(|| panic!("{needle} #{nth} in the text"));
    text[..byte].encode_utf16().count() as u32
}

/// The key of the one declaration whose name is the `nth` `name` in a file.
fn key_at(index: &WorkspaceIndex, file: &str, text: &str, name: &str, nth: usize) -> SymbolKey {
    let at = offset(text, name, nth);
    let mut found = index.items_at(&NoSchema, file, text, at).items;
    assert_eq!(found.len(), 1, "one item at {name} #{nth}: {found:?}");
    found.remove(0).item.key
}

/// `Owner.name` of an item.
fn named(item: &Item) -> String {
    let owner = item.key.path.last().cloned().unwrap_or_default();
    format!("{owner}.{}", item.name)
}

/// One line per callee and site, and per ambiguous candidate, unresolved
/// call and outside name, so a test reads the whole answer.
fn lines(answer: &CallsFrom, text: &str) -> Vec<String> {
    let word = |site: u32| {
        let rest: String = text
            .encode_utf16()
            .skip(site as usize)
            .map(|unit| char::from_u32(u32::from(unit)).unwrap_or('?'))
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        format!("{rest}@{site}")
    };
    let mut lines = Vec::new();
    for callee in &answer.items {
        for &site in &callee.sites {
            let via = callee
                .via
                .as_ref()
                .map_or_default(|via| format!(" via {}", named(via)));
            lines.push(format!(
                "{:?} {}{via} from {}",
                callee.class,
                named(&callee.item),
                word(site)
            ));
        }
    }
    for call in &answer.ambiguous {
        let candidates: Vec<String> = call.candidates.iter().map(named).collect();
        lines.push(format!(
            "Ambiguous {} from {}",
            candidates.join(" | "),
            word(call.site)
        ));
    }
    for call in &answer.unresolved {
        lines.push(format!(
            "Unresolved {} at {}",
            call.written,
            word(call.site)
        ));
    }
    for name in &answer.outside {
        lines.push(format!("Outside {name}"));
    }
    lines
}

/// The calls of the declaration named by the `nth` `name` in a file, as
/// lines, and the answer's `complete`.
fn calls(files: Files, file: &str, name: &str, nth: usize) -> (Vec<String>, bool) {
    let index = index(files);
    let text = files
        .iter()
        .find(|(path, _)| *path == file)
        .map(|(_, text)| *text)
        .expect("the file");
    let key = key_at(&index, file, text, name, nth);
    let answer = index
        .calls_from(&NoSchema, &key, text)
        .expect("an answer for the indexed text");
    (lines(&answer, text), answer.complete)
}

const GREETER: &str = "public interface Greeter { String greet(); }";
const ENGLISH: &str =
    "public class English implements Greeter { public String greet() { return 'hello'; } }";
const FRENCH: &str =
    "public class French implements Greeter { public String greet() { return 'bonjour'; } }";
const SHOUT: &str =
    "public class Shout { public static String loud(String text) { return text; } }";
const CALLER: &str = "public class Caller {
    public static void run(Greeter greeter, English english) {
        String a = greeter.greet();
        String b = Shout.loud(a);
        String c = english.greet();
        Missing missing;
        missing.go();
        System.debug(a.trim());
    }
}";

fn certainty_files() -> Vec<(&'static str, &'static str)> {
    vec![
        ("/w/Greeter.cls", GREETER),
        ("/w/English.cls", ENGLISH),
        ("/w/French.cls", FRENCH),
        ("/w/Shout.cls", SHOUT),
        ("/w/Caller.cls", CALLER),
    ]
}

#[test]
fn a_call_through_an_interface_confirms_its_target_and_lists_implementations_as_possible() {
    let (lines, complete) = calls(&certainty_files(), "/w/Caller.cls", "run", 0);
    assert_eq!(
        lines,
        [
            "Confirmed greeter.greet from greet@112",
            "Possible english.greet via greeter.greet from greet@112",
            "Possible french.greet via greeter.greet from greet@112",
            "Confirmed shout.loud from loud@146",
            "Confirmed english.greet from greet@182",
            "Unresolved go at go@232",
            "Unresolved debug at debug@253",
            "Unresolved trim at trim@261",
            "Outside String",
            "Outside System",
        ]
    );
    // Unresolved calls are listed, so the call sites are complete.
    assert!(complete);
}

const ANIMAL: &str = "public abstract class Animal {
    public abstract String sound();
    public virtual String describe() { return sound() + this.sound(); }
}";
const DOG: &str = "public virtual class Dog extends Animal {
    public override String sound() { return 'woof'; }
}";
const PUPPY: &str = "public class Puppy extends Dog {
    public override String sound() { return 'yip'; }
    public override String describe() { return 'small ' + super.describe() + super.sound(); }
}";
const KENNEL: &str = "public class Kennel {
    public static String hear(Animal animal, Dog dog, Puppy puppy) {
        return animal.sound() + dog.sound() + puppy.sound();
    }
}";

fn chain_files() -> Vec<(&'static str, &'static str)> {
    vec![
        ("/w/Animal.cls", ANIMAL),
        ("/w/Dog.cls", DOG),
        ("/w/Puppy.cls", PUPPY),
        ("/w/Kennel.cls", KENNEL),
    ]
}

#[test]
fn dispatch_reaches_what_runs_below_the_receivers_static_type() {
    let (lines, complete) = calls(&chain_files(), "/w/Kennel.cls", "hear", 0);
    assert_eq!(
        lines,
        [
            "Confirmed animal.sound from sound@113",
            "Possible dog.sound via animal.sound from sound@113",
            "Possible puppy.sound via animal.sound from sound@113",
            // The nearest declaration for a Dog is Dog.sound itself.
            "Confirmed dog.sound from sound@127",
            "Possible puppy.sound via dog.sound from sound@127",
            // Puppy is not virtual: nothing is below it.
            "Confirmed puppy.sound from sound@143",
        ]
    );
    assert!(complete);
}

#[test]
fn a_bare_or_this_call_dispatches_on_the_enclosing_type() {
    let (lines, _) = calls(&chain_files(), "/w/Animal.cls", "describe", 0);
    assert_eq!(
        lines,
        [
            "Confirmed animal.sound from sound@113",
            "Confirmed animal.sound from sound@128",
            "Possible dog.sound via animal.sound from sound@113",
            "Possible dog.sound via animal.sound from sound@128",
            "Possible puppy.sound via animal.sound from sound@113",
            "Possible puppy.sound via animal.sound from sound@128",
        ]
    );
}

#[test]
fn a_super_call_is_bound_statically() {
    let (lines, _) = calls(&chain_files(), "/w/Puppy.cls", "describe", 0);
    assert_eq!(
        lines,
        [
            "Confirmed animal.describe from describe@150",
            "Confirmed dog.sound from sound@169",
        ]
    );
}

#[test]
fn overloads_the_arguments_do_not_decide_are_ambiguous() {
    let printer = "public class Printer {
    public static void print(String text) {}
    public static void print(Integer value) {}
}";
    let job = "public class Job {
    public static void run() {
        Printer.print('x');
        Printer.print(5);
        Printer.print(null);
    }
}";
    let (lines, complete) = calls(
        &[("/w/Printer.cls", printer), ("/w/Job.cls", job)],
        "/w/Job.cls",
        "run",
        0,
    );
    assert_eq!(
        lines,
        [
            "Confirmed printer.print from print@66",
            "Confirmed printer.print from print@94",
            "Ambiguous printer.print | printer.print from print@120",
        ]
    );
    assert!(complete);
}

#[test]
fn unfinished_parameter_lists_are_incomplete_alone_and_possible_as_implementations() {
    let only = "public class Only {\n    public static void solo(Integer count,\n}";
    let pair = "public class Pair {
    public static void two(String text) {
    }
    public static void two(Integer count,
}";
    let partial = "public class Partial implements Step {\n    public void run(Integer count,\n}";
    let other = "public class Other implements Step {\n    public void run(String text,\n}";
    let step = "public interface Step { void run(Integer count); }";
    let caller = "public class Caller {
    public static void go(Step step) {
        Only.solo(1);
        Pair.two('x');
        step.run(1);
    }
}";
    let files = [
        ("/w/Only.cls", only),
        ("/w/Pair.cls", pair),
        ("/w/Partial.cls", partial),
        ("/w/Other.cls", other),
        ("/w/Step.cls", step),
        ("/w/Caller.cls", caller),
    ];
    let (lines, complete) = calls(&files, "/w/Caller.cls", "go", 0);
    assert_eq!(
        lines,
        [
            "Incomplete only.solo from solo@74",
            "Confirmed step.run from run@119",
            // Other.run's first parameter is not Step.run's: it is not
            // listed, but it may still become an override.
            "Possible partial.run via step.run from run@119",
            "Ambiguous pair.two | pair.two from two@96",
        ]
    );
    assert!(!complete);
}

#[test]
fn constructors_are_called_through_new_and_an_implicit_one_is_never_listed() {
    let point = "public class Point {
    public Point(Integer x) {}
    public Point(String label) {}
}";
    let plain = "public class Plain {}";
    let maker = "public class Maker {
    public void make() {
        Point a = new Point(1);
        Point b = new Point(null);
        Point c = new Point(1, 2);
        Plain d = new Plain();
        Account e = new Account(Name = 'x');
        Object f = new Nowhere.Thing();
    }
}";
    let (lines, complete) = calls(
        &[
            ("/w/Point.cls", point),
            ("/w/Plain.cls", plain),
            ("/w/Maker.cls", maker),
        ],
        "/w/Maker.cls",
        "make",
        0,
    );
    assert_eq!(
        lines,
        [
            "Confirmed point.Point from Point@68",
            "Ambiguous point.Point | point.Point from Point@100",
            // Point declares constructors, and none takes two arguments.
            "Unresolved Point at Point@135",
            "Unresolved Account at Account@203",
            "Unresolved Nowhere.Thing at Thing@255",
        ]
    );
    assert!(complete);
}

#[test]
fn chained_calls_and_calls_in_binds_are_read_but_not_query_words() {
    let repository = "public class Repository {
    public static Repository instance() { return null; }
    public String name() { return ''; }
    public String id() { return ''; }
}";
    let reader = "public class Reader {
    public void read() {
        String n = Repository.instance().name();
        Integer c = [SELECT COUNT() FROM Account WHERE Name = :Repository.instance().id()];
    }
}";
    let (lines, complete) = calls(
        &[("/w/Repository.cls", repository), ("/w/Reader.cls", reader)],
        "/w/Reader.cls",
        "read",
        0,
    );
    assert_eq!(
        lines,
        [
            "Confirmed repository.instance from instance@77",
            "Confirmed repository.instance from instance@170",
            "Confirmed repository.name from name@88",
            "Confirmed repository.id from id@181",
        ]
    );
    assert!(complete);
}

#[test]
fn a_types_own_calls_are_those_outside_its_members_and_inner_types() {
    let setup = "public class Setup {
    public static Integer start() { return 1; }
    public static Integer stop() { return 2; }
}";
    let holder = "public class Holder {
    Integer size = Setup.start();
    { Setup.stop(); }
    static { Setup.start(); }
    public void run() { Setup.stop(); }
    class Inner { Integer inner = Setup.stop(); }
}";
    let files = [("/w/Setup.cls", setup), ("/w/Holder.cls", holder)];
    let (type_lines, _) = calls(&files, "/w/Holder.cls", "Holder", 0);
    assert_eq!(
        type_lines,
        [
            "Confirmed setup.stop from stop@68",
            "Confirmed setup.start from start@97",
        ]
    );
    let (field_lines, _) = calls(&files, "/w/Holder.cls", "size", 0);
    assert_eq!(field_lines, ["Confirmed setup.start from start@47"]);
    let (inner_lines, _) = calls(&files, "/w/Holder.cls", "inner", 0);
    assert_eq!(inner_lines, ["Confirmed setup.stop from stop@188"]);
}

#[test]
fn a_triggers_body_is_its_code() {
    let handler = "public class Handler { public static void handle() {} }";
    let trigger = "trigger Before on Account (before insert) {\n    Handler.handle();\n}";
    let (lines, complete) = calls(
        &[("/w/Handler.cls", handler), ("/w/Before.trigger", trigger)],
        "/w/Before.trigger",
        "Before",
        0,
    );
    assert_eq!(lines, ["Confirmed handler.handle from handle@56"]);
    assert!(complete);
}

#[test]
fn a_syntax_error_in_the_body_leaves_the_calls_incomplete() {
    let draft = "public class Draft {
    public static Integer count() { return 1; }
    public void edit() {
        Integer n = count();
        String label = 'unfinished";
    let files = [("/w/Draft.cls", draft)];
    let (lines, complete) = calls(&files, "/w/Draft.cls", "edit", 0);
    assert_eq!(lines, ["Confirmed draft.count from count@114"]);
    assert!(!complete);
    // count's own body is whole.
    let (_, complete) = calls(&files, "/w/Draft.cls", "count", 0);
    assert!(complete);

    let missing_brace = "public class Open {\n    public void run() {\n        run();\n";
    let (_, complete) = calls(&[("/w/Open.cls", missing_brace)], "/w/Open.cls", "run", 0);
    assert!(!complete);
}

#[test]
fn a_subtype_the_files_may_not_list_yet_leaves_dispatch_incomplete() {
    let shape = "public interface Shape { Decimal area(); }";
    let circle = "public class Circle implements Shape { public Decimal area() { return 3; } }";
    let user = "public class User { Decimal run(Shape shape) { return shape.area(); } }";
    let cut = "public class Cut implements Other, {\n    public Decimal area() { return 1; }\n}";
    let (lines, complete) = calls(
        &[
            ("/w/Shape.cls", shape),
            ("/w/Circle.cls", circle),
            ("/w/User.cls", user),
            ("/w/Cut.cls", cut),
        ],
        "/w/User.cls",
        "run",
        0,
    );
    assert_eq!(
        lines,
        [
            "Confirmed shape.area from area@60",
            "Possible circle.area via shape.area from area@60",
        ]
    );
    assert!(!complete);

    // Without the cut list, the same call is complete.
    let (_, complete) = calls(
        &[
            ("/w/Shape.cls", shape),
            ("/w/Circle.cls", circle),
            ("/w/User.cls", user),
        ],
        "/w/User.cls",
        "run",
        0,
    );
    assert!(complete);
}

#[test]
fn a_class_may_run_an_inherited_method_for_an_interface() {
    let runner = "public interface Runner { void go(); }";
    let base = "public virtual class Base { public void go() {} }";
    let job = "public class Job extends Base implements Runner {}";
    let user = "public class User { void run(Runner runner) { runner.go(); } }";
    let (lines, complete) = calls(
        &[
            ("/w/Runner.cls", runner),
            ("/w/Base.cls", base),
            ("/w/Job.cls", job),
            ("/w/User.cls", user),
        ],
        "/w/User.cls",
        "run",
        0,
    );
    assert_eq!(
        lines,
        [
            "Confirmed runner.go from go@53",
            "Possible base.go via runner.go from go@53",
        ]
    );
    assert!(complete);
}

#[test]
fn a_stale_text_or_an_unknown_key_has_no_answer() {
    let files = certainty_files();
    let index = index(&files);
    let key = key_at(&index, "/w/Caller.cls", CALLER, "run", 0);
    assert!(
        index
            .calls_from(&NoSchema, &key, "public class Caller {}")
            .is_none()
    );
    let unknown = SymbolKey {
        file: "/w/None.cls".into(),
        path: vec!["none".into()],
        member: None,
    };
    assert!(index.calls_from(&NoSchema, &unknown, CALLER).is_none());
}

#[test]
fn the_wire_answers_as_the_method_does_and_null_for_a_stale_text() {
    let files = certainty_files();
    let index = index(&files);
    let key = key_at(&index, "/w/Caller.cls", CALLER, "run", 0);
    let question = format!(
        r#"{{"kind":"callsFrom","key":{}}}"#,
        serde_json::to_string(&key).expect("a key")
    );
    let wired = answer(&index, &NoSchema, &question, CALLER.into()).expect("an answer");
    let direct = index.calls_from(&NoSchema, &key, CALLER).expect("calls");
    assert_eq!(wired, serde_json::to_string(&direct).expect("json"));
    assert!(wired.contains(r#""class":"possible""#), "{wired}");
    assert!(wired.contains(r#""via":{"#), "{wired}");
    let stale = answer(&index, &NoSchema, &question, "class Caller {}".into()).expect("an answer");
    assert_eq!(stale, "null");
}

#[test]
fn asking_leaves_memory_unchanged() {
    let files = chain_files();
    let index = index(&files);
    let before = index.memory();
    let key = key_at(&index, "/w/Kennel.cls", KENNEL, "hear", 0);
    for _ in 0..50 {
        assert!(index.calls_from(&NoSchema, &key, KENNEL).is_some());
    }
    assert_eq!(index.memory(), before);
}

#[test]
fn every_site_lies_in_the_declarations_range() {
    let files = chain_files();
    let index = index(&files);
    for (file, text) in &files {
        for at in 0..text.encode_utf16().count() as u32 {
            for found in index.items_at(&NoSchema, file, *text, at).items {
                let declared = found.item;
                let Some(answer) = index.calls_from(&NoSchema, &declared.key, *text) else {
                    continue;
                };
                for callee in &answer.items {
                    for &site in &callee.sites {
                        assert!(declared.start <= site && site < declared.end, "{site}");
                    }
                    assert_eq!(callee.via.is_some(), callee.class == CallClass::Possible);
                }
            }
        }
    }
}

/// The calls of a declaration of an index built with a layout.
fn calls_in(index: &WorkspaceIndex, file: &str, text: &str, name: &str) -> (Vec<String>, bool) {
    let key = key_at(index, file, text, name, 0);
    let answer = index
        .calls_from(&NoSchema, &key, text)
        .expect("an answer for the indexed text");
    (lines(&answer, text), answer.complete)
}

fn unit(root: &str, package: &str, dependencies: &[&str]) -> PackageUnit {
    PackageUnit {
        root: root.into(),
        package_name: Some(package.into()),
        dependencies: dependencies
            .iter()
            .map(|&name| DependencySpec::name(name))
            .collect(),
        ..PackageUnit::default()
    }
}

fn project(root: &str, units: Vec<PackageUnit>) -> ProjectSpec {
    ProjectSpec {
        root: root.into(),
        namespace: String::new(),
        units,
    }
}

#[test]
fn an_expression_after_switch_on_is_a_call_but_a_triggers_object_is_not() {
    let switcher = "public class Switcher {
    Integer compute() { return 1; }
    void run() {
        switch on compute() {
            when 1 { }
            when else { }
        }
    }
}";
    let (lines, complete) = calls(
        &[("/w/Switcher.cls", switcher)],
        "/w/Switcher.cls",
        "run",
        0,
    );
    assert_eq!(lines, ["Confirmed switcher.compute from compute@95"]);
    assert!(complete);

    // `on Account (` is the trigger's header, outside its body anyway; the
    // trigger's code still lists its calls.
    let handler = "public class Handler { public static void handle() {} }";
    let trigger = "trigger Before on Account (before insert) {\n    Handler.handle();\n}";
    let (lines, _) = calls(
        &[("/w/Handler.cls", handler), ("/w/Before.trigger", trigger)],
        "/w/Before.trigger",
        "Before",
        0,
    );
    assert_eq!(lines, ["Confirmed handler.handle from handle@56"]);
}

#[test]
fn annotations_statement_keywords_and_constructor_chaining_are_not_calls() {
    let shapes = "public virtual class Shapes {
    public Shapes() { this(1); }
    public Shapes(Integer n) {}
    public Integer marker(Integer n) { return n; }
    public Boolean ready() { return true; }
    public void run() {
        if (ready()) { }
        for (Integer i = 0; i < 1; i++) { }
        while (ready()) { }
        try { } catch (Exception e) { }
    }
}";
    let sub = "public class Sub extends Shapes { public Sub() { super(2); } }";
    let files = [("/w/Shapes.cls", shapes), ("/w/Sub.cls", sub)];
    let (lines, complete) = calls(&files, "/w/Shapes.cls", "run", 0);
    assert_eq!(
        lines,
        [
            "Confirmed shapes.ready from ready@226",
            "Confirmed shapes.ready from ready@298",
        ]
    );
    assert!(complete);
    // An annotation between members is read among the type's own tokens.
    let marked = "public class Marked {
    public Integer marker(Integer n) { return n; }
    @marker(1)
    public Integer field;
    @marker(2)
    public class Inner {}
    @marker(3)
    public void tagged() {}
}";
    let (lines, complete) = calls(&[("/w/Marked.cls", marked)], "/w/Marked.cls", "Marked", 0);
    assert_eq!(lines, Vec::<String>::new());
    assert!(complete);
    // Nor is one with arguments on a member a call that member makes.
    let (lines, _) = calls(&[("/w/Marked.cls", marked)], "/w/Marked.cls", "tagged", 0);
    assert_eq!(lines, Vec::<String>::new());
    let (lines, _) = calls(&files, "/w/Shapes.cls", "Shapes", 1);
    assert_eq!(lines, Vec::<String>::new());
    let (lines, _) = calls(&files, "/w/Sub.cls", "Sub", 1);
    assert_eq!(lines, Vec::<String>::new());
}

#[test]
fn an_abstract_method_in_the_middle_of_the_hierarchy_is_not_run() {
    let runner = "public interface Runner { void go(); }";
    let mid = "public abstract class Mid implements Runner { public abstract void go(); }";
    let leaf = "public class Leaf extends Mid { public override void go() {} }";
    let user = "public class User { void run(Runner runner) { runner.go(); } }";
    let (lines, complete) = calls(
        &[
            ("/w/Runner.cls", runner),
            ("/w/Mid.cls", mid),
            ("/w/Leaf.cls", leaf),
            ("/w/User.cls", user),
        ],
        "/w/User.cls",
        "run",
        0,
    );
    assert_eq!(
        lines,
        [
            "Confirmed runner.go from go@53",
            "Possible leaf.go via runner.go from go@53",
        ]
    );
    assert!(complete);
}

#[test]
fn a_subclass_that_inherits_the_target_is_not_listed_as_running_it_instead() {
    let base = "public virtual class Base { public virtual void go() {} }";
    let sub = "public class Sub extends Base {}";
    let user = "public class User { void run(Base base) { base.go(); } }";
    let (lines, complete) = calls(
        &[
            ("/w/Base.cls", base),
            ("/w/Sub.cls", sub),
            ("/w/User.cls", user),
        ],
        "/w/User.cls",
        "run",
        0,
    );
    assert_eq!(lines, ["Confirmed base.go from go@47"]);
    assert!(complete);
}

#[test]
fn a_supertype_that_may_mean_the_target_leaves_dispatch_incomplete() {
    // Sibling package directories of one project see each other undeclared:
    // two Shapes make `implements Shape` in a third ambiguous, and the type
    // may be one that implements the first Shape.
    let layout = WorkspaceLayout {
        projects: vec![project(
            "/w",
            vec![
                unit("/w/a", "A", &[]),
                unit("/w/b", "B", &[]),
                unit("/w/c", "C", &[]),
            ],
        )],
        ..WorkspaceLayout::default()
    };
    let shape = "public interface Shape { Decimal area(); }";
    let user = "public class User { Decimal run(Shape shape) { return shape.area(); } }";
    let files = [
        ("/w/a/Shape.cls", shape),
        ("/w/a/User.cls", user),
        ("/w/b/Shape.cls", shape),
        (
            "/w/c/Child.cls",
            "public class Child implements Shape { public Decimal area() { return 1; } }",
        ),
    ];
    let index = WorkspaceIndex::from_files(layout.clone(), files);
    let (lines, complete) = calls_in(&index, "/w/a/User.cls", user, "run");
    assert_eq!(lines, ["Confirmed shape.area from area@60"]);
    assert!(!complete);

    // Without the third directory's type, nothing may be below Shape.
    let index = WorkspaceIndex::from_files(layout, [files[0], files[1], files[2]]);
    assert!(calls_in(&index, "/w/a/User.cls", user, "run").1);
}

#[test]
fn a_cut_list_beyond_the_project_boundary_does_not_leave_dispatch_incomplete() {
    // B does not depend on A, so its cut `implements` list cannot name A's
    // Shape; the same list in A may.
    let layout = WorkspaceLayout {
        projects: vec![
            project("/a", vec![unit("/a/src", "A", &[])]),
            project("/b", vec![unit("/b/src", "B", &[])]),
        ],
        ..WorkspaceLayout::default()
    };
    let shape = "public interface Shape { Decimal area(); }";
    let user = "public class User { Decimal run(Shape shape) { return shape.area(); } }";
    let cut = "public class Cut implements Other, {\n    public Decimal area() { return 1; }\n}";
    let build = |cut_file: &'static str| {
        WorkspaceIndex::from_files(
            layout.clone(),
            [
                ("/a/src/Shape.cls", shape),
                ("/a/src/User.cls", user),
                (cut_file, cut),
            ],
        )
    };
    assert!(calls_in(&build("/b/src/Cut.cls"), "/a/src/User.cls", user, "run").1);
    assert!(!calls_in(&build("/a/src/Cut.cls"), "/a/src/User.cls", user, "run").1);
}

#[test]
fn sosl_words_are_no_calls_while_calls_in_its_binds_are() {
    let finder = "public class Finder {
    public static String term() { return 'x'; }
    public void run() {
        List<List<SObject>> found = [FIND :term() IN ALL FIELDS RETURNING Account(Id WHERE Name = :term()), Contact(Name)];
        term();
    }
}";
    let (lines, complete) = calls(&[("/w/Finder.cls", finder)], "/w/Finder.cls", "run", 0);
    assert_eq!(
        lines,
        [
            "Confirmed finder.term from term@137",
            "Confirmed finder.term from term@193",
            "Confirmed finder.term from term@226",
        ]
    );
    assert!(complete);
}

#[test]
fn a_constructed_generic_type_is_listed_like_any_platform_type() {
    let maker = "public class Maker {
    public void run(List<Account> accounts) {
        Object byId = new Map<Id, Account>(accounts);
        Object nested = new System.Set<List<Id>>();
        Object literal = new List<String>{ 'a' };
    }
}";
    let (lines, _) = calls(&[("/w/Maker.cls", maker)], "/w/Maker.cls", "run", 0);
    assert_eq!(
        lines,
        [
            "Unresolved Map<Id,Account> at Map@93",
            "Unresolved System.Set<List<Id>> at Set@156",
            "Outside Map<Id,Account>",
            "Outside System.Set<List<Id>>",
        ]
    );
}

#[test]
fn a_bare_call_from_an_inner_class_reaches_only_statics_of_its_outer_class() {
    let outer = "public virtual class Outer {
    public virtual void instanceWork() {}
    public static void staticWork() {}
    public class Inner {
        void run() { instanceWork(); staticWork(); }
    }
    public class Child extends Outer {
        void run() { instanceWork(); }
    }
    void own() { instanceWork(); }
}";
    let files = [("/w/Outer.cls", outer)];
    let (lines, _) = calls(&files, "/w/Outer.cls", "run", 0);
    assert_eq!(
        lines,
        [
            "Confirmed outer.staticWork from staticWork@172",
            "Unresolved instanceWork at instanceWork@156",
        ]
    );
    // Inherited, or called in the class itself, it is a member.
    for (name, nth) in [("run", 1), ("own", 0)] {
        let (lines, _) = calls(&files, "/w/Outer.cls", name, nth);
        assert!(
            lines[0].starts_with("Confirmed outer.instanceWork"),
            "{name}: {lines:?}"
        );
    }
}

#[test]
fn a_cut_implements_list_leaves_dispatch_on_a_class_complete() {
    let base = "public virtual class Base { public virtual void go() {} }";
    let user = "public class User { void run(Base base) { base.go(); } }";
    let cut = |clause: &str| format!("public class Cut {clause} {{}}");
    for (clause, is_complete) in [("implements Other,", true), ("extends", false)] {
        let cut = cut(clause);
        let files = [
            ("/w/Base.cls", base),
            ("/w/User.cls", user),
            ("/w/Cut.cls", cut.as_str()),
        ];
        let (_, complete) = calls(&files, "/w/User.cls", "run", 0);
        assert_eq!(complete, is_complete, "{clause}");
    }
}
