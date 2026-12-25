use super::{CallerClass, IncomingCalls, Via, Window};
use crate::semantic_db::{NoSchema, Relation, SymbolKey, WorkspaceIndex, WorkspaceLayout, answer};

/// Files of a workspace, `(path, text)`.
type Files<'a> = &'a [(&'a str, &'a str)];

fn index(files: Files) -> WorkspaceIndex {
    WorkspaceIndex::from_files(WorkspaceLayout::default(), files.iter().copied())
}

fn text_of<'a>(files: Files<'a>, file: &str) -> &'a str {
    files
        .iter()
        .find(|(path, _)| *path == file)
        .map(|(_, text)| *text)
        .expect("the file")
}

/// The UTF-16 offset of the `nth` occurrence of `needle` in `text`.
fn offset(text: &str, needle: &str, nth: usize) -> u32 {
    let (byte, _) = text
        .match_indices(needle)
        .nth(nth)
        .unwrap_or_else(|| panic!("{needle} #{nth} in the text"));
    text[..byte].encode_utf16().count() as u32
}

/// The key of the declaration whose name is the `nth` `name` in a file.
fn key_at(index: &WorkspaceIndex, file: &str, text: &str, name: &str, nth: usize) -> SymbolKey {
    let mut found = index
        .items_at(&NoSchema, file, text, offset(text, name, nth))
        .items;
    assert_eq!(found.len(), 1, "one item at {name} #{nth}: {found:?}");
    found.remove(0).item.key
}

/// One line per call: class, reason, `via`, caller and the called word.
fn lines(calls: &IncomingCalls, text: &str) -> Vec<String> {
    calls
        .sites
        .iter()
        .map(|site| {
            let word: String = text
                .encode_utf16()
                .skip(site.offset as usize)
                .map(|unit| char::from_u32(u32::from(unit)).unwrap_or('?'))
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            let via = match &site.via {
                Some(Via::Declared(item)) => format!(
                    " via {}.{}",
                    item.container.clone().unwrap_or_default(),
                    item.name
                ),
                Some(Via::Platform(written)) => format!(" via {written}"),
                None => String::new(),
            };
            let reason = site
                .reason
                .map_or_default(|reason| format!(" ({reason:?})"));
            let caller = match &site.caller.container {
                Some(container) => format!("{container}.{}", site.caller.name),
                None => site.caller.name.clone(),
            };
            format!("{:?}{reason}{via} in {caller} at {word}", site.class)
        })
        .collect()
}

/// The calls in `file` of the declaration named by the `nth` `name` in
/// `callee_file`, with the family `relations` gives for it.
fn incoming(files: Files, callee_file: &str, name: &str, nth: usize, file: &str) -> Vec<String> {
    let (calls, text) = incoming_answer(files, callee_file, name, nth, file);
    lines(&calls, text)
}

/// The whole answer [`incoming`] reads, with the text of `file`.
fn incoming_answer<'a>(
    files: Files<'a>,
    callee_file: &str,
    name: &str,
    nth: usize,
    file: &str,
) -> (IncomingCalls, &'a str) {
    let index = index(files);
    let key = key_at(&index, callee_file, text_of(files, callee_file), name, nth);
    let place = offset(text_of(files, callee_file), name, nth);
    let relations = index.relations([(callee_file, place)]);
    let text = text_of(files, file);
    let calls = index
        .incoming_calls_in(
            &NoSchema,
            file,
            text,
            &key,
            &relations.related,
            &relations.platform_types,
        )
        .expect("the indexed text");
    (calls, text)
}

const GREETER: &str = "public interface Greeter { String greet(); }";
const ENGLISH: &str =
    "public class English implements Greeter { public String greet() { return 'hello'; } }";
const FRENCH: &str =
    "public class French implements Greeter { public String greet() { return 'bonjour'; } }";
const CALLER: &str = "public class Caller {
    public static void run(Greeter greeter, English english, French french) {
        String a = greeter.greet();
        String b = english.greet();
        String c = french.greet();
    }
    Integer size = new Caller().count();
    { new Caller().count(); }
    Integer count() { return 1; }
    class Inner { void go() { new Caller().count(); } }
}";

fn greeting_files() -> Vec<(&'static str, &'static str)> {
    vec![
        ("/w/Greeter.cls", GREETER),
        ("/w/English.cls", ENGLISH),
        ("/w/French.cls", FRENCH),
        ("/w/Caller.cls", CALLER),
    ]
}

