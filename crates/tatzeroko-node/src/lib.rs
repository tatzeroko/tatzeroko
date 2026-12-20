//! Node-API binding of `tatzeroko-core`: a thin layer that converts values
//! and nothing else.
// napi-rs generates the unsafe glue between Node-API and these functions.
#![allow(unsafe_code)]

mod runtime;

use napi::bindgen_prelude::{Uint8Array, Uint32Array};
use napi::{Error, JsString, Result, Status};
use napi_derive::napi;
use runtime::RuntimeInner;
use serde::Deserialize;
use tatzeroko_core::positions::soql::SoqlPlace;
use tatzeroko_core::positions::{CompletionSyntax, PositionSyntax};
use tatzeroko_core::semantic::{MemberKind, TypeKind};
use tatzeroko_core::semantic_db::{
    DeclarationExposure, DeclarationMember, DeclarationType, DefinitionLocation, DependencySpec,
    ImportableMethod, MetadataChildRelationship, MetadataField, MetadataObject, MetadataSnapshot,
    MetadataSnapshotOrigin, PackageUnit, ProjectSpec, ReferenceLocation, ResolvedDeclarationType,
    SourceHover, UpdateKind, UpdateReport, WorkspaceIndex, WorkspaceLayout,
    WorkspaceMemoryBreakdown,
};
use tatzeroko_core::syntax::incremental::SyntaxDelta;
use tatzeroko_core::syntax::{Utf16Map, parse_tree};
use tatzeroko_core::{batch, documents, facts, lexer};

/// Tokens in the shape of core's `Tokens`: typed arrays the addon hands over
/// without copying, and `docs` as triples.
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
    pub docs: Vec<u32>,
}

/// Tokenizes Apex source as core's `tokenize` does. The string is read as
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
        docs: tokens.docs,
    })
}

/// An annotation, as core's `ApexAnnotation`.
#[napi(object)]
pub struct JsAnnotation {
    /// The name after `@`.
    pub name: String,
    /// The trimmed text inside its parentheses.
    pub args: String,
}

/// A parameter, as core's `ApexParam`.
#[napi(object)]
pub struct JsParam {
    /// Its name.
    pub name: String,
    /// Its type as written.
    #[napi(js_name = "type")]
    pub type_name: String,
}

/// A member, as core's `ApexMember` before exposure.
#[napi(object)]
pub struct JsMember {
    /// `method`, `constructor`, `field`, `property` or `enumValue`.
    pub kind: String,
    /// Its name.
    pub name: String,
    /// Its declared type.
    #[napi(js_name = "type")]
    pub type_name: String,
    /// Its parameters.
    pub params: Vec<JsParam>,
    /// Lower-case modifiers.
    pub modifiers: Vec<String>,
    /// Its annotations.
    pub annotations: Vec<JsAnnotation>,
    /// Offset of the name, in UTF-16 code units.
    pub offset: u32,
    /// The doc comment's range, when there is one.
    pub doc: Option<Vec<u32>>,
}

/// A type, as core's `ApexType`.
#[napi(object)]
pub struct JsType {
    /// `class`, `interface`, `enum` or `trigger`.
    pub kind: String,
    /// Its name.
    pub name: String,
    /// The enclosing type's name.
    pub outer: Option<String>,
    /// Lower-case modifiers.
    pub modifiers: Vec<String>,
    /// Its annotations.
    pub annotations: Vec<JsAnnotation>,
    /// `extends` and `implements` types, or a trigger's object.
    pub super_types: Vec<String>,
    /// Its members.
    pub members: Vec<JsMember>,
    /// Offset of the name.
    pub offset: u32,
    /// End of its last token.
    pub end: u32,
}

/// One file's facts: its types, and its identifiers lower case and unique in order of first appearance.
#[napi(object)]
pub struct JsFacts {
    /// Its types, outer before inner.
    pub types: Vec<JsType>,
    /// Its identifiers.
    pub identifiers: Vec<String>,
}

fn annotations(list: Vec<facts::Annotation>) -> Vec<JsAnnotation> {
    list.into_iter()
        .map(|a| JsAnnotation {
            name: a.name,
            args: a.args,
        })
        .collect()
}

fn to_js(extracted: facts::Facts) -> JsFacts {
    JsFacts {
        types: extracted
            .types
            .into_iter()
            .map(|t| JsType {
                kind: t.kind.as_str().to_string(),
                name: t.name,
                outer: t.outer,
                modifiers: t.modifiers,
                annotations: annotations(t.annotations),
                super_types: t.super_types,
                members: t
                    .members
                    .into_iter()
                    .map(|m| JsMember {
                        kind: m.kind.as_str().to_string(),
                        name: m.name,
                        type_name: m.type_name,
                        params: m
                            .params
                            .into_iter()
                            .map(|p| JsParam {
                                name: p.name,
                                type_name: p.type_name,
                            })
                            .collect(),
                        modifiers: m.modifiers,
                        annotations: annotations(m.annotations),
                        offset: m.offset,
                        doc: m.doc.map(|(start, end)| vec![start, end]),
                    })
                    .collect(),
                offset: t.offset,
                end: t.end,
            })
            .collect(),
        identifiers: extracted.identifiers,
    }
}

/// Refuses a text whose offsets would not fit in 32 bits.
fn check_length(text: &str) -> Result<()> {
    if u32::try_from(text.len()).is_err() {
        return Err(Error::new(Status::InvalidArg, "text too long"));
    }
    Ok(())
}

/// The facts of one file, as core's `extractApexFacts` gives them before
/// interning: for conformance tests, not for indexing a workspace.
///
/// # Errors
///
/// When the text is 4 GiB or longer.
#[napi]
// napi-rs converts a JavaScript string into an owned `String`.
#[allow(clippy::needless_pass_by_value)]
pub fn extract_facts(text: String) -> Result<JsFacts> {
    check_length(&text)?;
    Ok(to_js(facts::extract(&text)))
}

/// Owns one bounded native compute pool and its shutdown protocol.
#[napi]
pub struct ComputeRuntime {
    inner: std::sync::Arc<RuntimeInner>,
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
        Ok(Self {
            inner: RuntimeInner::new(threads)?,
        })
    }

    /// Number of workers owned by this runtime.
    #[napi(getter)]
    #[must_use]
    pub fn threads(&self) -> u32 {
        self.inner.threads()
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

    /// Creates a facts extractor using this runtime.
    #[napi(js_name = "createFactsExtractor")]
    #[must_use]
    pub fn create_facts_extractor(&self) -> FactsExtractor {
        FactsExtractor {
            runtime: self.inner.clone(),
            disposed: false,
            owns_runtime: false,
        }
    }

    /// Creates a semantic workspace using this runtime.
    #[napi(js_name = "createSemanticWorkspace")]
    #[must_use]
    pub fn create_semantic_workspace(&self, root: String) -> SemanticWorkspace {
        SemanticWorkspace::with_runtime(root, self.inner.clone())
    }
}

