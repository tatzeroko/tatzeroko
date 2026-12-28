use super::{Certainty, Item, ItemsAt};
use crate::semantic_db::{
    MemberKind, MemberSymbolKey, NoSchema, SymbolKey, SymbolKind, UpdateKind, WorkspaceIndex,
    WorkspaceLayout, answer,
};

const SHAPES: &str = "/w/classes/Shapes.cls";
const USER: &str = "/w/classes/User.cls";

const SHAPES_TEXT: &str = "/** Shapes. */
@IsTest
public abstract class Shapes {
    public interface Area { Decimal area(); }
    /** Prints. */
    @TestVisible
    public void print(Integer count) {}
    public void print(String label) {}
    public abstract void draw();
    public Integer size = 1, depth;
}
";

const USER_TEXT: &str = "public class User {
    void run(Shapes shapes, Shapes.Area area) {
        shapes.print(null);
        shapes.print(1);
        shapes.draw();
        List<Account> rows = [SELECT Id FROM Shapes];
    }
}
";

fn index() -> WorkspaceIndex {
    WorkspaceIndex::from_files(
        WorkspaceLayout::default(),
        [(SHAPES, SHAPES_TEXT), (USER, USER_TEXT)],
    )
}

/// The UTF-16 offset of the `nth` occurrence of `needle` in `text`, plus
/// `shift` characters.
fn offset(text: &str, needle: &str, nth: usize, shift: usize) -> u32 {
    let (byte, _) = text
        .match_indices(needle)
        .nth(nth)
        .unwrap_or_else(|| panic!("{needle} #{nth} in the text"));
    (text[..byte].encode_utf16().count() + shift) as u32
}

fn items_at(index: &WorkspaceIndex, file: &str, text: &str, at: u32) -> Vec<(String, Certainty)> {
    index
        .items_at(&NoSchema, file, text, at)
        .items
        .into_iter()
        .map(|found| (describe(&found.item), found.class))
        .collect()
}

/// The one item at a place.
fn item_at(index: &WorkspaceIndex, file: &str, text: &str, at: u32) -> Item {
    let mut found = index.items_at(&NoSchema, file, text, at).items;
    assert_eq!(found.len(), 1, "one item at {at}: {found:?}");
    found.remove(0).item
}

/// Kind, name and container of an item.
fn describe(item: &Item) -> String {
    match &item.container {
        Some(container) => format!("{:?} {container}.{}", item.kind, item.name),
        None => format!("{:?} {}", item.kind, item.name),
    }
}

fn slice(text: &str, start: u32, end: u32) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16(&units[start as usize..end as usize]).expect("whole characters")
}

#[test]
fn a_declarations_own_name_stands_for_itself_with_its_range() {
    let index = index();
    let at = offset(SHAPES_TEXT, "Shapes {", 0, 0);
    let found = index.items_at(&NoSchema, SHAPES, SHAPES_TEXT, at).items;
    let [found] = found.as_slice() else {
        panic!("one item: {found:?}");
    };
    assert_eq!(found.class, Certainty::Confirmed);
    let item = &found.item;
    assert_eq!(item.kind, SymbolKind::Class);
    assert_eq!(item.name_offset, at);
    assert_eq!(
        item.key,
        SymbolKey {
            file: SHAPES.into(),
            path: vec!["shapes".into()],
            member: None,
        }
    );
    // From the annotation, the doc comment left out, to the closing brace.
    let declared = slice(SHAPES_TEXT, item.start, item.end);
    assert!(
        declared.starts_with("@IsTest\npublic abstract class"),
        "{declared}"
    );
    assert!(declared.ends_with("depth;\n}"), "{declared}");
    assert_eq!(item.annotations, ["IsTest"]);
    assert_eq!(item.modifiers, ["public", "abstract"]);
    assert!(item.is_abstract);
    assert!(!item.incomplete);
    assert_eq!(item.parameters, None);
}

