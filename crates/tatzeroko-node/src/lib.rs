//! Node-API binding of `tatzeroko-core`: a thin layer that converts values
//! and nothing else.
// napi-rs generates the unsafe glue between Node-API and these functions.
#![allow(unsafe_code)]

use std::cell::RefCell;
use std::sync::Arc;

use napi::bindgen_prelude::{FnArgs, Function, Uint8Array, Uint32Array};
use napi::{Error, JsString, Result, Status};
use napi_derive::napi;
use serde::Serialize;
use serde::de::DeserializeOwned;
use tatzeroko_core::runtime::{Closed, Runtime};
use tatzeroko_core::semantic_db::{QuestionText, Schema, SchemaObject, WorkspaceIndex, answer};
use tatzeroko_core::{documents, facts, lexer};

/// The tokens of one text: typed arrays the addon hands over
/// without copying, `docs` as triples.
#[napi(object)]
pub struct LexedTokens {
    /// How many tokens there are; the arrays are exactly this long.
    pub count: u32,
    /// Each token's kind.
    pub kind: Uint8Array,
    /// Each token's start, in UTF-16 code units.
    pub start: Uint32Array,
    /// Each token's end, exclusive.
    pub end: Uint32Array,
    /// Block comments as `[next token, start, end]` triples.
    pub docs: Uint32Array,
}

/// Tokenizes Apex source. The string is read as
/// UTF-16, as JavaScript holds it, so offsets need no conversion.
///
/// # Errors
///
/// When the value is not a string, or is 2³² code units or longer.
#[napi]
pub fn tokenize(text: JsString) -> Result<LexedTokens> {
    let utf16 = text.into_utf16()?;
    // napi-rs keeps the NUL terminator Node-API writes after the string;
    // it is not part of the text.
    let units = match utf16.as_slice().split_last() {
        Some((0, text)) => text,
        _ => utf16.as_slice(),
    };
    if u32::try_from(units.len()).is_err() {
        return Err(Error::new(Status::InvalidArg, "text too long"));
    }
    let tokens = lexer::tokenize(units);
    Ok(LexedTokens {
        count: tokens.len() as u32,
        kind: Uint8Array::new(tokens.kind),
        start: Uint32Array::new(tokens.start),
        end: Uint32Array::new(tokens.end),
        docs: tokens.docs.into(),
    })
}

fn check_length(text: &str) -> Result<()> {
    if u32::try_from(text.len()).is_err() {
        return Err(Error::new(Status::InvalidArg, "text too long"));
    }
    Ok(())
}

/// The facts of one file, as JSON.
///
/// # Errors
///
/// When the text is 4 GiB or longer.
#[napi]
// napi-rs converts a JavaScript string into an owned `String`.
#[allow(clippy::needless_pass_by_value)]
pub fn extract_facts(text: String) -> Result<String> {
    check_length(&text)?;
    to_json(&facts::extract(&text))
}

/// Owns one bounded native compute pool and its shutdown protocol.
#[napi]
pub struct ComputeRuntime {
    inner: Arc<Runtime>,
}

#[napi]
impl ComputeRuntime {
    /// Creates a runtime with the requested worker count.
    ///
    /// # Errors
    ///
    /// Returns an error when a worker cannot be started.
    #[napi(constructor)]
    pub fn new(threads: Option<u32>) -> Result<Self> {
        let threads = threads.map(|count| count as usize);
        let inner = Runtime::new(threads).map_err(from_error)?;
        Ok(Self {
            inner: Arc::new(inner),
        })
    }

    /// Number of workers owned by this runtime.
    #[napi(getter)]
    #[must_use]
    pub fn threads(&self) -> u32 {
        u32::try_from(self.inner.threads()).unwrap_or(u32::MAX)
    }

    /// Number of operations currently admitted to the runtime.
    #[napi(getter, js_name = "activeOperations")]
    #[must_use]
    pub fn active_operations(&self) -> u32 {
        self.inner.active()
    }

    /// Closes admission, drains active calls, and joins every worker.
    #[napi]
    pub fn dispose(&self) {
        self.inner.shutdown();
    }