/// A batch of files' facts, encoded as `tatzeroko_core::batch` describes.
#[napi(object)]
pub struct EncodedFacts {
    /// Every distinct string, concatenated.
    pub text: String,
    /// Each string's length in UTF-16 code units.
    pub lengths: Uint32Array,
    /// The files' facts, referring to strings by index.
    pub data: Uint32Array,
}

/// Extracts facts of many files at once on its own threads.
///
/// Its threads never outlive it. Rayon's pool only signals its threads to
/// stop when dropped, so the extractor starts them itself and joins them when
/// it is disposed or finalized. A thread still running after the addon is
/// unloaded crashes the process: Node unloads an addon when the worker thread
/// that loaded it ends, and Windows then unmaps its code (an access violation
/// at exit, 0xC0000005).
#[napi]
pub struct FactsExtractor {
    runtime: std::sync::Arc<RuntimeInner>,
    disposed: bool,
    owns_runtime: bool,
}

#[napi]
impl FactsExtractor {
    /// An extractor with this many threads, or Rayon's default (one per
    /// core) when it is 0 or absent.
    ///
    /// # Errors
    ///
    /// When the threads cannot be started.
    #[napi(constructor)]
    pub fn new(threads: Option<u32>) -> Result<Self> {
        Ok(Self {
            runtime: RuntimeInner::new(threads)?,
            disposed: false,
            owns_runtime: true,
        })
    }

    /// How many threads it extracts on; 0 once disposed.
    #[napi(getter)]
    #[must_use]
    pub fn threads(&self) -> u32 {
        if self.disposed {
            0
        } else {
            self.runtime.threads()
        }
    }

    /// Stops its threads and waits for them to end. Further extraction
    /// fails; disposing again does nothing.
    #[napi]
    pub fn dispose(&mut self) {
        if self.disposed {
            return;
        }
        self.disposed = true;
        if self.owns_runtime {
            self.runtime.shutdown();
        }
    }

    /// The facts of every text, in order. Blocks the calling thread until
    /// the batch is done; callers bound the work by the batch's size.
    ///
    /// # Errors
    ///
    /// When a text is 4 GiB or longer, or the extractor is disposed.
    #[napi]
    // napi-rs converts a JavaScript array into an owned `Vec`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn extract(&self, texts: Vec<String>) -> Result<EncodedFacts> {
        for text in &texts {
            check_length(text)?;
        }
        if self.disposed {
            return Err(Error::new(
                Status::GenericFailure,
                "the extractor is disposed".to_owned(),
            ));
        }
        let references: Vec<&str> = texts.iter().map(String::as_str).collect();
        let encoded = self.runtime.run(|| batch::extract_encoded(&references))?;
        Ok(EncodedFacts {
            text: encoded.text,
            lengths: Uint32Array::new(encoded.lengths),
            data: Uint32Array::new(encoded.data),
        })
    }
}

/// Node finalizes an extractor when it is collected and when its environment
/// (the process's or a worker thread's) ends, before unloading the addon.
impl Drop for FactsExtractor {
    fn drop(&mut self) {
        self.dispose();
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
    /// Exact provenance for one valid range edit, when available.
    pub syntax_delta: Option<JsSyntaxDelta>,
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

/// The call holding a position, as core's `CallSyntax`; ranges are
/// `[start, end]` in UTF-16.
#[napi(object)]
pub struct JsCallSyntax {
    /// Whether it is `new T(`.
    pub is_new: bool,
    /// The callee's name; for `new`, the type's last token.
    pub name: Vec<u32>,
    /// For `new`, the type's dotted names.
    #[napi(js_name = "type")]
    pub type_range: Option<Vec<u32>>,
    /// Where its `(` starts.
    pub open: u32,
    /// The argument the position is in.
    pub active_parameter: u32,
    /// Whether its `)` is there.
    pub is_closed: bool,
}

/// Core's `CompletionSyntax`, every kind's fields in one object: `kind`
/// says which are set.
#[napi(object)]
pub struct JsCompletionSyntax {
    /// `member`, `argument`, `soql-field`, `soql-object`, `statement` or `none`.
    pub kind: String,
    /// A member's receiver.
    pub receiver: Option<Vec<u32>>,
    /// A SOQL field's clause code.
    pub clause: Option<u32>,
    /// A SOQL field's FROM object.
    pub object: Option<Vec<u32>>,
    /// In a relationship subquery, the outer query's FROM object.
    pub relationship_of: Option<Vec<u32>>,
    /// Whether a SOQL object is read through a relationship.
    pub is_relationship: Option<bool>,
    /// Then the outer query's FROM object.
    pub outer_object: Option<Vec<u32>>,
}

/// Core's `PositionSyntax`.
#[napi(object)]
pub struct JsPositionSyntax {
    /// What kind of completion applies.
    pub completion: JsCompletionSyntax,
    /// The innermost call holding the position.
    pub call: Option<JsCallSyntax>,
    /// Whether the position is in a bind.
    pub is_in_bind: bool,
}

/// Core's `SoqlPlace`, every kind's fields in one object: `kind` says which
/// are set.
#[napi(object)]
pub struct JsSoqlPlace {
    /// `field`, `object`, `relationship` or `other`.
    pub kind: String,
    /// A field's queried object, or an object's.
    pub object: Option<String>,
    /// A field's relationships then the field.
    pub path: Option<Vec<String>>,
    /// Which part of a field's path the offset is in.
    pub segment: Option<u32>,
    /// A field's parent object, or a relationship's parent.
    pub parent: Option<String>,
    /// A relationship's name.
    pub relationship: Option<String>,
}

fn js_soql_place(place: SoqlPlace) -> JsSoqlPlace {
    match place {
        SoqlPlace::Field {
            object,
            path,
            segment,
            parent,
        } => JsSoqlPlace {
            kind: "field".to_owned(),
            object: Some(object),
            path: Some(path),
            segment: Some(segment),
            parent,
            relationship: None,
        },
        SoqlPlace::Object { object } => JsSoqlPlace {
            kind: "object".to_owned(),
            object: Some(object),
            path: None,
            segment: None,
            parent: None,
            relationship: None,
        },
        SoqlPlace::Relationship {
            parent,
            relationship,
        } => JsSoqlPlace {
            kind: "relationship".to_owned(),
            object: None,
            path: None,
            segment: None,
            parent: Some(parent),
            relationship: Some(relationship),
        },
        SoqlPlace::Other => JsSoqlPlace {
            kind: "other".to_owned(),
            object: None,
            path: None,
            segment: None,
            parent: None,
            relationship: None,
        },
    }
}

fn core_soql_place(place: JsSoqlPlace) -> Option<SoqlPlace> {
    match place.kind.as_str() {
        "field" => Some(SoqlPlace::Field {
            object: place.object?,
            path: place.path?,
            segment: place.segment?,
            parent: place.parent,
        }),
        "object" => Some(SoqlPlace::Object {
            object: place.object?,
        }),
        "relationship" => Some(SoqlPlace::Relationship {
            parent: place.parent?,
            relationship: place.relationship?,
        }),
        "other" => Some(SoqlPlace::Other),
        _ => None,
    }
}

fn js_range((start, end): (u32, u32)) -> Vec<u32> {
    vec![start, end]
}

fn js_position_syntax(syntax: PositionSyntax) -> JsPositionSyntax {
    let mut completion = JsCompletionSyntax {
        kind: syntax.completion.kind().to_owned(),
        receiver: None,
        clause: None,
        object: None,
        relationship_of: None,
        is_relationship: None,
        outer_object: None,
    };
    match syntax.completion {
        CompletionSyntax::Member { receiver } => completion.receiver = Some(js_range(receiver)),
        CompletionSyntax::SoqlField {
            clause,
            object,
            relationship_of,
        } => {
            completion.clause = Some(u32::from(clause));
            completion.object = object.map(js_range);
            completion.relationship_of = relationship_of.map(js_range);
        }
        CompletionSyntax::SoqlObject {
            is_relationship,
            outer_object,
        } => {
            completion.is_relationship = Some(is_relationship);
            completion.outer_object = outer_object.map(js_range);
        }
        CompletionSyntax::Argument | CompletionSyntax::Statement | CompletionSyntax::None => {}
    }
    JsPositionSyntax {
        completion,
        call: syntax.call.map(|call| JsCallSyntax {
            is_new: call.is_new,
            name: js_range(call.name),
            type_range: call.type_range.map(js_range),
            open: call.open,
            active_parameter: call.active_parameter,
            is_closed: call.is_closed,
        }),
        is_in_bind: syntax.is_in_bind,
    }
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
            syntax_delta: outcome.syntax_delta.map(js_syntax_delta),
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

    /// The document's text, when it is open.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn text(&self, name: String) -> Option<String> {
        self.documents.text(&name).map(str::to_string)
    }

    /// The document's facts, encoded as a batch of one, when it is open.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn facts(&self, name: String) -> Option<EncodedFacts> {
        let facts = self.documents.facts(&name)?;
        let encoded = batch::encode(std::slice::from_ref(facts));
        Some(EncodedFacts {
            text: encoded.text,
            lengths: Uint32Array::new(encoded.lengths),
            data: Uint32Array::new(encoded.data),
        })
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

    /// What completion and signature help need to know at a UTF-16 offset,
    /// as core's `PositionSyntax`: undefined unless the document is open at
    /// exactly `version`.
    #[napi]
    #[must_use]
    // napi-rs converts a JavaScript string into an owned `String`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn position_syntax(
        &self,
        name: String,
        version: i32,
        offset: u32,
    ) -> Option<JsPositionSyntax> {
        self.documents
            .position_syntax(&name, version, offset)
            .map(js_position_syntax)
    }