#[test]
fn members_carry_their_range_parameters_and_annotations() {
    let index = index();
    let item = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "print", 0, 0),
    );
    assert_eq!(item.kind, SymbolKind::Method);
    assert_eq!(item.container.as_deref(), Some("Shapes"));
    assert_eq!(
        slice(SHAPES_TEXT, item.start, item.end),
        "@TestVisible\n    public void print(Integer count) {}"
    );
    assert_eq!(item.parameters, Some(vec!["Integer".to_owned()]));
    assert_eq!(item.annotations, ["TestVisible"]);
    assert!(!item.is_abstract);

    let draw = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "draw", 0, 0),
    );
    assert!(draw.is_abstract);

    // A method of an interface is abstract without saying so.
    let area = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "area()", 0, 0),
    );
    assert_eq!(describe(&area), "Method Shapes.Area.area");
    assert!(area.is_abstract);

    // Field declarators do not overlap.
    let size = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "size", 0, 0),
    );
    let depth = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "depth", 0, 0),
    );
    assert!(size.end <= depth.start, "{size:?} {depth:?}");
}

#[test]
fn a_use_stands_for_what_it_resolves_to() {
    let index = index();
    let type_use = offset(USER_TEXT, "Shapes shapes", 0, 0);
    assert_eq!(
        items_at(&index, USER, USER_TEXT, type_use),
        [("Class Shapes".to_owned(), Certainty::Confirmed)]
    );
    let inner = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "Area {", 0, 0),
    );
    assert_eq!(describe(&inner), "Interface Shapes.Area");
    assert_eq!(inner.key.path, ["shapes", "area"]);

    let static_target = offset(USER_TEXT, "print(1)", 0, 0);
    assert_eq!(
        items_at(&index, USER, USER_TEXT, static_target),
        [("Method Shapes.print".to_owned(), Certainty::Confirmed)]
    );
    // `null` fits both overloads, and the files do not choose.
    let both = offset(USER_TEXT, "print(null)", 0, 0);
    assert_eq!(
        items_at(&index, USER, USER_TEXT, both),
        [
            ("Method Shapes.print".to_owned(), Certainty::Ambiguous),
            ("Method Shapes.print".to_owned(), Certainty::Ambiguous),
        ]
    );
}

#[test]
fn names_that_are_no_declaration_stand_for_none() {
    let index = index();
    for at in [
        // A variable, a keyword, white space, a name in a query, past the end.
        offset(USER_TEXT, "shapes.print(1)", 0, 0),
        offset(USER_TEXT, "void", 0, 0),
        offset(USER_TEXT, "        shapes.draw", 0, 1),
        offset(USER_TEXT, "Shapes]", 0, 0),
        USER_TEXT.encode_utf16().count() as u32 + 10,
    ] {
        assert_eq!(items_at(&index, USER, USER_TEXT, at), [], "at {at}");
    }
}

#[test]
fn a_sole_unfinished_candidate_is_incomplete() {
    let text = "public class Partial {
    public void run(Integer count,
    void call() { run(1); }
}";
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), [("/w/Partial.cls", text)]);
    let at = offset(text, "run(1)", 0, 0);
    let found = index.items_at(&NoSchema, "/w/Partial.cls", text, at).items;
    let [found] = found.as_slice() else {
        panic!("one item: {found:?}");
    };
    assert_eq!(found.class, Certainty::Incomplete);
    assert!(found.item.incomplete);
}

#[test]
fn a_type_with_a_cut_supertype_list_is_incomplete() {
    let text = "public class Cut extends Base implements Runner, {}";
    let index = WorkspaceIndex::from_files(WorkspaceLayout::default(), [("/w/Cut.cls", text)]);
    let item = index
        .item_of(&SymbolKey {
            file: "/w/Cut.cls".into(),
            path: vec!["cut".into()],
            member: None,
        })
        .expect("indexed");
    assert!(item.incomplete);
}

