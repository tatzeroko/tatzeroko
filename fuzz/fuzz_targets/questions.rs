//! Every question about a place in arbitrary text, and its outline, has an
//! answer, never a panic, and an open document answers it as its text does.
//! The text as a workspace symbol query lists symbols that their keys find.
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
    let questions = ["namesAt", "completionAt", "signatureHelpAt"]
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
});
