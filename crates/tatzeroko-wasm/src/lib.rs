//! WebAssembly binding of `tatzeroko-core`, built with wasm-bindgen: a thin
//! layer that converts values and nothing else.
//!
//! On `wasm32-unknown-unknown` a panic aborts, which traps: the call throws a
//! `WebAssembly.RuntimeError` and what it was changing may be half-changed,
//! so the host discards the whole instance and starts another
//! (`packages/native/src/wasm.ts`). The panic hook below writes the panic's
//! message to the console first, as the trap carries none. wasm-bindgen
//! refuses a call that would change an object another call is reading, such
//! as one made from a question's schema callback.
// wasm-bindgen generates the unsafe glue between JavaScript and these functions.
#![allow(unsafe_code)]

use std::cell::RefCell;

use js_sys::Function;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tatzeroko_core::semantic_db::{QuestionText, Schema, SchemaObject, WorkspaceIndex, answer};
use tatzeroko_core::{documents, facts, lexer};
use wasm_bindgen::prelude::{JsError, JsValue, wasm_bindgen};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn console_error(message: &str);
}

/// Runs when the module is instantiated: sends panic messages to the console.
#[wasm_bindgen(start)]
pub fn start() {
    std::panic::set_hook(Box::new(|panic| {
        console_error(&format!("tatzeroko-wasm: {panic}"));
    }));
}

/// The name fault-injection builds panic on, wherever `fault_point` is called.
#[cfg(feature = "fault-injection")]
const FAULT: &str = "tatzeroko-fault-injection";

/// Panics when `name` is the fault name, in builds with the
/// `fault-injection` feature; does nothing otherwise. Tests use it to reach
/// the trap and the host's recovery through real panics.
#[cfg_attr(not(feature = "fault-injection"), inline)]
fn fault_point(name: &str) {
    #[cfg(feature = "fault-injection")]
    assert!(name != FAULT, "injected fault");
    #[cfg(not(feature = "fault-injection"))]
    let _ = name;
}

/// The tokens of one text; each getter copies its array out of WebAssembly
/// memory once.
#[wasm_bindgen]
pub struct LexedTokens {
    tokens: lexer::Tokens,
}

#[wasm_bindgen]
impl LexedTokens {
    /// How many tokens there are.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn count(&self) -> u32 {
        self.tokens.len() as u32
    }

    /// Each token's kind.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn kind(&self) -> Vec<u8> {
        self.tokens.kind.clone()
    }

    /// Each token's start, in UTF-16 code units.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn start(&self) -> Vec<u32> {
        self.tokens.start.clone()
    }

    /// Each token's end, exclusive.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn end(&self) -> Vec<u32> {
        self.tokens.end.clone()
    }

    /// Block comments as `[next token, start, end]` triples.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn docs(&self) -> Vec<u32> {
        self.tokens.docs.clone()
    }
}

/// Tokenizes Apex source, with offsets in UTF-16
/// code units as JavaScript counts them.
///
/// wasm-bindgen passes the string as UTF-8, replacing a lone surrogate with
/// U+FFFD. Both are one code unit and tokenize alike, so offsets and kinds
/// are those of the original string.
#[wasm_bindgen]
#[must_use]
pub fn tokenize(text: &str) -> LexedTokens {
    LexedTokens {
        tokens: lexer::tokenize_str(text),
    }
}

/// The facts of one file as JSON, with offsets in UTF-16 code units.
///
/// # Panics
///
/// Never: the value holds only strings, numbers and arrays, which always serialize.
#[wasm_bindgen(js_name = extractFacts)]
#[must_use]
pub fn extract_facts(text: &str) -> String {
    fault_point(text);
    serde_json::to_string(&facts::extract(text)).expect("facts serialize")
}

/// A content change with its range as UTF-16 offsets `[start, end)`.
#[derive(Deserialize)]
struct JsOffsetChange {
    range: Option<(u32, u32)>,
    text: String,
}

/// What a change did, as `tatzeroko_core::documents::Changed` says.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsChanged {
    block_reparses: u32,
    full_reparses: u32,
    facts: bool,
    interface: bool,
    declarations: bool,
    mismatches: u32,
}

/// A syntax error at a UTF-16 offset.
#[derive(Serialize)]
struct JsDiagnostic {
    offset: u32,
    message: &'static str,
}

/// A declaration around an offset.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsDeclaration {
    kind: &'static str,
    name: String,
    name_offset: u32,
    start: u32,
    end: u32,
}

/// The Apex documents an editor has open, each kept parsed across requests.
/// Structured values cross as JSON.
#[wasm_bindgen]
pub struct ApexDocuments {
    documents: documents::Documents,
}

#[wasm_bindgen]
impl ApexDocuments {
    /// An empty store; with `verify`, every edit is checked against a fresh parse.
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(verify: Option<bool>) -> ApexDocuments {
        ApexDocuments {
            documents: documents::Documents::new(verify.unwrap_or(false)),
        }
    }