    /// What a name at a UTF-16 offset stands for in SOQL, as core's
    /// `SoqlPlace`: undefined unless the document is open at exactly
    /// `version` and the offset lies in an inline query.
    #[napi]
    #[must_use]
    // napi-rs converts a JavaScript string into an owned `String`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn soql_place(&self, name: String, version: i32, offset: u32) -> Option<JsSoqlPlace> {
        self.documents
            .soql_place(&name, version, offset)
            .map(js_soql_place)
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

/// Experimental Rust semantic workspace, kept behind one coarse native object.
#[napi]
pub struct SemanticWorkspace {
    index: WorkspaceIndex,
    runtime: std::sync::Arc<RuntimeInner>,
    disposed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceLayoutInput {
    projects: Vec<ProjectInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectInput {
    root: String,
    #[serde(default)]
    namespace: String,
    #[serde(default)]
    units: Vec<PackageUnitInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageUnitInput {
    root: String,
    package_name: Option<String>,
    #[serde(default)]
    dependencies: Vec<DependencyInput>,
    #[serde(default)]
    transitive_dependencies: bool,
    #[serde(default)]
    package_ids: Vec<String>,
    #[serde(default)]
    version_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DependencyInput {
    #[serde(default)]
    name: String,
    package_id: Option<String>,
    version_id: Option<String>,
}

impl From<WorkspaceLayoutInput> for WorkspaceLayout {
    fn from(input: WorkspaceLayoutInput) -> Self {
        Self {
            projects: input
                .projects
                .into_iter()
                .map(|project| ProjectSpec {
                    root: project.root,
                    namespace: project.namespace,
                    units: project
                        .units
                        .into_iter()
                        .map(|unit| PackageUnit {
                            root: unit.root,
                            package_name: unit.package_name,
                            dependencies: unit
                                .dependencies
                                .into_iter()
                                .map(|dependency| DependencySpec {
                                    name: dependency.name,
                                    package_id: dependency.package_id,
                                    version_id: dependency.version_id,
                                })
                                .collect(),
                            transitive_dependencies: unit.transitive_dependencies,
                            package_ids: unit.package_ids,
                            version_ids: unit.version_ids,
                        })
                        .collect(),
                })
                .collect(),
        }
    }
}

/// A source definition location in UTF-16 code units.
#[napi(object)]
pub struct JsDefinitionLocation {
    /// Normalized source path.
    pub file: String,
    /// UTF-16 offset of the declaration name.
    pub offset: u32,
}

/// A source reference span in UTF-16 code units.
#[napi(object)]
pub struct JsReferenceLocation {
    /// Normalized source path.
    pub file: String,
    /// UTF-16 identifier start.
    pub offset: u32,
    /// Identifier width in UTF-16 code units.
    pub length: u32,
}

/// Metadata-backed result for a SOQL field/object/relationship.
#[napi(object)]
pub struct JsSoqlResolution {
    /// Resolved metadata declaration, when it has a source location.
    pub definition: Option<JsDefinitionLocation>,
    /// Hover text for the resolved metadata fact.
    pub hover: Option<String>,
}

#[napi(object)]
/// A projected Apex parameter.
pub struct JsDeclarationParam {
    /// Parameter name.
    pub name: String,
    /// Apex type spelling.
    #[napi(js_name = "type")]
    pub type_name: String,
}

#[napi(object)]
/// A projected Apex member.
pub struct JsDeclarationMember {
    /// Member category.
    pub kind: String,
    /// Member name.
    pub name: String,
    /// Declared result or field type.
    #[napi(js_name = "type")]
    pub type_name: Option<String>,
    /// Parameters in declaration order.
    pub params: Vec<JsDeclarationParam>,
    /// Declaration modifiers.
    pub modifiers: Vec<String>,
    /// Declaration annotations.
    pub annotations: Vec<JsAnnotation>,
    /// UTF-16 offset of the declaration name.
    pub offset: u32,
    /// Source metadata for an `@AuraEnabled` member.
    pub exposed: Option<JsDeclarationExposure>,
}

#[napi(object)]
/// Source metadata for an exposed declaration member.
pub struct JsDeclarationExposure {
    /// Zero-based source line.
    pub line: u32,
    /// Zero-based UTF-16 column.
    pub column: u32,
    /// The preceding JSDoc-style block comment.
    #[napi(js_name = "docText")]
    pub doc_text: Option<String>,
}

#[napi(object)]
/// A projected Apex type.
pub struct JsDeclarationType {
    /// Source file.
    pub file: String,
    /// Qualified type name.
    #[napi(js_name = "qualifiedName")]
    pub qualified_name: Vec<String>,
    /// Type name.
    pub name: String,
    /// Type category.
    pub kind: String,
    /// Declaration modifiers.
    pub modifiers: Vec<String>,
    /// Supertypes as written.
    pub super_types: Vec<String>,
    /// Members in source order.
    pub members: Vec<JsDeclarationMember>,
}

#[napi(object)]
/// One importable Apex method projection.
pub struct JsImportableMethod {
    /// Generated module name.
    pub module: String,
    /// Declaring type.
    pub owner: JsImportableOwner,
    /// Exposed method.
    pub method: JsDeclarationMember,
}

#[napi(object)]
/// Compact declaring type identity for an importable Apex method.
pub struct JsImportableOwner {
    /// Source file.
    pub file: String,
    /// Type name.
    pub name: String,
}

#[napi(object)]
/// A projected declaration and its visibility to the caller.
pub struct JsResolvedDeclarationType {
    /// Projected declaration.
    pub declaration: JsDeclarationType,
    /// Visibility rank.
    pub visibility: String,
}

/// One formatted source overload.
#[napi(object)]
pub struct JsSemanticSignature {
    /// Display label.
    pub label: String,
    /// Parameter ranges in UTF-16 code units within `label`.
    pub parameters: Vec<Vec<u32>>,
    /// Source declaration name location.
    pub declaration: JsDefinitionLocation,
}

/// Source signatures at a call.
#[napi(object)]
pub struct JsSignatureHelp {
    /// Accessible source overloads.
    pub signatures: Vec<JsSemanticSignature>,
    /// Best-supported overload, or the first when unresolved.
    pub active_signature: u32,
    /// Zero-based parameter at the query offset.
    pub active_parameter: u32,
}

/// One source or metadata completion item.
#[napi(object)]
pub struct JsCompletionItem {
    /// API name to insert.
    pub label: String,
    /// Completion category.
    pub kind: String,
}

/// Completion at an inline SOQL or source-member position.
#[napi(object)]
pub struct JsCompletionResult {
    /// `soql-object`, `soql-field`, `source-member`, `apex-type` or
    /// `constructor-field`.
    pub context: String,
    /// UTF-16 replacement start.
    pub replace_offset: u32,
    /// UTF-16 replacement width.
    pub replace_length: u32,
    /// Deterministically ordered candidates.
    pub items: Vec<JsCompletionItem>,
    /// Missing metadata object, when the syntax was understood.
    pub unresolved: Option<String>,
}

/// Source-symbol hover from the shared resolver.
#[napi(object)]
pub struct JsSourceHover {
    /// Declaration selected by the resolver.
    pub definition: JsDefinitionLocation,
    /// Conservative display text.
    pub contents: String,
}

/// Incremental update scope and invalidation counts.
#[napi(object)]
pub struct JsUpdateReport {
    /// `unchanged`, `positionsOnly`, `semanticChange` or `removed`.
    pub kind: String,
    /// Changed source type identities.
    pub changed_types: u32,
    /// Bodies whose semantic answers require recomputation.
    pub invalidated_bodies: u32,
    /// Parse and lowering duration in microseconds.
    pub lowering_micros: u32,
    /// Dependency preparation duration in microseconds.
    pub dependency_prepare_micros: u32,
    /// Bodies visited while preparing dependency edges.
    pub dependency_prepared_bodies: u32,
    /// Dependency edges installed during preparation.
    pub dependency_prepared_edges: u32,
    /// Time spent taking and restoring body-name maps.
    pub dependency_body_names_micros: u32,
    /// Time spent constructing dependency edges.
    pub dependency_edge_build_micros: u32,
    /// Time spent sorting and deduplicating edges.
    pub dependency_sort_dedup_micros: u32,
    /// Time spent inserting reverse postings.
    pub dependency_reverse_insert_micros: u32,
    /// Time spent clearing prior dependency storage.
    pub dependency_clear_micros: u32,
    /// Time spent collecting file paths for preparation.
    pub dependency_path_staging_micros: u32,
    /// Time spent storing forward edges per body.
    pub dependency_state_insert_micros: u32,
    /// Time spent counting prepared bodies and edges.
    pub dependency_count_micros: u32,
    /// Invalidation traversal duration in microseconds.
    pub invalidation_micros: u32,
    /// Dependency refresh duration in microseconds.
    pub dependency_refresh_micros: u32,
    /// Bodies in the dependency refresh set.
    pub refreshed_bodies: u32,
    /// Position-independent bodies equal to their prior version.
    pub unchanged_bodies: u32,
    /// Position-independent declarations equal to their prior version.
    pub unchanged_declarations: u32,
    /// Total executable bodies in the replacement.
    pub total_bodies: u32,
    /// Total declarations in the replacement.
    pub total_declarations: u32,
    /// Bodies reused by a syntax-delta update.
    pub reused_bodies: u32,
    /// Bodies lowered by a syntax-delta update.
    pub lowered_bodies: u32,
    /// Syntax-delta selection and application duration.
    pub delta_micros: u32,
}

/// Parser provenance for an experimental syntax-delta semantic update.
#[napi(object)]
pub struct JsSyntaxDelta {
    /// Old UTF-8 byte range of the reparsed region.
    pub old_range: Vec<u32>,
    /// New UTF-8 byte range of the reparsed region.
    pub new_range: Vec<u32>,
    /// Old UTF-16 range of the reparsed region.
    pub old_utf16_range: Vec<u32>,
    /// New UTF-16 range of the reparsed region.
    pub new_utf16_range: Vec<u32>,
    /// Whether the parser reparsed the whole file.
    pub full_reparse: bool,
    /// Number of tokens in the reparsed region.
    pub reparsed_tokens: u32,
}

fn js_syntax_delta(delta: SyntaxDelta) -> JsSyntaxDelta {
    JsSyntaxDelta {
        old_range: vec![delta.old_range.0, delta.old_range.1],
        new_range: vec![delta.new_range.0, delta.new_range.1],
        old_utf16_range: vec![delta.old_utf16_range.0, delta.old_utf16_range.1],
        new_utf16_range: vec![delta.new_utf16_range.0, delta.new_utf16_range.1],
        full_reparse: delta.full_reparse,
        reparsed_tokens: delta.reparsed_tokens as u32,
    }
}

/// One host-owned Apex source file for initial batch indexing.
#[napi(object)]
pub struct JsSourceFile {
    /// Normalized or absolute source path.
    pub path: String,
    /// Apex source text.
    pub text: String,
}

/// Facts returned alongside a batch indexed by the semantic workspace.
#[napi(object)]
pub struct JsIndexedFacts {
    /// The normalized source path.
    pub path: String,
    /// Parser facts reusable by the host declaration index.
    pub facts: JsFacts,
}

/// Facts and invalidation returned by one source-file update.
#[napi(object)]
pub struct JsUpdatedFacts {
    /// Facts extracted from the updated source.
    pub facts: Option<JsFacts>,
    /// Semantic invalidation caused by the update.
    pub report: JsUpdateReport,
}

/// Retained dependency graph sizes.
#[napi(object)]
pub struct JsDependencyStats {
    /// Indexed executable bodies.
    pub bodies: u32,
    /// Forward dependency edges.
    pub edges: u32,
    /// Reverse dependency memberships.
    pub reverse_entries: u32,
    /// Estimated retained graph capacity.
    pub memory_bytes: f64,
    /// Number of retained body-name vectors.
    pub body_name_vectors: u32,
    /// Total entries in retained body-name vectors.
    pub body_name_items: u32,
    /// Retained capacity of body-name vectors.
    pub body_name_capacity: f64,
    /// Smallest retained body-name vector length.
    pub body_name_min: u32,
    /// Largest retained body-name vector length.
    pub body_name_max: u32,
    /// Number of retained body-dependency vectors.
    pub body_dependency_vectors: u32,
    /// Total entries in retained body-dependency vectors.
    pub body_dependency_items: u32,
    /// Retained capacity of body-dependency vectors.
    pub body_dependency_capacity: f64,
    /// Smallest retained body-dependency vector length.
    pub body_dependency_min: u32,
    /// Largest retained body-dependency vector length.
    pub body_dependency_max: u32,
}

/// Retained Rust-owned capacity attributed by semantic subsystem.
#[napi(object)]
pub struct JsWorkspaceMemoryBreakdown {
    /// Retained syntax-tree capacity.
    pub retained_syntax_tree_bytes: f64,
    /// Retained body-HIR capacity.
    pub body_hir_bytes: f64,
    /// Retained interned-name capacity.
    pub interned_name_bytes: f64,
    /// Retained semantic-identity capacity.
    pub semantic_identity_bytes: f64,
    /// Retained index capacity.
    pub index_bytes: f64,
    /// Retained source-position capacity.
    pub source_position_bytes: f64,
    /// Retained metadata capacity.
    pub metadata_bytes: f64,
    /// Retained dependency-graph capacity.
    pub dependency_bytes: f64,
    /// Retained cached-result capacity.
    pub cached_result_bytes: f64,
    /// Total attributed retained capacity.
    pub total_bytes: f64,
}

#[allow(clippy::cast_precision_loss)]
fn js_workspace_memory_breakdown(memory: WorkspaceMemoryBreakdown) -> JsWorkspaceMemoryBreakdown {
    JsWorkspaceMemoryBreakdown {
        retained_syntax_tree_bytes: memory.retained_syntax_tree_bytes as f64,
        body_hir_bytes: memory.body_hir_bytes as f64,
        interned_name_bytes: memory.interned_name_bytes as f64,
        semantic_identity_bytes: memory.semantic_identity_bytes as f64,
        index_bytes: memory.index_bytes as f64,
        source_position_bytes: memory.source_position_bytes as f64,
        metadata_bytes: memory.metadata_bytes as f64,
        dependency_bytes: memory.dependency_bytes as f64,
        cached_result_bytes: memory.cached_result_bytes as f64,
        total_bytes: memory.total_bytes as f64,
    }
}

/// A host-fed Salesforce metadata field.
#[napi(object)]
pub struct JsMetadataField {
    /// Salesforce API name.
    pub name: String,
    /// Salesforce metadata type, when available.
    pub metadata_type: Option<String>,
    /// Apex type, when the host has resolved it.
    pub apex_type: Option<String>,
    /// Referenced `SObject` API names.
    pub reference_to: Vec<String>,
    /// Parent relationship name for lookups.
    pub relationship_name: Option<String>,
    /// Host metadata file.
    pub file: String,
    /// UTF-16 declaration offset in `file`.
    pub offset: u32,
}

/// A host-fed Salesforce object and its metadata fields.
#[napi(object)]
pub struct JsMetadataChildRelationship {
    /// Name used in SOQL subqueries.
    pub name: String,
    /// Child object returned by the relationship.
    pub child_object: String,
    /// Lookup field named by the describe result.
    pub field: String,
    /// Host metadata file.
    pub file: String,
    /// UTF-16 source offset in `file`.
    pub offset: u32,
}

/// A host-fed Salesforce object and its metadata fields.
#[napi(object)]
pub struct JsMetadataObject {
    /// Salesforce object API name.
    pub name: String,
    /// Object metadata file, absent for org-only objects.
    pub file: Option<String>,
    /// UTF-16 declaration offset when `file` is present.
    pub offset: Option<u32>,
    /// Fields supplied for this object.
    pub fields: Vec<JsMetadataField>,
    /// Explicit child relationships supplied by describe metadata.
    pub child_relationships: Option<Vec<JsMetadataChildRelationship>>,
}

#[napi(object)]
/// Provenance for one host-published metadata snapshot.
pub struct JsMetadataSnapshotOrigin {
    /// Snapshot cache file.
    pub file: String,
    /// Connected Salesforce organization identifier.
    pub org_id: String,
    /// Connected Salesforce user identifier.
    pub user_id: String,
    /// Monotonic cache generation.
    pub generation: i64,
    /// Capture timestamp supplied by the host.
    pub captured_at: String,
}

#[napi(object)]
/// Complete metadata snapshot for one project.
pub struct JsMetadataSnapshot {
    /// Snapshot provenance.
    pub origin: JsMetadataSnapshotOrigin,
    /// Objects visible in the snapshot.
    pub objects: Vec<JsMetadataObject>,
}

fn metadata_object(object: JsMetadataObject) -> MetadataObject {
    MetadataObject {
        name: object.name,
        file: object.file,
        offset: object.offset,
        fields: object
            .fields
            .into_iter()
            .map(|field| MetadataField {
                name: field.name,
                metadata_type: field.metadata_type,
                apex_type: field.apex_type,
                reference_to: field.reference_to,
                relationship_name: field.relationship_name,
                file: field.file,
                offset: field.offset,
            })
            .collect(),
        child_relationships: object
            .child_relationships
            .unwrap_or_default()
            .into_iter()
            .map(|relationship| MetadataChildRelationship {
                name: relationship.name,
                child_object: relationship.child_object,
                field: relationship.field,
                file: relationship.file,
                offset: relationship.offset,
            })
            .collect(),
    }
}

fn metadata_snapshot(snapshot: JsMetadataSnapshot) -> MetadataSnapshot {
    MetadataSnapshot {
        origin: MetadataSnapshotOrigin {
            file: snapshot.origin.file,
            org_id: snapshot.origin.org_id,
            user_id: snapshot.origin.user_id,
            generation: snapshot.origin.generation.cast_unsigned(),
            captured_at: snapshot.origin.captured_at,
        },
        objects: snapshot.objects.into_iter().map(metadata_object).collect(),
    }
}

#[napi]
#[allow(clippy::missing_errors_doc, clippy::double_must_use)]
impl SemanticWorkspace {
    /// Creates an index scoped to one Salesforce project root.
    #[napi(constructor)]
    #[must_use]
    #[allow(clippy::needless_pass_by_value)]
    pub fn new(root: String) -> Result<Self> {
        Ok(Self::with_runtime(root, RuntimeInner::new(None)?))
    }

    fn with_runtime(root: String, runtime: std::sync::Arc<RuntimeInner>) -> Self {
        SemanticWorkspace {
            index: WorkspaceIndex::new(WorkspaceLayout {
                projects: vec![ProjectSpec {
                    root,
                    ..ProjectSpec::default()
                }],
            }),
            runtime,
            disposed: false,
        }
    }

    fn ensure_live(&self) -> Result<()> {
        if self.disposed {
            Err(Error::new(
                Status::GenericFailure,
                "the semantic workspace is disposed",
            ))
        } else {
            Ok(())
        }
    }

    /// Releases this workspace's admission to the compute runtime.
    ///
    /// The shared runtime remains available to its other children.
    #[napi]
    pub fn dispose(&mut self) {
        if self.disposed {
            return;
        }
        self.disposed = true;
        self.index = WorkspaceIndex::new(WorkspaceLayout { projects: vec![] });
    }

    /// Replaces the initially empty project layout with host-scanned data.
    ///
    /// The JSON fields use camelCase and match the native workspace layout
    /// contract. Files should be indexed after setting the layout.
    ///
    /// # Errors
    ///
    /// When the layout JSON is invalid.
    #[napi(js_name = "setLayout")]
    #[allow(clippy::needless_pass_by_value)] // napi-rs requires owned JS strings at this boundary.
    pub fn set_layout(&mut self, layout_json: String) -> Result<()> {
        self.ensure_live()?;
        let input: WorkspaceLayoutInput = serde_json::from_str(&layout_json)
            .map_err(|error| Error::from_reason(format!("invalid workspace layout: {error}")))?;
        self.runtime.run(|| {
            self.index.set_layout(input.into());
        })
    }

    /// Replaces or adds one Apex source file.
    ///
    /// # Errors
    ///
    /// When the text is 4 GiB or longer.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn update_file(&mut self, path: String, text: String) -> Result<JsUpdateReport> {
        self.ensure_live()?;
        check_length(&text)?;
        self.runtime
            .run(|| js_update_report(self.index.update_file(&path, &text)))
    }

    /// Replaces one Apex source file and returns facts from that same parse.
    ///
    /// # Errors
    ///
    /// When the text is 4 GiB or longer.
    #[napi(js_name = "updateFileWithFacts")]
    #[allow(clippy::needless_pass_by_value)]
    pub fn update_file_with_facts(&mut self, path: String, text: String) -> Result<JsUpdatedFacts> {
        self.ensure_live()?;
        check_length(&text)?;
        self.runtime.run(|| {
            let (facts, report) = self.index.update_file_with_facts(&path, &text);
            let has_changed_declarations = report.kind == UpdateKind::SemanticChange;
            JsUpdatedFacts {
                facts: has_changed_declarations.then(|| to_js(facts)),
                report: js_update_report(report),
            }
        })
    }

    /// Applies an experimental parser-provenanced body update.
    ///
    /// The caller must obtain the ranges from the same document revision.
    /// Invalid or uncertain provenance is handled by core's full-lowering
    /// fallback.
    ///
    /// # Errors
    ///
    /// When the text is too long or a range does not contain two offsets.
    #[napi(js_name = "updateFileWithSyntaxDelta")]
    #[allow(clippy::needless_pass_by_value)]
    pub fn update_file_with_syntax_delta(
        &mut self,
        path: String,
        text: String,
        delta: JsSyntaxDelta,
    ) -> Result<JsUpdateReport> {
        self.ensure_live()?;
        check_length(&text)?;
        let pair = |name: &str, values: Vec<u32>| -> Result<(u32, u32)> {
            let [start, end] = values
                .try_into()
                .map_err(|_| Error::from_reason(format!("{name} must contain two offsets")))?;
            Ok((start, end))
        };
        let delta = SyntaxDelta {
            old_range: pair("oldRange", delta.old_range)?,
            new_range: pair("newRange", delta.new_range)?,
            old_utf16_range: pair("oldUtf16Range", delta.old_utf16_range)?,
            new_utf16_range: pair("newUtf16Range", delta.new_utf16_range)?,
            reparsed_tokens: delta.reparsed_tokens as usize,
            full_reparse: delta.full_reparse,
        };
        let tree = parse_tree(&text);
        let utf16 = Utf16Map::new(&text);
        self.runtime.run(|| {
            js_update_report(
                self.index
                    .update_file_with_syntax_delta(&path, &text, &tree, &utf16, delta),
            )
        })
    }

    /// Indexes the initial source set without per-file invalidation work.
    ///
    /// # Errors
    ///
    /// When a source text is 4 GiB or longer.
    #[napi(js_name = "indexFiles")]
    #[allow(clippy::needless_pass_by_value)]
    pub fn index_files(&mut self, files: Vec<JsSourceFile>) -> Result<Vec<JsIndexedFacts>> {
        self.ensure_live()?;
        for file in &files {
            check_length(&file.text)?;
        }
        self.runtime.run(|| {
            self.index
                .index_files(
                    files
                        .iter()
                        .map(|file| (file.path.as_str(), file.text.as_str())),
                )
                .into_iter()
                .map(|(path, facts)| JsIndexedFacts {
                    path,
                    facts: to_js(facts),
                })
                .collect()
        })
    }

    /// Removes a file from the semantic workspace.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn remove_file(&mut self, path: String) -> Result<JsUpdateReport> {
        self.ensure_live()?;
        self.runtime
            .run(|| js_update_report(self.index.remove_file(&path)))
    }

    /// Returns retained typed dependency graph sizes.
    /// Resolves a SOQL place using the requesting file's project snapshot.
    /// Resolves a SOQL place using the requesting source file's project snapshot.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    #[allow(clippy::cast_precision_loss)]
    pub fn dependency_stats(&self) -> Result<JsDependencyStats> {
        self.ensure_live()?;
        self.runtime.run(|| {
            let stats = self.index.dependency_stats();
            JsDependencyStats {
                bodies: stats.bodies as u32,
                edges: stats.edges as u32,
                reverse_entries: stats.reverse_entries as u32,
                memory_bytes: stats.memory_bytes as f64,
                body_name_vectors: stats.body_name_vectors as u32,
                body_name_items: stats.body_name_items as u32,
                body_name_capacity: stats.body_name_capacity as f64,
                body_name_min: stats.body_name_min as u32,
                body_name_max: stats.body_name_max as u32,
                body_dependency_vectors: stats.body_dependency_vectors as u32,
                body_dependency_items: stats.body_dependency_items as u32,
                body_dependency_capacity: stats.body_dependency_capacity as f64,
                body_dependency_min: stats.body_dependency_min as u32,
                body_dependency_max: stats.body_dependency_max as u32,
            }
        })
    }

    /// Replaces one Salesforce object from host-provided metadata facts.
    #[napi]
    pub fn update_metadata_object(&mut self, object: JsMetadataObject) -> Result<u32> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .update_metadata_object(metadata_object(object))
                .len() as u32
        })
    }