#[test]
fn a_call_through_an_interface_is_possible_and_a_call_of_the_class_confirmed() {
    let files = greeting_files();
    assert_eq!(
        incoming(&files, "/w/English.cls", "greet", 0, "/w/Caller.cls"),
        [
            "Possible via Greeter.greet in Caller.run at greet",
            "Confirmed in Caller.run at greet",
        ]
    );
    // French.greet is a sibling: english.greet() never reaches it.
    assert_eq!(
        incoming(&files, "/w/French.cls", "greet", 0, "/w/Caller.cls"),
        [
            "Possible via Greeter.greet in Caller.run at greet",
            "Confirmed in Caller.run at greet",
        ]
    );
    // The interface method: its own call, and none of the implementations'.
    assert_eq!(
        incoming(&files, "/w/Greeter.cls", "greet", 0, "/w/Caller.cls"),
        ["Confirmed in Caller.run at greet"]
    );
}

#[test]
fn callers_are_members_fields_initializer_blocks_and_inner_types() {
    let files = greeting_files();
    assert_eq!(
        incoming(&files, "/w/Caller.cls", "count", 2, "/w/Caller.cls"),
        [
            "Confirmed in Caller.size at count",
            "Confirmed in Caller at count",
            "Confirmed in Caller.Inner.go at count",
        ]
    );
}

const ANIMAL: &str = "public abstract class Animal {
    public abstract String sound();
    public virtual String describe() { return sound(); }
}";
const DOG: &str = "public virtual class Dog extends Animal {
    public override String sound() { return 'woof'; }
}";
const CAT: &str = "public class Cat extends Animal {
    public override String sound() { return 'meow'; }
}";
const PUPPY: &str = "public class Puppy extends Dog {
    public override String sound() { return 'yip'; }
    public override String describe() { return super.describe() + super.sound(); }
}";
const KENNEL: &str = "public class Kennel {
    public static String hear(Animal animal, Dog dog, Cat cat, Puppy puppy) {
        return animal.sound() + dog.sound() + cat.sound() + puppy.sound();
    }
}";

fn chain_files() -> Vec<(&'static str, &'static str)> {
    vec![
        ("/w/Animal.cls", ANIMAL),
        ("/w/Dog.cls", DOG),
        ("/w/Cat.cls", CAT),
        ("/w/Puppy.cls", PUPPY),
        ("/w/Kennel.cls", KENNEL),
    ]
}

#[test]
fn a_call_on_a_sibling_type_never_reaches_the_callee() {
    let files = chain_files();
    assert_eq!(
        incoming(&files, "/w/Dog.cls", "sound", 0, "/w/Kennel.cls"),
        [
            "Possible via Animal.sound in Kennel.hear at sound",
            "Confirmed in Kennel.hear at sound",
        ]
    );
    // Puppy.sound overrides Dog.sound: calling it is not calling Dog.sound.
    assert_eq!(
        incoming(&files, "/w/Puppy.cls", "sound", 0, "/w/Kennel.cls"),
        [
            "Possible via Animal.sound in Kennel.hear at sound",
            "Possible via Dog.sound in Kennel.hear at sound",
            "Confirmed in Kennel.hear at sound",
        ]
    );
    // A bare call in Animal may dispatch to every override.
    assert_eq!(
        incoming(&files, "/w/Dog.cls", "sound", 0, "/w/Animal.cls"),
        ["Possible via Animal.sound in Animal.describe at sound"]
    );
}

#[test]
fn a_call_on_a_sibling_that_inherits_the_base_method_never_reaches_the_callee() {
    let animal = "public abstract class Animal { public virtual String sound() { return ''; } }";
    let dog =
        "public class Dog extends Animal { public override String sound() { return 'woof'; } }";
    let cat = "public class Cat extends Animal {}";
    let kennel = "public class Kennel { String hear(Cat cat, Animal a) { return cat.sound() + a.sound(); } }";
    let files = [
        ("/w/Animal.cls", animal),
        ("/w/Dog.cls", dog),
        ("/w/Cat.cls", cat),
        ("/w/Kennel.cls", kennel),
    ];
    // cat.sound() resolves to Animal.sound, but a Cat is never a Dog.
    assert_eq!(
        incoming(&files, "/w/Dog.cls", "sound", 0, "/w/Kennel.cls"),
        ["Possible via Animal.sound in Kennel.hear at sound"]
    );
}