    /// Creates a semantic workspace using this runtime.
    ///
    /// # Errors
    ///
    /// When the runtime is disposed.
    #[napi(js_name = "createSemanticWorkspace")]
    pub fn create_semantic_workspace(&self) -> Result<SemanticWorkspace> {
        if self.inner.is_closed() {
            return Err(from_error(Closed));
        }
        Ok(SemanticWorkspace {
            index: WorkspaceIndex::default(),
            runtime: self.inner.clone(),
            disposed: false,
        })
    }
}

/// A content change with its range as UTF-16 offsets into the text as it is
/// when the change applies.
#[napi(object)]
pub struct JsOffsetChange {
    /// `[start, end)`; absent for the whole text.
    pub range: Option<Vec<u32>>,
    /// The new text.
    pub text: String,
}

/// What a change did, as `tatzeroko_core::documents::Changed` says.
#[napi(object)]
pub struct JsChanged {
    /// Edits that re-parsed one block.
    pub block_reparses: u32,
    /// Edits that re-parsed the whole text.
    pub full_reparses: u32,
    /// Whether the facts differ at all.
    pub facts: bool,
    /// Whether the declared types and members differ.
    pub interface: bool,
    /// Whether what generated declarations show differs.
    pub declarations: bool,
    /// Edits whose tree differed from a fresh parse, when verifying.
    pub mismatches: u32,
}

/// A syntax error.
#[napi(object)]
pub struct JsDiagnostic {
    /// Its offset, in UTF-16 code units.
    pub offset: u32,
    /// What is wrong.
    pub message: String,
}

/// A declaration around an offset.
#[napi(object)]
pub struct JsDeclaration {
    /// `class`, `interface`, `enum`, `trigger`, `method`, `constructor`,
    /// `property` or `field`.
    pub kind: String,
    /// Its name; empty when the source has none yet.
    pub name: String,
    /// Offset of the name.
    pub name_offset: u32,
    /// Where it starts.
    pub start: u32,
    /// Where it ends.
    pub end: u32,
}

/// The Apex documents an editor has open, each kept parsed across requests.
#[napi]
pub struct ApexDocuments {
    documents: documents::Documents,
}

#[napi]
impl ApexDocuments {
    /// An empty store; with `verify`, every edit is checked against a fresh parse.
    #[napi(constructor)]
    #[must_use]
    pub fn new(verify: Option<bool>) -> Self {
        ApexDocuments {
            documents: documents::Documents::new(verify.unwrap_or(false)),
        }
    }