    /// Removes one host-provided Salesforce object.
    #[napi]
    // napi-rs converts the JavaScript string into an owned `String`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn remove_metadata_object(&mut self, name: String) -> Result<u32> {
        self.ensure_live()?;
        self.runtime
            .run(|| self.index.remove_metadata_object(&name).len() as u32)
    }

    /// Atomically replaces one project's metadata snapshot.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn replace_metadata_snapshot(
        &mut self,
        project_root: String,
        snapshot: JsMetadataSnapshot,
    ) -> Result<u32> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .replace_metadata_snapshot(&project_root, metadata_snapshot(snapshot))
                .len() as u32
        })
    }

    /// Removes one project's metadata snapshot.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn remove_metadata_snapshot(&mut self, project_root: String) -> Result<u32> {
        self.ensure_live()?;
        self.runtime
            .run(|| self.index.remove_metadata_snapshot(&project_root).len() as u32)
    }

    /// Infers an expression type at a UTF-16 offset, when known.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn infer_expression_type(&self, path: String, offset: u32) -> Result<Option<String>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .infer_expression_type_at(&path, offset)
                .map(|value_type| value_type.written)
        })
    }

    /// Returns an ephemeral projection of Apex methods importable by a project.
    #[napi(js_name = "importableMethods")]
    #[must_use]
    #[allow(clippy::needless_pass_by_value)]
    pub fn importable_methods(&self, project_root: String) -> Result<Vec<JsImportableMethod>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .importable_methods(&project_root)
                .into_iter()
                .map(js_importable_method)
                .collect()
        })
    }

    /// Resolves declaration types as an ephemeral host-facing projection.
    #[napi(js_name = "resolveDeclarationTypes")]
    #[must_use]
    #[allow(clippy::needless_pass_by_value)]
    pub fn resolve_declaration_types(
        &self,
        path: String,
        reference: String,
    ) -> Result<Vec<JsResolvedDeclarationType>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .resolve_declaration_types(&path, &reference)
                .into_iter()
                .map(js_resolved_declaration_type)
                .collect()
        })
    }

    /// Approximate bytes retained by indexed Rust-owned collections.
    #[napi]
    #[must_use]
    // Exact below 2^53 bytes.
    #[allow(clippy::cast_precision_loss)]
    pub fn estimated_owned_capacity_bytes(&self) -> Result<f64> {
        self.ensure_live()?;
        self.runtime
            .run(|| self.index.estimated_owned_capacity_bytes() as f64)
    }

    /// Retained Rust-owned capacity attributed by semantic subsystem.
    #[napi]
    #[must_use]
    pub fn estimated_owned_capacity_breakdown(&self) -> Result<JsWorkspaceMemoryBreakdown> {
        self.ensure_live()?;
        self.runtime
            .run(|| js_workspace_memory_breakdown(self.index.estimated_owned_capacity_breakdown()))
    }

    /// Resolves source signature help using indexed semantics and current text.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn signature_help(
        &self,
        path: String,
        text: String,
        offset: u32,
    ) -> Result<Option<JsSignatureHelp>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .signature_help_at(&path, &text, offset)
                .map(js_signature_help)
        })
    }

    /// Finds metadata-backed completion items at an inline SOQL position.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn completion_at(
        &self,
        path: String,
        text: String,
        offset: u32,
    ) -> Result<Option<JsCompletionResult>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .completion_at(&path, &text, offset)
                .map(js_completion)
        })
    }

    /// Finds source-symbol hover at a uniquely resolved name.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn source_hover_at(&self, path: String, offset: u32) -> Result<Option<JsSourceHover>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .source_hover_at(&path, offset)
                .map(js_source_hover)
        })
    }

    /// Finds a unique source definition at a UTF-16 offset.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn definition_at(&self, path: String, offset: u32) -> Result<Option<JsDefinitionLocation>> {
        self.ensure_live()?;
        self.runtime
            .run(|| self.index.definition_at(&path, offset).map(js_definition))
    }

    /// Finds source references to a uniquely resolved name.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn references_at(
        &self,
        path: String,
        offset: u32,
        include_declaration: bool,
    ) -> Result<Option<Vec<JsReferenceLocation>>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            self.index
                .references_at(&path, offset, include_declaration)
                .map(|references| references.into_iter().map(js_reference).collect())
        })
    }

    /// Resolves a parsed SOQL place against the shared host-fed metadata index.
    #[napi]
    #[must_use]
    pub fn resolve_soql_place(&self, place: JsSoqlPlace) -> Result<Option<JsSoqlResolution>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            let answer = self.index.resolve_soql_place(&core_soql_place(place)?)?;
            Some(JsSoqlResolution {
                definition: answer.definition.map(js_definition),
                hover: answer.hover,
            })
        })
    }

    /// Resolves a SOQL place using the requesting source file's project snapshot.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn resolve_soql_place_at(
        &self,
        file: String,
        place: JsSoqlPlace,
    ) -> Result<Option<JsSoqlResolution>> {
        self.ensure_live()?;
        self.runtime.run(|| {
            let answer = self
                .index
                .resolve_soql_place_at(&file, &core_soql_place(place)?)?;
            Some(JsSoqlResolution {
                definition: answer.definition.map(js_definition),
                hover: answer.hover,
            })
        })
    }
}