#[test]
fn a_key_finds_its_declaration_where_it_is_now() {
    let mut index = index();
    let found = item_at(
        &index,
        SHAPES,
        SHAPES_TEXT,
        offset(SHAPES_TEXT, "print(String", 0, 0),
    );
    let key = found.key.clone();
    assert_eq!(
        key.member,
        Some(MemberSymbolKey {
            kind: MemberKind::Method,
            name: "print".into(),
            ordinal: 1,
            parameters: Some(vec!["String".into()]),
        })
    );
    assert_eq!(index.item_of(&key), Some(found));

    // An overload inserted before moves the ordinal; the parameter types
    // still find it, at its new place.
    let edited = SHAPES_TEXT.replace(
        "    public void print(Integer",
        "    public void print(Boolean flag) {}\n    public void print(Integer",
    );
    index.update_file(SHAPES, &edited);
    let moved = index.item_of(&key).expect("found by its parameters");
    assert_eq!(moved.name_offset, offset(&edited, "print(String", 0, 0));
    assert_eq!(
        moved.key.member.as_ref().map(|member| member.ordinal),
        Some(2)
    );
    assert_eq!(
        slice(&edited, moved.start, moved.end),
        "public void print(String label) {}"
    );

    index.remove_file(SHAPES);
    assert_eq!(index.item_of(&key), None);
}

#[test]
fn every_item_names_itself_inside_its_range() {
    let index = index();
    let mut items = 0;
    for (file, text) in [(SHAPES, SHAPES_TEXT), (USER, USER_TEXT)] {
        let length = text.encode_utf16().count() as u32;
        for at in 0..=length {
            for found in index.items_at(&NoSchema, file, text, at).items {
                let item = found.item;
                let own = if item.file == SHAPES {
                    SHAPES_TEXT
                } else {
                    USER_TEXT
                };
                assert!(item.start <= item.name_offset, "{item:?}");
                assert!(item.name_offset < item.end, "{item:?}");
                assert_eq!(
                    slice(
                        own,
                        item.name_offset,
                        item.name_offset + item.name.len() as u32
                    ),
                    item.name
                );
                assert_eq!(index.item_of(&item.key), Some(item));
                items += 1;
            }
        }
    }
    assert!(items > 50, "{items}");
}

#[test]
fn a_range_that_moves_is_a_change_of_positions() {
    let mut index = index();
    // A longer body of a member that is not the last one moves its end only.
    let edited = SHAPES_TEXT.replace("print(Integer count) {}", "print(Integer count) { }");
    assert_eq!(
        index.update_file(SHAPES, &edited).kind,
        UpdateKind::PositionsOnly
    );
    assert_eq!(
        index.update_file(SHAPES, &edited).kind,
        UpdateKind::Unchanged
    );
}

#[test]
fn crosses_as_json() {
    let index = index();
    let at = offset(USER_TEXT, "draw", 0, 0);
    let question = format!(r#"{{"kind":"itemsAt","file":"{USER}","offset":{at}}}"#);
    let json = answer(&index, &NoSchema, &question, USER_TEXT.into()).expect("known");
    let draw = index.items_at(&NoSchema, USER, USER_TEXT, at);
    assert_eq!(json, serde_json::to_string(&draw).expect("serializable"));
    assert!(json.contains(r#""class":"confirmed""#), "{json}");
    assert!(json.contains(r#""isAbstract":true"#), "{json}");
    assert!(json.contains(r#""nameOffset":"#), "{json}");
    assert!(!json.contains("incomplete"), "{json}");

    let key = serde_json::to_string(&draw.items[0].item.key).expect("serializable");
    let question = format!(r#"{{"kind":"itemOf","key":{key}}}"#);
    let json = answer(&index, &NoSchema, &question, "".into()).expect("known");
    assert_eq!(
        json,
        serde_json::to_string(&draw.items[0].item).expect("serializable")
    );
    let gone = r#"{"kind":"itemOf","key":{"file":"/w/None.cls","path":["none"]}}"#;
    assert_eq!(
        answer(&index, &NoSchema, gone, "".into()).expect("known"),
        "null"
    );
    assert_eq!(
        serde_json::to_string(&ItemsAt::default()).expect("serializable"),
        r#"{"items":[]}"#
    );
}

#[test]
fn detail_describes_the_selected_signature_or_scoped_variable_only() {
    let index = index();
    let detail = |needle| {
        index
            .items_at(&NoSchema, USER, USER_TEXT, offset(USER_TEXT, needle, 0, 1))
            .detail
    };
    assert_eq!(
        detail("print(1)").as_deref(),
        Some("void print(Integer count)")
    );
    assert_eq!(detail("print(null)"), None);
    assert_eq!(detail("shapes.draw").as_deref(), Some("Shapes shapes"));
    assert_eq!(detail("SELECT"), None);
}
