//! WebAssembly binding of `tatzeroko-core`, built with wasm-bindgen: a thin
//! layer that converts values and nothing else.
// wasm-bindgen generates the unsafe glue between JavaScript and these functions.
#![allow(unsafe_code)]

use serde::{Deserialize, Serialize};
use tatzeroko_core::positions::soql::SoqlPlace;
use tatzeroko_core::positions::{CompletionSyntax, PositionSyntax};
use tatzeroko_core::semantic::{MemberKind, TypeKind};
use tatzeroko_core::semantic_db::{
    DependencySpec, ImportableMethod, MetadataChildRelationship, MetadataField, MetadataObject,
    MetadataSnapshot, MetadataSnapshotOrigin, PackageUnit, ProjectSpec, ResolvedDeclarationType,
    UpdateKind, Visibility, WorkspaceIndex, WorkspaceLayout, WorkspaceMemoryBreakdown,
};
use tatzeroko_core::syntax::incremental::SyntaxDelta;
use tatzeroko_core::syntax::{Utf16Map, parse_tree};
use tatzeroko_core::{batch, documents, facts, lexer};
use wasm_bindgen::prelude::{JsError, wasm_bindgen};

/// Tokens in the shape of core's `Tokens`; each getter copies its array out
/// of WebAssembly memory once.
#[wasm_bindgen]
pub struct LexedTokens {
    tokens: lexer::Tokens,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_field_names)]
struct JsWorkspaceMemoryBreakdown {
    retained_syntax_tree_bytes: usize,
    body_hir_bytes: usize,
    interned_name_bytes: usize,
    semantic_identity_bytes: usize,
    index_bytes: usize,
    source_position_bytes: usize,
    metadata_bytes: usize,
    dependency_bytes: usize,
    cached_result_bytes: usize,
    total_bytes: usize,
}

impl From<WorkspaceMemoryBreakdown> for JsWorkspaceMemoryBreakdown {
    fn from(memory: WorkspaceMemoryBreakdown) -> Self {
        Self {
            retained_syntax_tree_bytes: memory.retained_syntax_tree_bytes,
            body_hir_bytes: memory.body_hir_bytes,
            interned_name_bytes: memory.interned_name_bytes,
            semantic_identity_bytes: memory.semantic_identity_bytes,
            index_bytes: memory.index_bytes,
            source_position_bytes: memory.source_position_bytes,
            metadata_bytes: memory.metadata_bytes,
            dependency_bytes: memory.dependency_bytes,
            cached_result_bytes: memory.cached_result_bytes,
            total_bytes: memory.total_bytes,
        }
    }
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

/// Tokenizes Apex source as core's `tokenize` does, with offsets in UTF-16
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

/// An annotation as written: its arguments are the trimmed text inside its parentheses.
#[derive(Serialize)]
struct JsAnnotation<'a> {
    name: &'a str,
    args: &'a str,
}

/// A parameter: its name and its type, whitespace removed.
#[derive(Serialize)]
struct JsParam<'a> {
    name: &'a str,
    #[serde(rename = "type")]
    type_name: &'a str,
}

/// A member in the shape of core's `ApexMember`, without `exposed`.
#[derive(Serialize)]
struct JsMember<'a> {
    kind: &'static str,
    name: &'a str,
    #[serde(rename = "type")]
    type_name: &'a str,
    params: Vec<JsParam<'a>>,
    modifiers: &'a [String],
    annotations: Vec<JsAnnotation<'a>>,
    offset: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    doc: Option<[u32; 2]>,
}

/// A type in the shape of core's `ApexType`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsType<'a> {
    kind: &'static str,
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    outer: Option<&'a str>,
    modifiers: &'a [String],
    annotations: Vec<JsAnnotation<'a>>,
    super_types: &'a [String],
    members: Vec<JsMember<'a>>,
    offset: u32,
    end: u32,
}

/// One file's facts: its types, and its identifiers lower case and unique in order of first appearance.
#[derive(Serialize)]
struct JsFacts<'a> {
    types: Vec<JsType<'a>>,
    identifiers: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsIndexedFactsOwned {
    path: String,
    facts: serde_json::Value,
}

fn annotations(list: &[facts::Annotation]) -> Vec<JsAnnotation<'_>> {
    list.iter()
        .map(|a| JsAnnotation {
            name: &a.name,
            args: &a.args,
        })
        .collect()
}

fn to_js(extracted: &facts::Facts) -> JsFacts<'_> {
    JsFacts {
        types: extracted
            .types
            .iter()
            .map(|t| JsType {
                kind: t.kind.as_str(),
                name: &t.name,
                outer: t.outer.as_deref(),
                modifiers: &t.modifiers,
                annotations: annotations(&t.annotations),
                super_types: &t.super_types,
                members: t
                    .members
                    .iter()
                    .map(|m| JsMember {
                        kind: m.kind.as_str(),
                        name: &m.name,
                        type_name: &m.type_name,
                        params: m
                            .params
                            .iter()
                            .map(|p| JsParam {
                                name: &p.name,
                                type_name: &p.type_name,
                            })
                            .collect(),
                        modifiers: &m.modifiers,
                        annotations: annotations(&m.annotations),
                        offset: m.offset,
                        doc: m.doc.map(|(start, end)| [start, end]),
                    })
                    .collect(),
                offset: t.offset,
                end: t.end,
            })
            .collect(),
        identifiers: &extracted.identifiers,
    }
}

