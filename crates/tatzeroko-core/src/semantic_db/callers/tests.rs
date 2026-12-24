use super::{CallerClass, IncomingCalls, Via};
use crate::semantic_db::{NoSchema, SymbolKey, WorkspaceIndex, WorkspaceLayout, answer};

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
    lines(&calls, text)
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
}

#[test]
fn confirmed_incoming_and_outgoing_calls_agree() {
    let files = chain_files();
    let index = index(&files);
    for (callee_file, callee_text) in &files {
        for at in 0..callee_text.encode_utf16().count() as u32 {
            for found in index
                .items_at(&NoSchema, callee_file, *callee_text, at)
                .items
            {
                if found.item.file != *callee_file || found.item.name_offset != at {
                    continue;
                }
                let callee = found.item;
                let relations = index.relations([(callee.file.as_str(), callee.name_offset)]);
                for (file, text) in &files {
                    let calls = index
                        .incoming_calls_in(
                            &NoSchema,
                            file,
                            *text,
                            &callee.key,
                            &relations.related,
                            &relations.platform_types,
                        )
                        .expect("the indexed text");
                    for site in calls
                        .sites
                        .iter()
                        .filter(|site| site.class == CallerClass::Confirmed)
                    {
                        let outgoing = index
                            .calls_from(&NoSchema, &site.caller.key, *text)
                            .expect("the indexed text");
                        assert!(
                            outgoing.items.iter().any(|item| item.item.key == callee.key
                                && item.class == crate::semantic_db::CallClass::Confirmed
                                && item.sites.contains(&site.offset)),
                            "{} at {} in {file}",
                            callee.name,
                            site.offset
                        );
                    }
                }
            }
        }
    }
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