    /// Opens a document, or replaces one open under the same name.
    ///
    /// # Errors
    ///
    /// When the text is 4 GiB or longer.
    #[napi]
    // napi-rs converts a JavaScript string into an owned `String`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn open(&mut self, name: String, version: i32, text: String) -> Result<()> {
        check_length(&text)?;
        self.documents.open(&name, version, text);
        Ok(())
    }

    /// Applies one notification's content changes in order.
    ///
    /// # Errors
    ///
    /// When the document is not open, the version is not newer, a range is
    /// outside the text or splits a surrogate pair, or the text grows to
    /// 4 GiB; the document is closed then, to be opened again with its whole
    /// text.
    #[napi]
    // napi-rs converts JavaScript values into owned ones.
    #[allow(clippy::needless_pass_by_value)]
    pub fn change(
        &mut self,
        name: String,
        version: i32,
        changes: Vec<JsOffsetChange>,
    ) -> Result<JsChanged> {
        let grown: usize = changes.iter().map(|change| change.text.len()).sum();
        let current = self.documents.text(&name).map_or(0, str::len);
        if u32::try_from(current + grown).is_err() {
            self.documents.close(&name);
            return Err(Error::new(Status::InvalidArg, "text too long"));
        }
        let mut offsets = Vec::with_capacity(changes.len());
        for change in &changes {
            offsets.push(match change.range.as_deref() {
                None => None,
                Some(&[start, end]) => Some((start, end)),
                Some(_) => {
                    self.documents.close(&name);
                    return Err(Error::new(
                        Status::InvalidArg,
                        "a range is not [start, end]",
                    ));
                }
            });
        }
        let changes: Vec<documents::Change<'_>> = changes
            .iter()
            .zip(offsets)
            .map(|(change, range)| documents::Change {
                range,
                text: &change.text,
            })
            .collect();
        let outcome = self
            .documents
            .change(&name, version, &changes)
            .map_err(|error| Error::new(Status::InvalidArg, error.to_string()))?;
        Ok(JsChanged {
            block_reparses: outcome.block_reparses,
            full_reparses: outcome.full_reparses,
            facts: outcome.facts,
            interface: outcome.interface,
            declarations: outcome.declarations,
            mismatches: outcome.mismatches,
        })
    }

    /// Closes a document; false when it was not open.
    #[napi]
    // napi-rs converts a JavaScript string into an owned `String`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn close(&mut self, name: String) -> bool {
        self.documents.close(&name)
    }

    /// The document's version, when it is open.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn version(&self, name: String) -> Option<i32> {
        self.documents.version(&name)
    }

    /// The document's generation, when it is open; see
    /// `Documents::generation`. Exact as a JavaScript number up to 2^53.
    #[napi]
    #[allow(clippy::needless_pass_by_value, clippy::cast_precision_loss)]
    #[must_use]
    pub fn generation(&self, name: String) -> Option<f64> {
        self.documents
            .generation(&name)
            .map(|generation| generation as f64)
    }

    /// The document's text, when it is open.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn text(&self, name: String) -> Option<String> {
        self.documents.text(&name).map(str::to_string)
    }

    /// The document's syntax errors, in order, when it is open.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn diagnostics(&self, name: String) -> Option<Vec<JsDiagnostic>> {
        Some(
            self.documents
                .diagnostics(&name)?
                .into_iter()
                .map(|(offset, message)| JsDiagnostic {
                    offset,
                    message: message.to_string(),
                })
                .collect(),
        )
    }

    /// The declarations around a UTF-16 offset, innermost first, when the
    /// document is open.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn enclosing(&self, name: String, offset: u32) -> Option<Vec<JsDeclaration>> {
        Some(
            self.documents
                .enclosing(&name, offset)?
                .into_iter()
                .map(|declaration| JsDeclaration {
                    kind: declaration.kind.to_string(),
                    name: declaration.name,
                    name_offset: declaration.name_offset,
                    start: declaration.start,
                    end: declaration.end,
                })
                .collect(),
        )
    }

    /// How many documents are open.
    #[napi(getter)]
    #[must_use]
    pub fn size(&self) -> u32 {
        self.documents.len() as u32
    }

    /// Bytes the open documents keep, facts aside.
    #[napi(getter)]
    #[must_use]
    // Exact below 2^53 bytes.
    #[allow(clippy::cast_precision_loss)]
    pub fn heap_bytes(&self) -> f64 {
        self.documents.heap_bytes() as f64
    }
}

/// What a question calls to ask the host about Salesforce objects: the
/// question's name and up to three names, answered as JSON or not at all.
type SchemaCallback<'a> = Function<'a, FnArgs<(String, String, String)>, Option<String>>;

/// The host's objects, through its callback. The first failed call is kept,
/// to fail the question that made it.
struct HostSchema<'a> {
    ask: SchemaCallback<'a>,
    failure: RefCell<Option<Error>>,
}