    /// Opens a document, or replaces one open under the same name.
    // wasm-bindgen passes a JavaScript string to keep only as an owned `String`.
    pub fn open(&mut self, name: &str, version: i32, text: String) {
        fault_point(name);
        self.documents.open(name, version, text);
    }

    /// Applies one notification's content changes, given as JSON, in order;
    /// returns what changed as JSON.
    ///
    /// # Errors
    ///
    /// When the changes are not offset changes, the document is not open,
    /// the version is not newer, or a range is outside the text or splits a
    /// surrogate pair; the document is closed then.
    ///
    /// # Panics
    ///
    /// Never: the result holds only numbers and booleans.
    pub fn change(&mut self, name: &str, version: i32, changes: &str) -> Result<String, JsError> {
        let parsed: Vec<JsOffsetChange> = match serde_json::from_str(changes) {
            Ok(parsed) => parsed,
            Err(error) => {
                self.documents.close(name);
                return Err(JsError::new(&error.to_string()));
            }
        };
        let changes: Vec<documents::Change<'_>> = parsed
            .iter()
            .map(|change| documents::Change {
                range: change.range,
                text: &change.text,
            })
            .collect();
        let outcome = self
            .documents
            .change(name, version, &changes)
            .map_err(|error| JsError::new(&error.to_string()))?;
        Ok(serde_json::to_string(&JsChanged {
            block_reparses: outcome.block_reparses,
            full_reparses: outcome.full_reparses,
            facts: outcome.facts,
            interface: outcome.interface,
            declarations: outcome.declarations,
            mismatches: outcome.mismatches,
        })
        .expect("changes serialize"))
    }

    /// Closes a document; false when it was not open.
    pub fn close(&mut self, name: &str) -> bool {
        self.documents.close(name)
    }

    /// The document's version, when it is open.
    #[must_use]
    pub fn version(&self, name: &str) -> Option<i32> {
        self.documents.version(name)
    }

    /// The document's generation, when it is open; see
    /// `Documents::generation`. Exact as a JavaScript number up to 2^53.
    #[must_use]
    #[allow(clippy::cast_precision_loss)]
    pub fn generation(&self, name: &str) -> Option<f64> {
        self.documents
            .generation(name)
            .map(|generation| generation as f64)
    }

    /// The document's text, when it is open.
    #[must_use]
    pub fn text(&self, name: &str) -> Option<String> {
        self.documents.text(name).map(str::to_string)
    }

    /// The document's syntax errors as JSON, in order, when it is open.
    ///
    /// # Panics
    ///
    /// Never: the value holds only numbers and strings.
    #[must_use]
    pub fn diagnostics(&self, name: &str) -> Option<String> {
        let diagnostics: Vec<JsDiagnostic> = self
            .documents
            .diagnostics(name)?
            .into_iter()
            .map(|(offset, message)| JsDiagnostic { offset, message })
            .collect();
        Some(serde_json::to_string(&diagnostics).expect("diagnostics serialize"))
    }

    /// The declarations around a UTF-16 offset as JSON, innermost first,
    /// when the document is open.
    ///
    /// # Panics
    ///
    /// Never: the value holds only numbers and strings.
    #[must_use]
    pub fn enclosing(&self, name: &str, offset: u32) -> Option<String> {
        let declarations: Vec<JsDeclaration> = self
            .documents
            .enclosing(name, offset)?
            .into_iter()
            .map(|declaration| JsDeclaration {
                kind: declaration.kind,
                name: declaration.name,
                name_offset: declaration.name_offset,
                start: declaration.start,
                end: declaration.end,
            })
            .collect();
        Some(serde_json::to_string(&declarations).expect("declarations serialize"))
    }

    /// How many documents are open.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn size(&self) -> u32 {
        self.documents.len() as u32
    }

    /// Bytes the open documents keep, facts aside.
    #[wasm_bindgen(getter, js_name = heapBytes)]
    #[must_use]
    // Exact below 2^53 bytes.
    #[allow(clippy::cast_precision_loss)]
    pub fn heap_bytes(&self) -> f64 {
        self.documents.heap_bytes() as f64
    }
}

/// The host's objects, through its callback: called with a question's name
/// and up to two names, it answers as JSON or not at all. The first failed
/// call is kept, to fail the question that made it.
struct HostSchema<'a> {
    ask: &'a Function,
    failure: RefCell<Option<JsValue>>,
}

impl HostSchema<'_> {
    fn answer<T: DeserializeOwned>(&self, question: &str, name: &str, file: &str) -> Option<T> {
        let answer = self
            .ask
            .call3(&JsValue::NULL, &question.into(), &name.into(), &file.into())
            .and_then(|json| {
                json.as_string()
                    .map(|json| serde_json::from_str(&json).map_err(from_json_error))
                    .transpose()
            });
        answer.unwrap_or_else(|error| {
            self.failure.borrow_mut().get_or_insert(error);
            None
        })
    }
}