#[test]
fn a_call_through_an_interface_reaches_a_method_a_class_below_inherits_for_it() {
    let runnable = "public interface Runnable { void run(); }";
    let base = "public virtual class Base { public virtual void run() {} }";
    let derived = "public class Derived extends Base implements Runnable {}";
    let user = "public class User {\n    void go(Runnable r, Base b) { r.run(); b.run(); }\n}";
    let files = [
        ("/w/Runnable.cls", runnable),
        ("/w/Base.cls", base),
        ("/w/Derived.cls", derived),
        ("/w/User.cls", user),
    ];
    let index = index(&files);
    let relations = index.relations([("/w/Base.cls", offset(base, "run", 0))]);
    assert_eq!(
        relations
            .related
            .iter()
            .map(|related| (related.file.as_str(), related.relation))
            .collect::<Vec<_>>(),
        [("/w/Runnable.cls", Relation::MayDispatch)]
    );
    let relations = index.relations([("/w/Runnable.cls", offset(runnable, "run", 0))]);
    assert_eq!(
        relations
            .related
            .iter()
            .map(|related| (related.file.as_str(), related.relation))
            .collect::<Vec<_>>(),
        [("/w/Base.cls", Relation::Override)]
    );
    assert_eq!(
        incoming(&files, "/w/Base.cls", "run", 0, "/w/User.cls"),
        [
            "Possible via Runnable.run in User.go at run",
            "Confirmed in User.go at run",
        ]
    );
    // Without the class below, a Runnable never runs Base.run.
    let alone = [
        ("/w/Runnable.cls", runnable),
        ("/w/Base.cls", base),
        ("/w/User.cls", user),
    ];
    assert_eq!(
        incoming(&alone, "/w/Base.cls", "run", 0, "/w/User.cls"),
        ["Confirmed in User.go at run"]
    );
}

#[test]
fn a_static_call_does_not_dispatch() {
    let base = "public virtual class Base { public virtual void run() {} public void go() { this.run(); Base.run(); } }";
    let derived = "public class Derived extends Base { public override void run() {} }";
    let files = [("/w/Base.cls", base), ("/w/Derived.cls", derived)];
    assert_eq!(
        incoming(&files, "/w/Derived.cls", "run", 0, "/w/Base.cls"),
        ["Possible via Base.run in Base.go at run"]
    );
}

#[test]
fn a_super_call_is_bound_statically() {
    let files = chain_files();
    assert_eq!(
        incoming(&files, "/w/Animal.cls", "describe", 0, "/w/Puppy.cls"),
        ["Confirmed in Puppy.describe at describe"]
    );
    // super.sound() calls Dog.sound, never Animal's or Puppy's.
    assert_eq!(
        incoming(&files, "/w/Dog.cls", "sound", 0, "/w/Puppy.cls"),
        ["Confirmed in Puppy.describe at sound"]
    );
    assert_eq!(
        incoming(&files, "/w/Puppy.cls", "sound", 0, "/w/Puppy.cls"),
        Vec::<String>::new()
    );
}

#[test]
fn overloads_the_arguments_do_not_decide_are_ambiguous_and_unfinished_ones_incomplete() {
    let printer = "public class Printer {
    public static void print(String text) {}
    public static void print(Integer value) {}
    public static void draft(Integer count,
}";
    let job = "public class Job {
    public static void run() {
        Printer.print('x');
        Printer.print(5);
        Printer.print(null);
        Printer.draft(1);
    }
}";
    let files = [("/w/Printer.cls", printer), ("/w/Job.cls", job)];
    assert_eq!(
        incoming(&files, "/w/Printer.cls", "print", 0, "/w/Job.cls"),
        [
            "Confirmed in Job.run at print",
            "Ambiguous in Job.run at print"
        ]
    );
    assert_eq!(
        incoming(&files, "/w/Printer.cls", "draft", 0, "/w/Job.cls"),
        ["Incomplete (Unfinished) in Job.run at draft"]
    );
}