fn js_definition(location: DefinitionLocation) -> JsDefinitionLocation {
    JsDefinitionLocation {
        file: location.file,
        offset: location.offset,
    }
}

fn js_importable_method(method: ImportableMethod) -> JsImportableMethod {
    JsImportableMethod {
        module: method.module,
        owner: JsImportableOwner {
            file: method.owner.file,
            name: method.owner.name,
        },
        method: js_declaration_member(method.method),
    }
}

fn js_resolved_declaration_type(resolved: ResolvedDeclarationType) -> JsResolvedDeclarationType {
    JsResolvedDeclarationType {
        declaration: js_declaration_type(resolved.declaration),
        visibility: match resolved.visibility {
            tatzeroko_core::semantic_db::Visibility::Own => "own",
            tatzeroko_core::semantic_db::Visibility::Declared => "declared",
            tatzeroko_core::semantic_db::Visibility::Undeclared => "undeclared",
        }
        .to_owned(),
    }
}

fn js_declaration_type(item: DeclarationType) -> JsDeclarationType {
    JsDeclarationType {
        file: item.key.file,
        qualified_name: item.key.qualified_name,
        name: item.name,
        kind: match item.kind {
            TypeKind::Class => "class",
            TypeKind::Interface => "interface",
            TypeKind::Enum => "enum",
            TypeKind::Trigger => "trigger",
        }
        .to_owned(),
        modifiers: item.modifiers,
        super_types: item
            .super_types
            .into_iter()
            .map(|value| value.written)
            .collect(),
        members: item
            .members
            .into_iter()
            .map(js_declaration_member)
            .collect(),
    }
}

