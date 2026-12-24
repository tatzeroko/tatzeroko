//! Every question, asked at every offset of generated and broken Apex, has an
//! answer and does not panic: a panic would fail the editor's request, and
//! in a host that cannot contain it, the engine. A question about an open
//! document answers as the same question with the document's text does, an
//! item names its declaration inside the declaration's range, the calls a
//! declaration makes lie inside it, and a type's subtypes have it among
//! their supertypes.

use proptest::prelude::*;
use tatzeroko_core::documents::Documents;
use tatzeroko_core::semantic_db::{NoSchema, WorkspaceIndex, answer};

const FILE: &str = "/w/classes/C.cls";
const GATE: &str = "/w/classes/Gate.cls";
const GATE_TEXT: &str =
    "public class Gate { public Id id; public void open(Integer a) {} public class Inner {} }";

/// Pieces of Apex, SOQL and labels, and the characters that break them:
/// quotes and comments left open, astral characters, a byte order mark.
const PIECES: &[&str] = &[
    "class C { ",
    "}",
    "void m(",
    ")",
    "{",
    ";",
    "'",
    "\\",
    "é",
    "😀",
    "\u{FEFF}",
    "[",
    "]",
    "SELECT Id, (SELECT Id FROM Contacts) FROM Account WHERE Id = :",
    "Label.get('",
    "System.Label.",
    "$Label.",
    "Label.",
    "a.b(",
    "new List<",
    ">",
    "<",
    "Map<String,",
    "Integer x = ",
    "/*",
    "*/",
    "//",
    "\n",
    "\r\n",
    " ",
    "@AuraEnabled(",
    "x",
    ".",
    ",",
    ":",
    "?.",
    "'''",
    "trigger T on Account (",
    "switch on x { when ",
    "return ",
    "this.",
    "super.",
    "for (",
    "String s = '",
    "TYPEOF What WHEN ",
    "Database.query('",
    "Gate",
    "Gate.Inner",
    ".open(",
    "extends Gate ",
    "implements ",
];

/// Names the name-based questions are asked about.
const NAMES: &[&str] = &[
    "x",
    "m",
    "Gate",
    "gate.inner",
    "open",
    "C",
    "",
    "😀",
    "Account",
];

/// JSON for a string, quotes included.
fn quoted(value: &str) -> String {
    serde_json::to_string(value).expect("a string serializes")
}

/// The questions about a place in `FILE`.
fn place_questions(offset: usize) -> [String; 5] {
    [
        "namesAt",
        "completionAt",
        "signatureHelpAt",
        "itemsAt",
        "implementationsAt",
    ]
    .map(|kind| {
        format!(
            r#"{{"kind":"{kind}","file":{},"offset":{offset}}}"#,
            quoted(FILE)
        )
    })
}