#[test]
fn overloads_that_may_dispatch_to_the_callee_are_ambiguous() {
    let base = "public virtual class Base {\n    public virtual void run(String s) {}\n    public virtual void run(Integer i) {}\n}";
    let derived =
        "public class Derived extends Base {\n    public override void run(String s) {}\n}";
    let user = "public class User {\n    void go(Base b) { b.run(null); b.run('x'); }\n}";
    let files = [
        ("/w/Base.cls", base),
        ("/w/Derived.cls", derived),
        ("/w/User.cls", user),
    ];
    assert_eq!(
        incoming(&files, "/w/Derived.cls", "run", 0, "/w/User.cls"),
        [
            "Ambiguous in User.go at run",
            "Possible via Base.run in User.go at run",
        ]
    );
}

#[test]
fn constructors_are_called_through_new() {
    let point = "public class Point {
    public Point(Integer x) {}
    public Point(String label) {}
    public static Point origin() { return new Point(0); }
}";
    let user = "public class User {
    Point a = new Point('a');
    void run() { Point.origin(); Point b = new Point(null); }
}";
    let files = [("/w/Point.cls", point), ("/w/User.cls", user)];
    assert_eq!(
        incoming(&files, "/w/Point.cls", "Point", 1, "/w/User.cls"),
        ["Ambiguous in User.run at Point"]
    );
    assert_eq!(
        incoming(&files, "/w/Point.cls", "Point", 2, "/w/User.cls"),
        [
            "Confirmed in User.a at Point",
            "Ambiguous in User.run at Point"
        ]
    );
    assert_eq!(
        incoming(&files, "/w/Point.cls", "Point", 1, "/w/Point.cls"),
        ["Confirmed in Point.origin at Point"]
    );
}

#[test]
fn a_call_through_a_platform_interface_is_possible_via_its_member() {
    let job = "public class Job implements Database.Batchable<SObject> {
    public void execute(Database.BatchableContext context, List<SObject> scope) {}
}";
    let runner = "public class Runner {
    void run(Database.Batchable<SObject> batch) { batch.execute(null, null); }
}";
    let files = [("/w/Job.cls", job), ("/w/Runner.cls", runner)];
    assert_eq!(
        incoming(&files, "/w/Job.cls", "execute", 0, "/w/Runner.cls"),
        ["Possible via Database.Batchable<SObject>.execute in Runner.run at execute"]
    );
}