fn js_declaration_member(item: DeclarationMember) -> JsDeclarationMember {
    JsDeclarationMember {
        kind: match item.key.kind {
            MemberKind::Method => "method",
            MemberKind::Constructor => "constructor",
            MemberKind::Field => "field",
            MemberKind::Property => "property",
            MemberKind::EnumValue => "enumValue",
        }
        .to_owned(),
        name: item.name,
        type_name: item.value_type.map(|value| value.written),
        params: item
            .params
            .into_iter()
            .map(|(name, value)| JsDeclarationParam {
                name,
                type_name: value.written,
            })
            .collect(),
        modifiers: item.modifiers,
        annotations: item
            .annotations
            .into_iter()
            .map(|(name, args)| JsAnnotation { name, args })
            .collect(),
        offset: item.offset,
        exposed: item.exposed.map(js_declaration_exposure),
    }
}

fn js_declaration_exposure(item: DeclarationExposure) -> JsDeclarationExposure {
    JsDeclarationExposure {
        line: item.line,
        column: item.column,
        doc_text: item.doc_text,
    }
}

fn js_signature_help(help: tatzeroko_core::semantic_db::SignatureHelp) -> JsSignatureHelp {
    JsSignatureHelp {
        signatures: help
            .signatures
            .into_iter()
            .map(|signature| JsSemanticSignature {
                label: signature.label,
                parameters: signature
                    .parameters
                    .into_iter()
                    .map(|(start, end)| vec![start, end])
                    .collect(),
                declaration: js_definition(signature.declaration),
            })
            .collect(),
        active_signature: help.active_signature,
        active_parameter: help.active_parameter,
    }
}