/// The facts of one file as JSON, in the shape of core's `extractApexFacts`
/// before interning, with offsets in UTF-16 code units.
///
/// # Panics
///
/// Never: the value holds only strings, numbers and arrays, which always serialize.
#[wasm_bindgen(js_name = extractFacts)]
#[must_use]
pub fn extract_facts(text: &str) -> String {
    serde_json::to_string(&to_js(&facts::extract(text))).expect("facts serialize")
}

/// A batch of files' facts, encoded as `tatzeroko_core::batch` describes;
/// each getter copies its value out of WebAssembly memory once.
#[wasm_bindgen]
pub struct EncodedFacts {
    encoded: batch::Encoded,
}

#[wasm_bindgen]
impl EncodedFacts {
    /// Every distinct string, concatenated.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn text(&self) -> String {
        self.encoded.text.clone()
    }

    /// Each string's length in UTF-16 code units.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn lengths(&self) -> Vec<u32> {
        self.encoded.lengths.clone()
    }

    /// The files' facts, referring to strings by index.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn data(&self) -> Vec<u32> {
        self.encoded.data.clone()
    }
}

/// The facts of every text, in order, extracted one after another: this
/// build has no threads.
#[wasm_bindgen(js_name = extractEncodedFacts)]
#[must_use]
// wasm-bindgen passes a JavaScript array of strings only as an owned `Vec`.
#[allow(clippy::needless_pass_by_value)]
pub fn extract_encoded_facts(texts: Vec<String>) -> EncodedFacts {
    let references: Vec<&str> = texts.iter().map(String::as_str).collect();
    EncodedFacts {
        encoded: batch::extract_encoded(&references),
    }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    syntax_delta: Option<JsSyntaxDelta>,
}