#[test]
fn a_call_in_a_type_with_a_syntax_error_is_incomplete() {
    let util = "public class Util { public static void log() {} }";
    let broken = "public class Broken {
    void first() { Util.log(); }
    void second() { if (x { }
}";
    let fine = "public class Fine { void run() { Util.log(); } }";
    let outer = "public class Outer {
    void broken() { if (x { }
    class Inner { void run() { Util.log(); } }
}";
    let files = [
        ("/w/Util.cls", util),
        ("/w/Broken.cls", broken),
        ("/w/Fine.cls", fine),
        ("/w/Outer.cls", outer),
    ];
    // Recovery in the outer type may have misplaced the inner one.
    // A call that may dispatch is incomplete there too, through nothing.
    let chain = chain_files();
    let broken_kennel = "public class Kennel {\n    String hear(Animal animal) { return animal.sound(); }\n    void broken() { if (x { }\n}";
    let mut with_broken = chain.clone();
    with_broken.retain(|(path, _)| *path != "/w/Kennel.cls");
    with_broken.push(("/w/Kennel.cls", broken_kennel));
    assert_eq!(
        incoming(&with_broken, "/w/Dog.cls", "sound", 0, "/w/Kennel.cls"),
        ["Incomplete (Unreadable) in Kennel.hear at sound"]
    );
    let inner = incoming(&files, "/w/Util.cls", "log", 0, "/w/Outer.cls");
    assert!(
        !inner.is_empty()
            && inner
                .iter()
                .all(|line| line.starts_with("Incomplete (Unreadable)")),
        "{inner:?}"
    );
    assert_eq!(
        incoming(&files, "/w/Util.cls", "log", 0, "/w/Broken.cls"),
        ["Incomplete (Unreadable) in Broken.first at log"]
    );
    assert_eq!(
        incoming(&files, "/w/Util.cls", "log", 0, "/w/Fine.cls"),
        ["Confirmed in Fine.run at log"]
    );
}

#[test]
fn an_error_in_an_outer_type_makes_calls_in_a_readable_inner_type_incomplete() {
    let util = "public class Util { public static void log() {} }";
    let outer = "public class Outer {
    class Inner { void run() { Util.log(); } }
    void broken() { if (x { } }
}";
    let flags: Vec<_> = crate::facts::extract(outer)
        .types
        .iter()
        .map(|found| (found.name.clone(), found.has_syntax_errors))
        .collect();
    // Recovery kept the inner type, and it holds no error of its own.
    assert_eq!(
        flags,
        [("Outer".to_owned(), true), ("Inner".to_owned(), false)]
    );
    let files = [("/w/Util.cls", util), ("/w/Outer.cls", outer)];
    assert_eq!(
        incoming(&files, "/w/Util.cls", "log", 0, "/w/Outer.cls"),
        ["Incomplete (Unreadable) in Outer.Inner.run at log"]
    );
}

#[test]
fn in_an_unreadable_type_a_call_of_the_name_is_incomplete_whatever_it_resolves_to() {
    let util = "public class Util { public void log() {} }";
    for user in [
        "public class User {\n    void go() { Util u = new Util(; u.log(); }\n}",
        "public class User {\n    void go(Util u { u.log(); }\n}",
        "public class User {\n    void go() { for (Util u : ) { u.log(); } }\n}",
    ] {
        let files = [("/w/Util.cls", util), ("/w/User.cls", user)];
        let found = incoming(&files, "/w/Util.cls", "log", 0, "/w/User.cls");
        assert!(
            found.len() == 1 && found[0].starts_with("Incomplete (Unreadable) in User"),
            "{user}: {found:?}"
        );
    }
}

#[test]
fn code_outside_every_type_makes_the_file_incomplete() {
    let util = "public class Util { public static void log() {} }";
    let stray =
        "public class Stray {\n    void a() { if (x) { } } }\n    void b() { Util.log(); }\n}";
    let facts = crate::facts::extract(stray);
    assert!(facts.has_syntax_errors_outside_types);
    assert!(facts.types.iter().all(|found| !found.has_syntax_errors));
    let fine = "public class Fine { void run() { Util.log(); } }";
    let files = [
        ("/w/Util.cls", util),
        ("/w/Stray.cls", stray),
        ("/w/Fine.cls", fine),
    ];
    let (calls, _) = incoming_answer(&files, "/w/Util.cls", "log", 0, "/w/Stray.cls");
    assert!(calls.sites.is_empty() && calls.incomplete, "{calls:?}");
    let (calls, _) = incoming_answer(&files, "/w/Util.cls", "log", 0, "/w/Fine.cls");
    assert!(!calls.incomplete, "{calls:?}");
    // Errors outside types mark a file even where no call of the name is.
    let garbage = "public class Quiet { void run() { Util.log(); } }\n)";
    let files = [("/w/Util.cls", util), ("/w/Quiet.cls", garbage)];
    let (calls, text) = incoming_answer(&files, "/w/Util.cls", "log", 0, "/w/Quiet.cls");
    assert_eq!(lines(&calls, text), ["Confirmed in Quiet.run at log"]);
    assert!(calls.incomplete);
}

#[test]
fn a_trigger_body_is_its_caller() {
    let handler = "public class Handler { public static void handle() {} }";
    let trigger = "trigger Before on Account (before insert) {\n    Handler.handle();\n}";
    let files = [("/w/Handler.cls", handler), ("/w/Before.trigger", trigger)];
    assert_eq!(
        incoming(&files, "/w/Handler.cls", "handle", 0, "/w/Before.trigger"),
        ["Confirmed in Before at handle"]
    );
}

#[test]
fn a_stale_text_or_an_unknown_key_has_no_answer_and_a_field_no_calls() {
    let files = greeting_files();
    let index = index(&files);
    let key = key_at(&index, "/w/English.cls", ENGLISH, "greet", 0);
    let stale = index.incoming_calls_in(
        &NoSchema,
        "/w/Caller.cls",
        "class Caller {}",
        &key,
        &[],
        &[],
    );
    assert!(stale.is_none());
    let unknown = SymbolKey {
        file: "/w/None.cls".into(),
        path: vec!["none".into()],
        member: None,
    };
    assert!(
        index
            .incoming_calls_in(&NoSchema, "/w/Caller.cls", CALLER, &unknown, &[], &[])
            .is_none()
    );
    let field = key_at(&index, "/w/Caller.cls", CALLER, "size", 0);
    let calls = index
        .incoming_calls_in(&NoSchema, "/w/Caller.cls", CALLER, &field, &[], &[])
        .expect("the indexed text");
    assert_eq!(calls.sites, []);
}

/// Every window size from 1 to past the occurrences: the windows' sites,
/// read from each one's `next`, are the one-shot sites, and the file is
/// incomplete exactly when one window says so.
fn assert_windows_concatenate(files: Files, callee_file: &str, name: &str, file: &str) {
    let index = index(files);
    let key = key_at(&index, callee_file, text_of(files, callee_file), name, 0);
    let relations = index.relations([(callee_file, offset(text_of(files, callee_file), name, 0))]);
    let text = text_of(files, file);
    let ask = |window| {
        index
            .incoming_calls_in_window(
                &NoSchema,
                file,
                text,
                &key,
                &relations.related,
                &relations.platform_types,
                window,
            )
            .expect("the indexed text")
    };
    let whole = ask(None);
    assert_eq!(whole.next, None);
    let occurrences = text.matches(name).count() as u32;
    for limit in 1..=occurrences + 1 {
        let mut sites = Vec::new();
        let mut incomplete = false;
        let mut from = 0;
        let mut asked = 0;
        loop {
            let part = ask(Some(Window { from, limit }));
            assert!(part.sites.len() <= limit as usize);
            sites.extend(part.sites);
            incomplete |= part.incomplete;
            asked += 1;
            match part.next {
                Some(next) => {
                    assert_eq!(next, from + limit);
                    from = next;
                }
                None => break,
            }
        }
        assert_eq!(sites, whole.sites, "windows of {limit}");
        assert_eq!(incomplete, whole.incomplete, "windows of {limit}");
        assert!(
            asked <= occurrences.div_ceil(limit).max(1),
            "windows of {limit}"
        );
    }
}

#[test]
fn windows_of_occurrences_list_together_what_one_question_lists() {
    let files = greeting_files();
    assert_windows_concatenate(&files, "/w/English.cls", "greet", "/w/Caller.cls");
    assert_windows_concatenate(&files, "/w/Caller.cls", "count", "/w/Caller.cls");
    let util = "public class Util { public static void log() {} }";
    let stray =
        "Util.log();\npublic class Stray { void b() { Util.log(); if (x { } Util.log(); } }";
    let files = [("/w/Util.cls", util), ("/w/Stray.cls", stray)];
    assert_windows_concatenate(&files, "/w/Util.cls", "log", "/w/Stray.cls");
}

#[test]
fn a_window_of_no_occurrences_reads_one_so_that_windows_advance() {
    let files = greeting_files();
    let index = index(&files);
    let key = key_at(&index, "/w/Caller.cls", CALLER, "count", 0);
    let ask = |from| {
        index
            .incoming_calls_in_window(
                &NoSchema,
                "/w/Caller.cls",
                CALLER,
                &key,
                &[],
                &[],
                Some(Window { from, limit: 0 }),
            )
            .expect("the indexed text")
    };
    let first = ask(0);
    assert_eq!(first.next, Some(1));
    assert!(first.sites.len() <= 1);
}

#[test]
fn a_window_past_the_occurrences_lists_nothing() {
    let files = greeting_files();
    let index = index(&files);
    let key = key_at(&index, "/w/English.cls", ENGLISH, "greet", 0);
    let calls = index
        .incoming_calls_in_window(
            &NoSchema,
            "/w/Caller.cls",
            CALLER,
            &key,
            &[],
            &[],
            Some(Window { from: 99, limit: 4 }),
        )
        .expect("the indexed text");
    assert_eq!(calls, IncomingCalls::default());
}

#[test]
fn the_wire_answers_as_the_method_does() {
    let files = greeting_files();
    let index = index(&files);
    let key = key_at(&index, "/w/English.cls", ENGLISH, "greet", 0);
    let relations = index.relations([("/w/English.cls", offset(ENGLISH, "greet", 0))]);
    let question = format!(
        r#"{{"kind":"incomingCallsIn","file":"/w/Caller.cls","callee":{},"family":{},"platformTypes":[]}}"#,
        serde_json::to_string(&key).expect("a key"),
        serde_json::to_string(&relations.related).expect("related"),
    );
    let wired = answer(&index, &NoSchema, &question, CALLER.into()).expect("an answer");
    let direct = index
        .incoming_calls_in(
            &NoSchema,
            "/w/Caller.cls",
            CALLER,
            &key,
            &relations.related,
            &[],
        )
        .expect("calls");
    assert_eq!(wired, serde_json::to_string(&direct).expect("json"));
    assert!(wired.contains(r#""class":"possible","via":{"#), "{wired}");
    let windowed = question.replace(
        r#""platformTypes":[]"#,
        r#""platformTypes":[],"from":1,"limit":1"#,
    );
    let wired = answer(&index, &NoSchema, &windowed, CALLER.into()).expect("an answer");
    let direct = index
        .incoming_calls_in_window(
            &NoSchema,
            "/w/Caller.cls",
            CALLER,
            &key,
            &relations.related,
            &[],
            Some(Window { from: 1, limit: 1 }),
        )
        .expect("calls");
    assert_eq!(wired, serde_json::to_string(&direct).expect("json"));
    assert!(wired.ends_with(r#""next":2}"#), "{wired}");
}

#[test]
fn confirmed_incoming_and_outgoing_calls_agree() {
    let files = chain_files();
    let index = index(&files);
    let declared: Vec<_> = files
        .iter()
        .flat_map(|(file, text)| {
            let index = &index;
            (0..text.encode_utf16().count() as u32).flat_map(move |at| {
                index
                    .items_at(&NoSchema, file, *text, at)
                    .items
                    .into_iter()
                    .map(|found| found.item)
                    .filter(move |item| item.file == *file && item.name_offset == at)
            })
        })
        .collect();
    let confirmed_in = |callee: &crate::semantic_db::Item, file: &str, text: &str| {
        let relations = index.relations([(callee.file.as_str(), callee.name_offset)]);
        index
            .incoming_calls_in(
                &NoSchema,
                file,
                text,
                &callee.key,
                &relations.related,
                &relations.platform_types,
            )
            .expect("the indexed text")
            .sites
            .into_iter()
            .filter(|site| site.class == CallerClass::Confirmed)
            .map(|site| (site.caller.key, site.offset))
            .collect::<Vec<_>>()
    };
    let mut checked = (0, 0);
    // Each confirmed incoming call is a confirmed outgoing call of its caller.
    for callee in &declared {
        for (file, text) in &files {
            for (caller, offset) in confirmed_in(callee, file, text) {
                let outgoing = index
                    .calls_from(&NoSchema, &caller, *text)
                    .expect("the indexed text");
                assert!(
                    outgoing.items.iter().any(|item| item.item.key == callee.key
                        && item.class == crate::semantic_db::CallClass::Confirmed
                        && item.sites.contains(&offset)),
                    "{} at {offset} in {file}",
                    callee.name
                );
                checked.0 += 1;
            }
        }
    }
    // And each confirmed outgoing call a confirmed incoming call of its callee.
    for caller in &declared {
        let text = text_of(&files, &caller.file);
        let Some(outgoing) = index.calls_from(&NoSchema, &caller.key, text) else {
            continue;
        };
        for item in outgoing
            .items
            .iter()
            .filter(|item| item.class == crate::semantic_db::CallClass::Confirmed)
        {
            let incoming = confirmed_in(&item.item, &caller.file, text);
            for offset in &item.sites {
                assert!(
                    incoming.contains(&(caller.key.clone(), *offset)),
                    "{} calls {} at {offset}",
                    caller.name,
                    item.item.name
                );
                checked.1 += 1;
            }
        }
    }
    assert!(checked.0 > 0 && checked.1 > 0, "{checked:?}");
}

#[test]
fn asking_leaves_memory_unchanged() {
    let files = chain_files();
    let index = index(&files);
    let before = index.memory();
    let key = key_at(&index, "/w/Dog.cls", DOG, "sound", 0);
    let relations = index.relations([("/w/Dog.cls", offset(DOG, "sound", 0))]);
    for _ in 0..50 {
        assert!(
            index
                .incoming_calls_in(
                    &NoSchema,
                    "/w/Kennel.cls",
                    KENNEL,
                    &key,
                    &relations.related,
                    &[]
                )
                .is_some()
        );
    }
    assert_eq!(index.memory(), before);
}