fn js_completion(result: tatzeroko_core::semantic_db::CompletionResult) -> JsCompletionResult {
    JsCompletionResult {
        context: result.context.to_owned(),
        replace_offset: result.replace_offset,
        replace_length: result.replace_length,
        items: result
            .items
            .into_iter()
            .map(|item| JsCompletionItem {
                label: item.label,
                kind: item.kind.to_owned(),
            })
            .collect(),
        unresolved: result.unresolved,
    }
}

fn js_source_hover(hover: SourceHover) -> JsSourceHover {
    JsSourceHover {
        definition: js_definition(hover.definition),
        contents: hover.contents,
    }
}

#[allow(clippy::needless_pass_by_value)]
fn js_update_report(report: UpdateReport) -> JsUpdateReport {
    JsUpdateReport {
        kind: format!("{:?}", report.kind),
        changed_types: report.changed_types.len() as u32,
        invalidated_bodies: report.invalidated_bodies.len() as u32,
        lowering_micros: report.metrics.lowering_micros as u32,
        dependency_prepare_micros: report.metrics.dependency_prepare_micros as u32,
        dependency_prepared_bodies: report.metrics.dependency_prepared_bodies as u32,
        dependency_prepared_edges: report.metrics.dependency_prepared_edges as u32,
        dependency_body_names_micros: report.metrics.dependency_body_names_micros as u32,
        dependency_edge_build_micros: report.metrics.dependency_edge_build_micros as u32,
        dependency_sort_dedup_micros: report.metrics.dependency_sort_dedup_micros as u32,
        dependency_reverse_insert_micros: report.metrics.dependency_reverse_insert_micros as u32,
        dependency_clear_micros: report.metrics.dependency_clear_micros as u32,
        dependency_path_staging_micros: report.metrics.dependency_path_staging_micros as u32,
        dependency_state_insert_micros: report.metrics.dependency_state_insert_micros as u32,
        dependency_count_micros: report.metrics.dependency_count_micros as u32,
        invalidation_micros: report.metrics.invalidation_micros as u32,
        dependency_refresh_micros: report.metrics.dependency_refresh_micros as u32,
        refreshed_bodies: report.metrics.refreshed_bodies as u32,
        unchanged_bodies: report.metrics.unchanged_bodies as u32,
        unchanged_declarations: report.metrics.unchanged_declarations as u32,
        total_bodies: report.metrics.total_bodies as u32,
        total_declarations: report.metrics.total_declarations as u32,
        reused_bodies: report.metrics.reused_bodies as u32,
        lowered_bodies: report.metrics.lowered_bodies as u32,
        delta_micros: report.metrics.delta_micros as u32,
    }
}

fn js_reference(location: ReferenceLocation) -> JsReferenceLocation {
    JsReferenceLocation {
        file: location.file,
        offset: location.offset,
        length: location.length,
    }
}