/// A syntax error at a UTF-16 offset.
#[derive(Serialize)]
struct JsDiagnostic {
    offset: u32,
    message: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsDefinitionLocation {
    file: String,
    offset: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsSourceHover {
    definition: JsDefinitionLocation,
    contents: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsUpdateReport {
    kind: String,
    changed_types: u32,
    invalidated_bodies: u32,
    lowering_micros: u64,
    dependency_prepare_micros: u64,
    dependency_prepared_bodies: usize,
    dependency_prepared_edges: usize,
    dependency_body_names_micros: u64,
    dependency_edge_build_micros: u64,
    dependency_sort_dedup_micros: u64,
    dependency_reverse_insert_micros: u64,
    dependency_clear_micros: u64,
    dependency_path_staging_micros: u64,
    dependency_state_insert_micros: u64,
    dependency_count_micros: u64,
    invalidation_micros: u64,
    dependency_refresh_micros: u64,
    refreshed_bodies: u32,
    unchanged_bodies: usize,
    unchanged_declarations: usize,
    total_bodies: usize,
    total_declarations: usize,
    reused_bodies: usize,
    lowered_bodies: usize,
    delta_micros: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsSyntaxDelta {
    old_range: [u32; 2],
    new_range: [u32; 2],
    old_utf16_range: [u32; 2],
    new_utf16_range: [u32; 2],
    full_reparse: bool,
    reparsed_tokens: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsUpdatedFacts {
    facts: Option<serde_json::Value>,
    report: JsUpdateReport,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsSourceFile {
    path: String,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsDependencyStats {
    bodies: u32,
    edges: u32,
    reverse_entries: u32,
    memory_bytes: usize,
    body_name_vectors: usize,
    body_name_items: usize,
    body_name_capacity: usize,
    body_name_min: usize,
    body_name_max: usize,
    body_dependency_vectors: usize,
    body_dependency_items: usize,
    body_dependency_capacity: usize,
    body_dependency_min: usize,
    body_dependency_max: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsSoqlPlaceInput {
    kind: String,
    object: Option<String>,
    path: Option<Vec<String>>,
    segment: Option<u32>,
    parent: Option<String>,
    relationship: Option<String>,
}

fn core_soql_place(place: JsSoqlPlaceInput) -> Option<SoqlPlace> {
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsSoqlResolution {
    #[serde(skip_serializing_if = "Option::is_none")]
    definition: Option<JsDefinitionLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hover: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsSemanticSignature {
    label: String,
    parameters: Vec<[u32; 2]>,
    declaration: JsDefinitionLocation,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsSignatureHelp {
    signatures: Vec<JsSemanticSignature>,
    active_signature: u32,
    active_parameter: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsCompletionItem {
    label: String,
    kind: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsCompletionResult {
    context: String,
    replace_offset: u32,
    replace_length: u32,
    items: Vec<JsCompletionItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unresolved: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsMetadataField {
    name: String,
    metadata_type: Option<String>,
    apex_type: Option<String>,
    reference_to: Vec<String>,
    relationship_name: Option<String>,
    file: String,
    offset: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsMetadataChildRelationship {
    name: String,
    child_object: String,
    field: String,
    file: String,
    offset: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsMetadataObject {
    name: String,
    file: Option<String>,
    offset: Option<u32>,
    fields: Vec<JsMetadataField>,
    child_relationships: Option<Vec<JsMetadataChildRelationship>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsMetadataSnapshot {
    origin: JsMetadataSnapshotOrigin,
    objects: Vec<JsMetadataObject>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsMetadataSnapshotOrigin {
    file: String,
    org_id: String,
    user_id: String,
    generation: u64,
    captured_at: String,
}

impl From<JsMetadataSnapshot> for MetadataSnapshot {
    fn from(snapshot: JsMetadataSnapshot) -> Self {
        Self {
            origin: MetadataSnapshotOrigin {
                file: snapshot.origin.file,
                org_id: snapshot.origin.org_id,
                user_id: snapshot.origin.user_id,
                generation: snapshot.origin.generation,
                captured_at: snapshot.origin.captured_at,
            },
            objects: snapshot.objects.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<JsMetadataObject> for MetadataObject {
    fn from(object: JsMetadataObject) -> Self {
        Self {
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsReferenceLocation {
    file: String,
    offset: u32,
    length: u32,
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

/// The call holding a position, as core's `CallSyntax`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsCallSyntax {
    is_new: bool,
    name: [u32; 2],
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    type_range: Option<[u32; 2]>,
    open: u32,
    active_parameter: u32,
    is_closed: bool,
}

/// Core's `CompletionSyntax`, every kind's fields in one object.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsCompletionSyntax {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    receiver: Option<[u32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clause: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    object: Option<[u32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relationship_of: Option<[u32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_relationship: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outer_object: Option<[u32; 2]>,
}

/// Core's `PositionSyntax`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsPositionSyntax {
    completion: JsCompletionSyntax,
    #[serde(skip_serializing_if = "Option::is_none")]
    call: Option<JsCallSyntax>,
    is_in_bind: bool,
}

/// Core's `SoqlPlace`, every kind's fields in one object: `kind` says which
/// are set.
#[derive(Serialize)]
struct JsSoqlPlace {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    object: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    segment: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relationship: Option<String>,
}

fn js_soql_place(place: SoqlPlace) -> JsSoqlPlace {
    match place {
        SoqlPlace::Field {
            object,
            path,
            segment,
            parent,
        } => JsSoqlPlace {
            kind: "field",
            object: Some(object),
            path: Some(path),
            segment: Some(segment),
            parent,
            relationship: None,
        },
        SoqlPlace::Object { object } => JsSoqlPlace {
            kind: "object",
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
            kind: "relationship",
            object: None,
            path: None,
            segment: None,
            parent: Some(parent),
            relationship: Some(relationship),
        },
        SoqlPlace::Other => JsSoqlPlace {
            kind: "other",
            object: None,
            path: None,
            segment: None,
            parent: None,
            relationship: None,
        },
    }
}

fn js_range((start, end): (u32, u32)) -> [u32; 2] {
    [start, end]
}

fn js_position_syntax(syntax: PositionSyntax) -> JsPositionSyntax {
    let mut completion = JsCompletionSyntax {
        kind: syntax.completion.kind(),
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
            completion.clause = Some(clause);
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
            syntax_delta: outcome.syntax_delta.map(|delta| JsSyntaxDelta {
                old_range: delta.old_range.into(),
                new_range: delta.new_range.into(),
                old_utf16_range: delta.old_utf16_range.into(),
                new_utf16_range: delta.new_utf16_range.into(),
                full_reparse: delta.full_reparse,
                reparsed_tokens: delta.reparsed_tokens,
            }),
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

    /// The document's text, when it is open.
    #[must_use]
    pub fn text(&self, name: &str) -> Option<String> {
        self.documents.text(name).map(str::to_string)
    }

    /// The document's facts, encoded as a batch of one, when it is open.
    #[must_use]
    pub fn facts(&self, name: &str) -> Option<EncodedFacts> {
        let facts = self.documents.facts(name)?;
        Some(EncodedFacts {
            encoded: batch::encode(std::slice::from_ref(facts)),
        })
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

    /// What completion and signature help need to know at a UTF-16 offset,
    /// as core's `PositionSyntax` in JSON: undefined unless the document is
    /// open at exactly `version`.
    ///
    /// # Panics
    ///
    /// Never: the value holds only numbers, booleans and strings.
    #[wasm_bindgen(js_name = positionSyntax)]
    #[must_use]
    pub fn position_syntax(&self, name: &str, version: i32, offset: u32) -> Option<String> {
        let syntax = self.documents.position_syntax(name, version, offset)?;
        Some(
            serde_json::to_string(&js_position_syntax(syntax)).expect("position syntax serializes"),
        )
    }

    /// What a name at a UTF-16 offset stands for in SOQL, as core's
    /// `SoqlPlace` in JSON: undefined unless the document is open at exactly
    /// `version` and the offset lies in an inline query.
    ///
    /// # Panics
    ///
    /// Never: the value holds only strings and numbers.
    #[wasm_bindgen(js_name = soqlPlace)]
    #[must_use]
    pub fn soql_place(&self, name: &str, version: i32, offset: u32) -> Option<String> {
        let place = self.documents.soql_place(name, version, offset)?;
        Some(serde_json::to_string(&js_soql_place(place)).expect("soql place serializes"))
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

/// Experimental Rust semantic workspace exposed as coarse operations.
#[wasm_bindgen]
pub struct SemanticWorkspace {
    index: WorkspaceIndex,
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeclarationParam {
    name: String,
    #[serde(rename = "type")]
    type_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeclarationMember {
    kind: String,
    name: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    type_name: Option<String>,
    params: Vec<DeclarationParam>,
    modifiers: Vec<String>,
    annotations: Vec<DeclarationAnnotation>,
    offset: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    exposed: Option<DeclarationExposure>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeclarationExposure {
    line: u32,
    column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    doc_text: Option<String>,
}

#[derive(Serialize)]
struct DeclarationAnnotation {
    name: String,
    args: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeclarationType {
    file: String,
    qualified_name: Vec<String>,
    name: String,
    kind: String,
    modifiers: Vec<String>,
    super_types: Vec<String>,
    members: Vec<DeclarationMember>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedImportableMethod {
    module: String,
    owner: ProjectedImportableOwner,
    method: DeclarationMember,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedImportableOwner {
    file: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedResolvedDeclarationType {
    declaration: DeclarationType,
    visibility: String,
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

fn projected_member(member: tatzeroko_core::semantic_db::DeclarationMember) -> DeclarationMember {
    DeclarationMember {
        kind: match member.key.kind {
            MemberKind::Method => "method",
            MemberKind::Constructor => "constructor",
            MemberKind::Field => "field",
            MemberKind::Property => "property",
            MemberKind::EnumValue => "enumValue",
        }
        .to_owned(),
        name: member.name,
        type_name: member.value_type.map(|value| value.written),
        params: member
            .params
            .into_iter()
            .map(|(name, value)| DeclarationParam {
                name,
                type_name: value.written,
            })
            .collect(),
        modifiers: member.modifiers,
        annotations: member
            .annotations
            .into_iter()
            .map(|(name, args)| DeclarationAnnotation { name, args })
            .collect(),
        offset: member.offset,
        exposed: member.exposed.map(|exposed| DeclarationExposure {
            line: exposed.line,
            column: exposed.column,
            doc_text: exposed.doc_text,
        }),
    }
}

fn projected_type(item: tatzeroko_core::semantic_db::DeclarationType) -> DeclarationType {
    DeclarationType {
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
        members: item.members.into_iter().map(projected_member).collect(),
    }
}

fn projected_importable(method: ImportableMethod) -> ProjectedImportableMethod {
    ProjectedImportableMethod {
        module: method.module,
        owner: ProjectedImportableOwner {
            file: method.owner.file,
            name: method.owner.name,
        },
        method: projected_member(method.method),
    }
}

fn projected_resolved(resolved: ResolvedDeclarationType) -> ProjectedResolvedDeclarationType {
    ProjectedResolvedDeclarationType {
        declaration: projected_type(resolved.declaration),
        visibility: match resolved.visibility {
            Visibility::Own => "own",
            Visibility::Declared => "declared",
            Visibility::Undeclared => "undeclared",
        }
        .to_owned(),
    }
}

#[wasm_bindgen]
impl SemanticWorkspace {
    /// Creates an index scoped to one Salesforce project root.
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(root: &str) -> SemanticWorkspace {
        SemanticWorkspace {
            index: WorkspaceIndex::new(WorkspaceLayout {
                projects: vec![ProjectSpec {
                    root: root.to_owned(),
                    ..ProjectSpec::default()
                }],
            }),
        }
    }

    /// Replaces the initially empty project layout with host-scanned data.
    ///
    /// The JSON fields use camelCase and match the native workspace layout
    /// contract. Files should be indexed after setting the layout.
    ///
    /// # Errors
    ///
    /// When the layout JSON is invalid.
    #[wasm_bindgen(js_name = setLayout)]
    pub fn set_layout(&mut self, layout_json: &str) -> Result<(), JsError> {
        let input: WorkspaceLayoutInput = serde_json::from_str(layout_json)
            .map_err(|error| JsError::new(&format!("invalid workspace layout: {error}")))?;
        self.index.set_layout(input.into());
        Ok(())
    }

    /// Returns an ephemeral projection of Apex methods importable by a project.
    ///
    /// # Errors
    ///
    /// When the projection cannot be serialized.
    #[wasm_bindgen(js_name = importableMethods)]
    pub fn importable_methods(&self, project_root: &str) -> Result<String, JsError> {
        serde_json::to_string(
            &self
                .index
                .importable_methods(project_root)
                .into_iter()
                .map(projected_importable)
                .collect::<Vec<_>>(),
        )
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Resolves declaration types as an ephemeral host-facing projection.
    ///
    /// # Errors
    ///
    /// When the projection cannot be serialized.
    #[wasm_bindgen(js_name = resolveDeclarationTypes)]
    pub fn resolve_declaration_types(
        &self,
        path: &str,
        reference: &str,
    ) -> Result<String, JsError> {
        serde_json::to_string(
            &self
                .index
                .resolve_declaration_types(path, reference)
                .into_iter()
                .map(projected_resolved)
                .collect::<Vec<_>>(),
        )
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Replaces or adds one Apex source file.
    ///
    /// # Errors
    ///
    /// When the text is 4 GiB or longer.
    #[wasm_bindgen(js_name = updateFile)]
    pub fn update_file(&mut self, path: &str, text: &str) -> Result<String, JsError> {
        if u32::try_from(text.len()).is_err() {
            return Err(JsError::new("text too long"));
        }
        let report = self.index.update_file(path, text);
        serde_json::to_string(&JsUpdateReport {
            kind: format!("{:?}", report.kind),
            changed_types: report.changed_types.len() as u32,
            invalidated_bodies: report.invalidated_bodies.len() as u32,
            lowering_micros: report.metrics.lowering_micros,
            dependency_prepare_micros: report.metrics.dependency_prepare_micros,
            dependency_prepared_bodies: report.metrics.dependency_prepared_bodies,
            dependency_prepared_edges: report.metrics.dependency_prepared_edges,
            dependency_body_names_micros: report.metrics.dependency_body_names_micros,
            dependency_edge_build_micros: report.metrics.dependency_edge_build_micros,
            dependency_sort_dedup_micros: report.metrics.dependency_sort_dedup_micros,
            dependency_reverse_insert_micros: report.metrics.dependency_reverse_insert_micros,
            dependency_clear_micros: report.metrics.dependency_clear_micros,
            dependency_path_staging_micros: report.metrics.dependency_path_staging_micros,
            dependency_state_insert_micros: report.metrics.dependency_state_insert_micros,
            dependency_count_micros: report.metrics.dependency_count_micros,
            invalidation_micros: report.metrics.invalidation_micros,
            dependency_refresh_micros: report.metrics.dependency_refresh_micros,
            refreshed_bodies: report.metrics.refreshed_bodies as u32,
            unchanged_bodies: report.metrics.unchanged_bodies,
            unchanged_declarations: report.metrics.unchanged_declarations,
            total_bodies: report.metrics.total_bodies,
            total_declarations: report.metrics.total_declarations,
            reused_bodies: report.metrics.reused_bodies,
            lowered_bodies: report.metrics.lowered_bodies,
            delta_micros: report.metrics.delta_micros,
        })
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Applies an experimental parser-provenanced body update.
    ///
    /// # Errors
    ///
    /// When the text or syntax-delta JSON is invalid, or the result cannot be
    /// serialized.
    #[wasm_bindgen(js_name = updateFileWithSyntaxDelta)]
    pub fn update_file_with_syntax_delta(
        &mut self,
        path: &str,
        text: &str,
        delta_json: &str,
    ) -> Result<String, JsError> {
        if u32::try_from(text.len()).is_err() {
            return Err(JsError::new("text too long"));
        }
        let input: JsSyntaxDelta = serde_json::from_str(delta_json)
            .map_err(|error| JsError::new(&format!("invalid syntax delta: {error}")))?;
        let delta = SyntaxDelta {
            old_range: input.old_range.into(),
            new_range: input.new_range.into(),
            old_utf16_range: input.old_utf16_range.into(),
            new_utf16_range: input.new_utf16_range.into(),
            reparsed_tokens: input.reparsed_tokens,
            full_reparse: input.full_reparse,
        };
        let tree = parse_tree(text);
        let utf16 = Utf16Map::new(text);
        let report = self
            .index
            .update_file_with_syntax_delta(path, text, &tree, &utf16, delta);
        serde_json::to_string(&JsUpdateReport {
            kind: format!("{:?}", report.kind),
            changed_types: report.changed_types.len() as u32,
            invalidated_bodies: report.invalidated_bodies.len() as u32,
            lowering_micros: report.metrics.lowering_micros,
            dependency_prepare_micros: report.metrics.dependency_prepare_micros,
            dependency_prepared_bodies: report.metrics.dependency_prepared_bodies,
            dependency_prepared_edges: report.metrics.dependency_prepared_edges,
            dependency_body_names_micros: report.metrics.dependency_body_names_micros,
            dependency_edge_build_micros: report.metrics.dependency_edge_build_micros,
            dependency_sort_dedup_micros: report.metrics.dependency_sort_dedup_micros,
            dependency_reverse_insert_micros: report.metrics.dependency_reverse_insert_micros,
            dependency_clear_micros: report.metrics.dependency_clear_micros,
            dependency_path_staging_micros: report.metrics.dependency_path_staging_micros,
            dependency_state_insert_micros: report.metrics.dependency_state_insert_micros,
            dependency_count_micros: report.metrics.dependency_count_micros,
            invalidation_micros: report.metrics.invalidation_micros,
            dependency_refresh_micros: report.metrics.dependency_refresh_micros,
            refreshed_bodies: report.metrics.refreshed_bodies as u32,
            unchanged_bodies: report.metrics.unchanged_bodies,
            unchanged_declarations: report.metrics.unchanged_declarations,
            total_bodies: report.metrics.total_bodies,
            total_declarations: report.metrics.total_declarations,
            reused_bodies: report.metrics.reused_bodies,
            lowered_bodies: report.metrics.lowered_bodies,
            delta_micros: report.metrics.delta_micros,
        })
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Replaces one Apex source file and returns facts from that same parse.
    ///
    /// # Errors
    ///
    /// When the text is 4 GiB or longer, or the result cannot be serialized.
    #[wasm_bindgen(js_name = updateFileWithFacts)]
    pub fn update_file_with_facts(&mut self, path: &str, text: &str) -> Result<String, JsError> {
        if u32::try_from(text.len()).is_err() {
            return Err(JsError::new("text too long"));
        }
        let (facts, report) = self.index.update_file_with_facts(path, text);
        let has_changed_declarations = report.kind == UpdateKind::SemanticChange;
        serde_json::to_string(&JsUpdatedFacts {
            facts: has_changed_declarations
                .then(|| serde_json::to_value(to_js(&facts)))
                .transpose()
                .map_err(|error| JsError::new(&error.to_string()))?,
            report: JsUpdateReport {
                kind: format!("{:?}", report.kind),
                changed_types: report.changed_types.len() as u32,
                invalidated_bodies: report.invalidated_bodies.len() as u32,
                lowering_micros: report.metrics.lowering_micros,
                dependency_prepare_micros: report.metrics.dependency_prepare_micros,
                dependency_prepared_bodies: report.metrics.dependency_prepared_bodies,
                dependency_prepared_edges: report.metrics.dependency_prepared_edges,
                dependency_body_names_micros: report.metrics.dependency_body_names_micros,
                dependency_edge_build_micros: report.metrics.dependency_edge_build_micros,
                dependency_sort_dedup_micros: report.metrics.dependency_sort_dedup_micros,
                dependency_reverse_insert_micros: report.metrics.dependency_reverse_insert_micros,
                dependency_clear_micros: report.metrics.dependency_clear_micros,
                dependency_path_staging_micros: report.metrics.dependency_path_staging_micros,
                dependency_state_insert_micros: report.metrics.dependency_state_insert_micros,
                dependency_count_micros: report.metrics.dependency_count_micros,
                invalidation_micros: report.metrics.invalidation_micros,
                dependency_refresh_micros: report.metrics.dependency_refresh_micros,
                refreshed_bodies: report.metrics.refreshed_bodies as u32,
                unchanged_bodies: report.metrics.unchanged_bodies,
                unchanged_declarations: report.metrics.unchanged_declarations,
                total_bodies: report.metrics.total_bodies,
                total_declarations: report.metrics.total_declarations,
                reused_bodies: report.metrics.reused_bodies,
                lowered_bodies: report.metrics.lowered_bodies,
                delta_micros: report.metrics.delta_micros,
            },
        })
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Removes a file from the semantic workspace.
    ///
    /// # Errors
    ///
    /// If serializing the update report fails.
    #[wasm_bindgen(js_name = removeFile)]
    pub fn remove_file(&mut self, path: &str) -> Result<String, JsError> {
        let report = self.index.remove_file(path);
        serde_json::to_string(&JsUpdateReport {
            kind: format!("{:?}", report.kind),
            changed_types: report.changed_types.len() as u32,
            invalidated_bodies: report.invalidated_bodies.len() as u32,
            lowering_micros: report.metrics.lowering_micros,
            dependency_prepare_micros: report.metrics.dependency_prepare_micros,
            dependency_prepared_bodies: report.metrics.dependency_prepared_bodies,
            dependency_prepared_edges: report.metrics.dependency_prepared_edges,
            dependency_body_names_micros: report.metrics.dependency_body_names_micros,
            dependency_edge_build_micros: report.metrics.dependency_edge_build_micros,
            dependency_sort_dedup_micros: report.metrics.dependency_sort_dedup_micros,
            dependency_reverse_insert_micros: report.metrics.dependency_reverse_insert_micros,
            dependency_clear_micros: report.metrics.dependency_clear_micros,
            dependency_path_staging_micros: report.metrics.dependency_path_staging_micros,
            dependency_state_insert_micros: report.metrics.dependency_state_insert_micros,
            dependency_count_micros: report.metrics.dependency_count_micros,
            invalidation_micros: report.metrics.invalidation_micros,
            dependency_refresh_micros: report.metrics.dependency_refresh_micros,
            refreshed_bodies: report.metrics.refreshed_bodies as u32,
            unchanged_bodies: report.metrics.unchanged_bodies,
            unchanged_declarations: report.metrics.unchanged_declarations,
            total_bodies: report.metrics.total_bodies,
            total_declarations: report.metrics.total_declarations,
            reused_bodies: report.metrics.reused_bodies,
            lowered_bodies: report.metrics.lowered_bodies,
            delta_micros: report.metrics.delta_micros,
        })
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Returns retained typed dependency graph sizes as serialized JSON.
    ///
    /// # Errors
    ///
    /// If serializing the statistics fails.
    #[wasm_bindgen(js_name = dependencyStats)]
    pub fn dependency_stats(&self) -> Result<String, JsError> {
        let stats = self.index.dependency_stats();
        serde_json::to_string(&JsDependencyStats {
            bodies: stats.bodies as u32,
            edges: stats.edges as u32,
            reverse_entries: stats.reverse_entries as u32,
            memory_bytes: stats.memory_bytes,
            body_name_vectors: stats.body_name_vectors,
            body_name_items: stats.body_name_items,
            body_name_capacity: stats.body_name_capacity,
            body_name_min: stats.body_name_min,
            body_name_max: stats.body_name_max,
            body_dependency_vectors: stats.body_dependency_vectors,
            body_dependency_items: stats.body_dependency_items,
            body_dependency_capacity: stats.body_dependency_capacity,
            body_dependency_min: stats.body_dependency_min,
            body_dependency_max: stats.body_dependency_max,
        })
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Replaces one Salesforce object from host-provided metadata facts.
    ///
    /// # Errors
    ///
    /// When `object` is not valid metadata JSON.
    #[wasm_bindgen(js_name = updateMetadataObject)]
    pub fn update_metadata_object(&mut self, object: &str) -> Result<u32, JsError> {
        let object: JsMetadataObject =
            serde_json::from_str(object).map_err(|error| JsError::new(&error.to_string()))?;
        Ok(self.index.update_metadata_object(object.into()).len() as u32)
    }

    /// Removes one host-provided Salesforce object.
    #[wasm_bindgen(js_name = removeMetadataObject)]
    pub fn remove_metadata_object(&mut self, name: &str) -> u32 {
        self.index.remove_metadata_object(name).len() as u32
    }

    /// Atomically replaces one project's metadata snapshot.
    ///
    /// # Errors
    ///
    /// Returns an error when the snapshot JSON is invalid.
    #[wasm_bindgen(js_name = replaceMetadataSnapshot)]
    pub fn replace_metadata_snapshot(
        &mut self,
        project_root: &str,
        snapshot: &str,
    ) -> Result<u32, JsError> {
        let snapshot: JsMetadataSnapshot =
            serde_json::from_str(snapshot).map_err(|error| JsError::new(&error.to_string()))?;
        Ok(self
            .index
            .replace_metadata_snapshot(project_root, snapshot.into())
            .len() as u32)
    }

    /// Removes one project's metadata snapshot.
    #[wasm_bindgen(js_name = removeMetadataSnapshot)]
    pub fn remove_metadata_snapshot(&mut self, project_root: &str) -> u32 {
        self.index.remove_metadata_snapshot(project_root).len() as u32
    }

    /// Infers an expression type at a UTF-16 offset, when known.
    #[wasm_bindgen(js_name = inferExpressionType)]
    #[must_use]
    pub fn infer_expression_type(&self, path: &str, offset: u32) -> Option<String> {
        self.index
            .infer_expression_type_at(path, offset)
            .map(|value_type| value_type.written)
    }

    /// Approximate bytes retained by indexed Rust-owned collections.
    #[wasm_bindgen(js_name = estimatedOwnedCapacityBytes)]
    #[must_use]
    // Exact below 2^53 bytes.
    #[allow(clippy::cast_precision_loss)]
    pub fn estimated_owned_capacity_bytes(&self) -> f64 {
        self.index.estimated_owned_capacity_bytes() as f64
    }

    /// Retained Rust-owned capacity attributed by semantic subsystem.
    #[wasm_bindgen(js_name = estimatedOwnedCapacityBreakdown)]
    #[must_use]
    ///
    /// # Panics
    ///
    /// Panics only if the fixed memory-breakdown shape cannot be serialized.
    pub fn estimated_owned_capacity_breakdown(&self) -> String {
        serde_json::to_string(&JsWorkspaceMemoryBreakdown::from(
            self.index.estimated_owned_capacity_breakdown(),
        ))
        .expect("memory breakdown serializes")
    }

    /// Resolves source signature help as serialized JSON.
    ///
    /// # Errors
    ///
    /// If serializing the result fails.
    #[wasm_bindgen(js_name = signatureHelp)]
    pub fn signature_help(
        &self,
        path: &str,
        text: &str,
        offset: u32,
    ) -> Result<Option<String>, JsError> {
        let Some(help) = self.index.signature_help_at(path, text, offset) else {
            return Ok(None);
        };
        let help = JsSignatureHelp {
            signatures: help
                .signatures
                .into_iter()
                .map(|signature| JsSemanticSignature {
                    label: signature.label,
                    parameters: signature
                        .parameters
                        .into_iter()
                        .map(|(start, end)| [start, end])
                        .collect(),
                    declaration: JsDefinitionLocation {
                        file: signature.declaration.file,
                        offset: signature.declaration.offset,
                    },
                })
                .collect(),
            active_signature: help.active_signature,
            active_parameter: help.active_parameter,
        };
        serde_json::to_string(&help)
            .map(Some)
            .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Indexes the initial source set without per-file invalidation work.
    ///
    /// # Errors
    ///
    /// When the JSON is invalid or a source text is 4 GiB or longer.
    #[wasm_bindgen(js_name = indexFiles)]
    pub fn index_files(&mut self, files_json: &str) -> Result<String, JsError> {
        let files: Vec<JsSourceFile> = serde_json::from_str(files_json)
            .map_err(|error| JsError::new(&format!("invalid source files: {error}")))?;
        if files
            .iter()
            .any(|file| u32::try_from(file.text.len()).is_err())
        {
            return Err(JsError::new("text too long"));
        }
        let indexed = self.index.index_files(
            files
                .iter()
                .map(|file| (file.path.as_str(), file.text.as_str())),
        );
        let indexed: Result<Vec<JsIndexedFactsOwned>, serde_json::Error> = indexed
            .into_iter()
            .map(|(path, facts)| {
                Ok(JsIndexedFactsOwned {
                    path,
                    facts: serde_json::to_value(to_js(&facts))?,
                })
            })
            .collect();
        serde_json::to_string(&indexed?).map_err(|error| JsError::new(&error.to_string()))
    }

    /// Finds completion items at an inline SOQL or source-member position.
    ///
    /// # Errors
    ///
    /// If serializing the result fails.
    #[wasm_bindgen(js_name = completionAt)]
    pub fn completion_at(
        &self,
        path: &str,
        text: &str,
        offset: u32,
    ) -> Result<Option<String>, JsError> {
        let Some(result) = self.index.completion_at(path, text, offset) else {
            return Ok(None);
        };
        let result = JsCompletionResult {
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
        };
        serde_json::to_string(&result)
            .map(Some)
            .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Finds source-symbol hover at a uniquely resolved name as serialized JSON.
    ///
    /// # Errors
    ///
    /// If serializing the hover fails.
    #[wasm_bindgen(js_name = sourceHoverAt)]
    pub fn source_hover_at(&self, path: &str, offset: u32) -> Result<Option<String>, JsError> {
        let Some(hover) = self.index.source_hover_at(path, offset) else {
            return Ok(None);
        };
        serde_json::to_string(&JsSourceHover {
            definition: JsDefinitionLocation {
                file: hover.definition.file,
                offset: hover.definition.offset,
            },
            contents: hover.contents,
        })
        .map(Some)
        .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Finds a unique source definition at a UTF-16 offset as serialized JSON.
    ///
    /// # Errors
    ///
    /// If serializing the definition location fails.
    #[wasm_bindgen(js_name = definitionAt)]
    pub fn definition_at(&self, path: &str, offset: u32) -> Result<Option<String>, JsError> {
        let Some(location) = self.index.definition_at(path, offset) else {
            return Ok(None);
        };
        let value = JsDefinitionLocation {
            file: location.file,
            offset: location.offset,
        };
        serde_json::to_string(&value)
            .map(Some)
            .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Finds references to a uniquely resolved name as serialized JSON.
    ///
    /// # Errors
    ///
    /// If serializing the reference locations fails.
    #[wasm_bindgen(js_name = referencesAt)]
    pub fn references_at(
        &self,
        path: &str,
        offset: u32,
        include_declaration: bool,
    ) -> Result<Option<String>, JsError> {
        let Some(references) = self.index.references_at(path, offset, include_declaration) else {
            return Ok(None);
        };
        let references: Vec<_> = references
            .into_iter()
            .map(|reference| JsReferenceLocation {
                file: reference.file,
                offset: reference.offset,
                length: reference.length,
            })
            .collect();
        serde_json::to_string(&references)
            .map(Some)
            .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Resolves a parsed SOQL place against the shared host-fed metadata index.
    ///
    /// # Errors
    ///
    /// When the place JSON is invalid or its resolution cannot be serialized.
    #[wasm_bindgen(js_name = resolveSoqlPlace)]
    pub fn resolve_soql_place(&self, place: &str) -> Result<Option<String>, JsError> {
        let place: JsSoqlPlaceInput =
            serde_json::from_str(place).map_err(|error| JsError::new(&error.to_string()))?;
        let Some(place) = core_soql_place(place) else {
            return Ok(None);
        };
        let Some(answer) = self.index.resolve_soql_place(&place) else {
            return Ok(None);
        };
        let value = JsSoqlResolution {
            definition: answer.definition.map(|location| JsDefinitionLocation {
                file: location.file,
                offset: location.offset,
            }),
            hover: answer.hover,
        };
        serde_json::to_string(&value)
            .map(Some)
            .map_err(|error| JsError::new(&error.to_string()))
    }

    /// Resolves a parsed SOQL place using the requesting source file's project.
    ///
    /// # Errors
    ///
    /// Returns an error when the SOQL place JSON or response JSON is invalid.
    #[wasm_bindgen(js_name = resolveSoqlPlaceAt)]
    pub fn resolve_soql_place_at(
        &self,
        file: &str,
        place: &str,
    ) -> Result<Option<String>, JsError> {
        let place: JsSoqlPlaceInput =
            serde_json::from_str(place).map_err(|error| JsError::new(&error.to_string()))?;
        let Some(place) = core_soql_place(place) else {
            return Ok(None);
        };
        let Some(answer) = self.index.resolve_soql_place_at(file, &place) else {
            return Ok(None);
        };
        serde_json::to_string(&JsSoqlResolution {
            definition: answer.definition.map(|location| JsDefinitionLocation {
                file: location.file,
                offset: location.offset,
            }),
            hover: answer.hover,
        })
        .map(Some)
        .map_err(|error| JsError::new(&error.to_string()))
    }
}