impl HostSchema<'_> {
    fn answer<T: DeserializeOwned>(&self, question: &str, name: &str, file: &str) -> Option<T> {
        let answer = self
            .ask
            .call((question.to_owned(), name.to_owned(), file.to_owned()).into())
            .and_then(|json| {
                json.map(|json| serde_json::from_str(&json).map_err(from_error))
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
#[napi]
pub struct SemanticWorkspace {
    index: WorkspaceIndex,
    runtime: Arc<Runtime>,
    disposed: bool,
}

#[napi]
// napi-rs converts JavaScript values into owned ones.
#[allow(clippy::needless_pass_by_value)]
impl SemanticWorkspace {
    /// Refuses work once the workspace, or its runtime, is disposed.
    fn ensure_live(&self) -> Result<()> {
        if self.disposed || self.runtime.is_closed() {
            return Err(Error::from_reason("the semantic workspace is disposed"));
        }
        Ok(())
    }

    /// Frees what the workspace holds; the runtime stays, for others.
    #[napi]
    pub fn dispose(&mut self) {
        self.disposed = true;
        self.index = WorkspaceIndex::default();
    }

    /// Replaces the project layout, given as JSON.
    ///
    /// # Errors
    ///
    /// When the JSON is not a layout, or the workspace is disposed.
    #[napi]
    pub fn set_layout(&mut self, layout: String) -> Result<()> {
        self.ensure_live()?;
        self.index
            .set_layout(serde_json::from_str(&layout).map_err(from_error)?);
        Ok(())
    }

    /// Adds or replaces files, a path for each text, parsed on the runtime's
    /// threads.
    ///
    /// # Errors
    ///
    /// When there are not as many paths as texts, a text is 4 GiB or longer,
    /// or the workspace is disposed.
    #[napi]
    pub fn index_files(&mut self, paths: Vec<String>, texts: Vec<String>) -> Result<()> {
        self.ensure_live()?;
        if paths.len() != texts.len() {
            return Err(Error::from_reason("a path is needed for each text"));
        }
        for text in &texts {
            check_length(text)?;
        }
        let index = &mut self.index;
        self.runtime
            .run(|| {
                index.index_files(
                    paths
                        .iter()
                        .map(String::as_str)
                        .zip(texts.iter().map(String::as_str)),
                );
            })
            .map_err(from_error)
    }

    /// Adds or replaces a file; returns what changed as JSON.
    ///
    /// # Errors
    ///
    /// When the text is 4 GiB or longer, or the workspace is disposed.
    #[napi]
    pub fn update_file(&mut self, path: String, text: String) -> Result<String> {
        self.ensure_live()?;
        check_length(&text)?;
        to_json(&self.index.update_file(&path, &text))
    }

    /// Like `updateFile`, from an open document of the same name, whose tree
    /// is not parsed again.
    ///
    /// # Errors
    ///
    /// When the document is not open, or the workspace is disposed.
    #[napi]
    pub fn update_file_from_document(
        &mut self,
        path: String,
        documents: &ApexDocuments,
    ) -> Result<String> {
        self.ensure_live()?;
        let document = documents
            .documents
            .document(&path)
            .ok_or_else(|| Error::from_reason(format!("{path} is not open")))?;
        to_json(&self.index.update_file_from_document(&path, document))
    }

    /// Forgets a file; returns what changed as JSON.
    ///
    /// # Errors
    ///
    /// When the workspace is disposed.
    #[napi]
    pub fn remove_file(&mut self, path: String) -> Result<String> {
        self.ensure_live()?;
        to_json(&self.index.remove_file(&path))
    }

    /// Answers a question given as JSON, as `tatzeroko_core::semantic_db`'s
    /// `answer` does; `schema` is called for the Salesforce objects it needs.
    ///
    /// # Errors
    ///
    /// When the question is not known, `schema` throws or answers with
    /// something else, or the workspace is disposed.
    #[napi]
    pub fn ask(&self, question: String, text: String, schema: SchemaCallback) -> Result<String> {
        self.ensure_live()?;
        check_length(&text)?;
        self.answer(&question, text.as_str().into(), schema)
    }

    /// Like `ask`, about the text of the document open under `name`, which
    /// does not cross again; `None` unless it is open at `generation` with
    /// `length` UTF-16 code units, for the caller to `ask` with its text.
    /// `schema` must not change `documents`, which are read meanwhile.
    ///
    /// # Errors
    ///
    /// As `ask`.
    #[napi]
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    pub fn ask_document(
        &self,
        question: String,
        documents: &ApexDocuments,
        name: String,
        generation: f64,
        length: u32,
        schema: SchemaCallback,
    ) -> Result<Option<String>> {
        self.ensure_live()?;
        documents
            .documents
            .question_text(&name, generation as u64, length)
            .map(|text| self.answer(&question, text, schema))
            .transpose()
    }

    fn answer(&self, question: &str, text: QuestionText, schema: SchemaCallback) -> Result<String> {
        let schema = HostSchema {
            ask: schema,
            failure: RefCell::default(),
        };
        let answer = answer(&self.index, &schema, question, text).map_err(from_error);
        match schema.failure.into_inner() {
            Some(failure) => Err(failure),
            None => answer,
        }
    }
}

fn to_json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(from_error)
}

// `map_err` passes the error by value.
#[allow(clippy::needless_pass_by_value)]
fn from_error(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}