/// The questions about names and the workspace as a whole.
fn other_questions(length: usize) -> Vec<String> {
    let file = quoted(FILE);
    let mut questions = vec![
        format!(r#"{{"kind":"labelUses","file":{file}}}"#),
        format!(
            r#"{{"kind":"importableMethods","projectRoot":{}}}"#,
            quoted("/w")
        ),
        r#"{"kind":"memory"}"#.to_owned(),
        format!(r#"{{"kind":"holdsText","file":{file}}}"#),
        format!(r#"{{"kind":"workspaceSymbol","key":{{"file":{file},"path":["c"]}}}}"#),
        format!(
            r#"{{"kind":"workspaceSymbol","key":{{"file":{file},"path":["c"],"member":{{"kind":"method","name":"m","ordinal":0,"parameters":[]}}}}}}"#
        ),
        format!(r#"{{"kind":"itemOf","key":{{"file":{file},"path":["c"]}}}}"#),
        format!(r#"{{"kind":"supertypes","key":{{"file":{file},"path":["c"]}}}}"#),
        format!(r#"{{"kind":"subtypes","key":{{"file":{file},"path":["c"]}}}}"#),
        format!(
            r#"{{"kind":"subtypes","key":{{"file":{},"path":["gate"]}}}}"#,
            quoted(GATE)
        ),
        format!(
            r#"{{"kind":"itemOf","key":{{"file":{},"path":["gate"],"member":{{"kind":"method","name":"open","ordinal":0,"parameters":["integer"]}}}}}}"#,
            quoted(GATE)
        ),
        format!(
            r#"{{"kind":"relations","members":[{{"file":{file},"offset":0}},{{"file":{file},"offset":{length}}},{{"file":{},"offset":20}}]}}"#,
            quoted(GATE)
        ),
    ];
    for name in NAMES.iter().map(|name| quoted(name)) {
        questions.extend([
            format!(r#"{{"kind":"occurrences","file":{file},"name":{name},"isType":false}}"#),
            format!(r#"{{"kind":"occurrences","file":{file},"name":{name},"isType":true}}"#),
            format!(r#"{{"kind":"filesMentioning","name":{name}}}"#),
            format!(r#"{{"kind":"workspaceSymbols","query":{name},"limit":256}}"#),
            format!(r#"{{"kind":"workspaceSymbols","query":{name},"limit":1}}"#),
            format!(r#"{{"kind":"typesNamed","reference":{name},"fromFile":{file}}}"#),
            format!(r#"{{"kind":"methodsNamed","owner":{name},"name":"open","fromFile":{file}}}"#),
            format!(r#"{{"kind":"resolveDeclarationTypes","reference":{name},"fromFile":{file}}}"#),
        ]);
    }
    questions
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 600, ..ProptestConfig::default() })]

    #[test]
    fn every_question_has_an_answer_at_every_offset(
        parts in prop::collection::vec(prop::sample::select(PIECES), 1..30)
    ) {
        let text = parts.concat();
        let length = text.encode_utf16().count();
        let mut documents = Documents::new(false);
        documents.open(FILE, 1, text.clone());
        let mut index = WorkspaceIndex::default();
        index.update_file(GATE, GATE_TEXT);
        index.update_file_from_document(FILE, &documents).expect("open");
        let generation = documents.generation(FILE).expect("open");
        let length_u32 = u32::try_from(length).expect("short");

        for question in other_questions(length) {
            prop_assert!(answer(&index, &NoSchema, &question, text.as_str().into()).is_ok());
        }
        // A question about the whole file, from its text and from the store.
        let outline = format!(r#"{{"kind":"documentSymbols","file":{}}}"#, quoted(FILE));
        let kept = documents
            .question_text(FILE, generation, length_u32)
            .expect("the document is at this generation");
        let from_text = answer(&index, &NoSchema, &outline, text.as_str().into());
        prop_assert!(from_text.is_ok());
        prop_assert_eq!(from_text.ok(), answer(&index, &NoSchema, &outline, kept).ok());
        // Each declaration's outgoing calls, from its text and from the
        // store, each call inside the declaration.
        for symbol in index.workspace_symbols("", 1024).items {
            let Some(declared) = index.item_of(&symbol.key) else {
                continue;
            };
            let question = format!(
                r#"{{"kind":"callsFrom","key":{}}}"#,
                serde_json::to_string(&symbol.key).expect("a key")
            );
            let kept = documents
                .question_text(FILE, generation, length_u32)
                .expect("the document is at this generation");
            let text_for = if symbol.file == FILE { text.as_str() } else { GATE_TEXT };
            let from_text = answer(&index, &NoSchema, &question, text_for.into());
            prop_assert!(from_text.is_ok(), "{question}");
            if symbol.file == FILE {
                let from_document = answer(&index, &NoSchema, &question, kept);
                prop_assert_eq!(from_text.ok(), from_document.ok(), "{}", question);
            }
            let calls = index
                .calls_from(&NoSchema, &symbol.key, text_for)
                .expect("the indexed text");
            let sites = calls
                .items
                .iter()
                .flat_map(|callee| callee.sites.iter().copied())
                .chain(calls.ambiguous.iter().map(|call| call.site))
                .chain(calls.unresolved.iter().map(|call| call.site));
            for site in sites {
                prop_assert!(declared.start <= site && site < declared.end, "{site} in {declared:?}");
            }
            // Its incoming calls in the file, from its text and from the
            // store, each inside its caller.
            let relations = index.relations([(declared.file.as_str(), declared.name_offset)]);
            let kept = documents
                .question_text(FILE, generation, length_u32)
                .expect("the document is at this generation");
            let incoming = |text| {
                index.incoming_calls_in(
                    &NoSchema,
                    FILE,
                    text,
                    &symbol.key,
                    &relations.related,
                    &relations.platform_types,
                )
            };
            let from_text = incoming(text.as_str().into());
            prop_assert_eq!(&from_text, &incoming(kept));
            for site in from_text.expect("the indexed text").sites {
                let caller = &site.caller;
                prop_assert!(caller.start <= site.offset && site.offset < caller.end, "{site:?}");
            }
        }
        // One past the end too: a host may ask where the text no longer reaches.
        for offset in 0..=length + 1 {
            for question in place_questions(offset) {
                let from_text = answer(&index, &NoSchema, &question, text.as_str().into());
                let kept = documents
                    .question_text(FILE, generation, length_u32)
                    .expect("the document is at this generation");
                let from_document = answer(&index, &NoSchema, &question, kept);
                prop_assert!(from_text.is_ok(), "{question}");
                prop_assert_eq!(from_text.ok(), from_document.ok(), "{}", question);
            }
            let offset_u32 = u32::try_from(offset).expect("short");
            // Every item names itself inside its range, and its key finds it.
            for found in index.items_at(&NoSchema, FILE, text.as_str(), offset_u32).items {
                prop_assert!(found.item.start <= found.item.name_offset, "{:?}", found.item);
                prop_assert!(found.item.name_offset < found.item.end, "{:?}", found.item);
                // Each subtype has the type among its supertypes.
                for child in index.subtypes(&found.item.key).map_or_default(|below| below.items) {
                    let above = index.supertypes(&child.item.key);
                    prop_assert!(
                        above.is_some_and(|above| above.items.iter().any(|parent| parent.item.key == found.item.key)),
                        "{:?} below {:?}", child.item.key, found.item.key
                    );
                }
                prop_assert_eq!(index.item_of(&found.item.key), Some(found.item));
            }
            let _ = documents.enclosing(FILE, offset_u32);
        }
    }
}
