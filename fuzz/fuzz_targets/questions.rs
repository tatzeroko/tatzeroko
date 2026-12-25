//! Every question about a place in arbitrary text, and its outline, has an
//! answer, never a panic, and an open document answers it as its text does.
//! The text as a workspace symbol query lists symbols that their keys find,
//! and every item at the place is found again by its key, its outgoing calls
//! read alike from the text and the store, each of its subtypes with it
//! among their supertypes.
#![no_main]

use libfuzzer_sys::fuzz_target;
use tatzeroko_core::documents::Documents;
use tatzeroko_core::semantic_db::{NoSchema, WorkspaceIndex, answer};

const FILE: &str = "/w/classes/C.cls";

fuzz_target!(|input: (&str, u16)| {
    let (text, at) = input;
    let length = text.encode_utf16().count();
    let Ok(length_u32) = u32::try_from(length) else {
        return;
    };
    let mut documents = Documents::new(false);
    documents.open(FILE, 1, text.to_string());
    let mut index = WorkspaceIndex::default();
    index.update_file("/w/classes/Gate.cls", "public class Gate { public void open() {} }");
    index.update_file_from_document(FILE, &documents).expect("open");
    let generation = documents.generation(FILE).expect("open");

    let offset = usize::from(at) % (length + 2);
    let questions = [
        "namesAt",
        "completionAt",
        "signatureHelpAt",
        "itemsAt",
        "implementationsAt",
    ]
        .map(|kind| format!(r#"{{"kind":"{kind}","file":"{FILE}","offset":{offset}}}"#));
    let outline = format!(r#"{{"kind":"documentSymbols","file":"{FILE}"}}"#);
    for question in questions.iter().chain([&outline]) {
        let from_text = answer(&index, &NoSchema, question, text.into()).expect("known");
        let kept = documents
            .question_text(FILE, generation, length_u32)
            .expect("the document is at this generation");
        let from_document = answer(&index, &NoSchema, question, kept).expect("known");
        assert_eq!(from_text, from_document, "{question}");
    }
    let question = format!(r#"{{"kind":"labelUses","file":"{FILE}"}}"#);
    answer(&index, &NoSchema, &question, text.into()).expect("known");
    // The text as a query: every symbol it lists is found again by its key.
    for symbol in index.workspace_symbols(text, 64).items {
        assert_eq!(index.workspace_symbol(&symbol.key).as_ref(), Some(&symbol));
    }
    let offset_u32 = u32::try_from(offset).expect("at most the length plus one");
    for found in index.items_at(&NoSchema, FILE, text, offset_u32).items {
        assert!(found.item.start <= found.item.name_offset);
        assert!(found.item.name_offset < found.item.end);
        assert_eq!(index.item_of(&found.item.key).as_ref(), Some(&found.item));
        // Its outgoing calls, read from the text and from the store alike.
        if found.item.file == FILE {
            let kept = documents
                .question_text(FILE, generation, length_u32)
                .expect("the document is at this generation");
            let from_text = index.calls_from(&NoSchema, &found.item.key, text);
            assert!(from_text.is_some());
            assert_eq!(from_text, index.calls_from(&NoSchema, &found.item.key, kept));
            // Its incoming calls in the file, alike.
            let relations = index.relations([(FILE, found.item.name_offset)]);
            let incoming = |text| {
                index.incoming_calls_in(
                    &NoSchema,
                    FILE,
                    text,
                    &found.item.key,
                    &relations.related,
                    &relations.platform_types,
                )
            };
            let kept = documents
                .question_text(FILE, generation, length_u32)
                .expect("the document is at this generation");
            let from_text = incoming(text.into());
            assert!(from_text.is_some());
            assert_eq!(from_text, incoming(kept));
        }
        // Each subtype has the type among its supertypes.
        for child in index.subtypes(&found.item.key).map_or_default(|below| below.items) {
            let above = index.supertypes(&child.item.key).expect("a listed type");
            assert!(above.items.iter().any(|parent| parent.item.key == found.item.key));
        }
    }
});