impl Schema for HostSchema<'_> {
    fn object(&self, name: &str, file: &str) -> Option<SchemaObject> {
        self.answer("object", name, file)
    }

    fn child_relationship(&self, parent: &str, relationship: &str, file: &str) -> Option<String> {
        self.answer(
            "childRelationship",
            &format!("{parent}.{relationship}"),
            file,
        )
    }

    fn object_names(&self, file: &str) -> Vec<String> {
        self.answer("objectNames", "", file).unwrap_or_default()
    }

    fn child_relationship_names(&self, parent: &str, file: &str) -> Vec<String> {
        self.answer("childRelationshipNames", parent, file)
            .unwrap_or_default()
    }
}

/// The declarations of a workspace's Apex files, and questions about them.
#[wasm_bindgen]
#[derive(Default)]
pub struct SemanticWorkspace {
    index: WorkspaceIndex,
}

#[wasm_bindgen]
impl SemanticWorkspace {
    /// A workspace without files or layout.
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> SemanticWorkspace {
        SemanticWorkspace::default()
    }

    /// Replaces the project layout, given as JSON.
    ///
    /// # Errors
    ///
    /// When the JSON is not a layout.
    #[wasm_bindgen(js_name = setLayout)]
    pub fn set_layout(&mut self, layout: &str) -> Result<(), JsValue> {
        self.index
            .set_layout(serde_json::from_str(layout).map_err(from_json_error)?);
        Ok(())
    }

    /// Adds or replaces files: a path for each text.
    ///
    /// # Errors
    ///
    /// When there are not as many paths as texts.
    #[wasm_bindgen(js_name = indexFiles)]
    // wasm-bindgen passes a JavaScript array of strings only as an owned `Vec`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn index_files(&mut self, paths: Vec<String>, texts: Vec<String>) -> Result<(), JsValue> {
        if paths.len() != texts.len() {
            return Err(JsError::new("a path is needed for each text").into());
        }
        for path in &paths {
            fault_point(path);
        }
        self.index.index_files(
            paths
                .iter()
                .map(String::as_str)
                .zip(texts.iter().map(String::as_str)),
        );
        Ok(())
    }

    /// Adds or replaces a file; returns what changed as JSON.
    ///
    /// # Errors
    ///
    /// Never: the report holds only strings.
    #[wasm_bindgen(js_name = updateFile)]
    pub fn update_file(&mut self, path: &str, text: &str) -> Result<String, JsValue> {
        let report = self.index.update_file(path, text);
        // After the change, as a defect inside it would be.
        fault_point(path);
        to_json(&report)
    }

    /// Like `updateFile`, from an open document of the same name, whose tree
    /// is not parsed again.
    ///
    /// # Errors
    ///
    /// When the document is not open.
    #[wasm_bindgen(js_name = updateFileFromDocument)]
    pub fn update_file_from_document(
        &mut self,
        path: &str,
        documents: &ApexDocuments,
    ) -> Result<String, JsValue> {
        let document = documents
            .documents
            .document(path)
            .ok_or_else(|| JsError::new(&format!("{path} is not open")))?;
        to_json(&self.index.update_file_from_document(path, document))
    }

    /// Forgets a file; returns what changed as JSON.
    ///
    /// # Errors
    ///
    /// Never: the report holds only strings.
    #[wasm_bindgen(js_name = removeFile)]
    pub fn remove_file(&mut self, path: &str) -> Result<String, JsValue> {
        to_json(&self.index.remove_file(path))
    }

    /// Answers a question given as JSON, as `tatzeroko_core::semantic_db`'s
    /// `answer` does; `schema` is called for the Salesforce objects it needs.
    ///
    /// # Errors
    ///
    /// When the question is not known, or `schema` throws or answers with
    /// something else.
    pub fn ask(&self, question: &str, text: &str, schema: &Function) -> Result<String, JsValue> {
        fault_point(text);
        self.answer(question, text.into(), schema)
    }

    /// Like `ask`, about the text of the document open under `name`, which
    /// does not cross again; `undefined` unless it is open at `generation`
    /// with `length` UTF-16 code units, for the caller to `ask` with its text.
    ///
    /// # Errors
    ///
    /// As `ask`.
    #[wasm_bindgen(js_name = askDocument)]
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    pub fn ask_document(
        &self,
        question: &str,
        documents: &ApexDocuments,
        name: &str,
        generation: f64,
        length: u32,
        schema: &Function,
    ) -> Result<Option<String>, JsValue> {
        documents
            .documents
            .question_text(name, generation as u64, length)
            .map(|text| self.answer(question, text, schema))
            .transpose()
    }

    fn answer(
        &self,
        question: &str,
        text: QuestionText,
        schema: &Function,
    ) -> Result<String, JsValue> {
        let schema = HostSchema {
            ask: schema,
            failure: RefCell::default(),
        };
        let answer = answer(&self.index, &schema, question, text).map_err(from_json_error);
        match schema.failure.into_inner() {
            Some(failure) => Err(failure),
            None => answer,
        }
    }
}

fn to_json(value: &impl Serialize) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(from_json_error)
}

// `map_err` passes the error by value.
#[allow(clippy::needless_pass_by_value)]
fn from_json_error(error: serde_json::Error) -> JsValue {
    JsError::new(&error.to_string()).into()
}
