//! Incremental workspace declarations, visibility and initial type resolution.

use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::size_of;
use std::sync::Arc;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

use rustc_hash::FxBuildHasher;

use crate::facts::Facts;
use crate::positions::soql::SoqlPlace;
use crate::semantic::{
    BodyHir, BodyKey, BodyLocalKind, BodyNameUseKind, BodyOperation, BodyPositions,
    DeclarationPositions, FileItems, LoweredBodies, LoweredDeclarations, LoweredFile, MemberItem,
    MemberKey, MemberKind, TypeItem, TypeKey, TypeKind, TypeRef, TypeReferencePosition,
    changed_bodies, lower_bodies_with_syntax_delta, lower_declarations_from_tree, lower_file,
    lower_file_with_facts, rebase_declaration_positions, reuse_bodies_for_declaration_delta,
};
use crate::syntax::Utf16Map;
use crate::syntax::incremental::SyntaxDelta;
use crate::syntax::kinds::SyntaxKind::{self, IDENT};
use crate::syntax::tree::Tree;

mod completion;
mod inference;
mod metadata;
mod platform;
mod signatures;

pub use completion::{CompletionItem, CompletionResult};
pub use metadata::{
    ChildRelationship, MetadataChildRelationship, MetadataField, MetadataObject, MetadataSnapshot,
    MetadataSnapshotOrigin,
};
use metadata::{MetadataIndex, MetadataSnapshotState};
pub use signatures::{SemanticSignature, SignatureHelp};

/// Workspace-local interned name identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct NameId(usize);

/// Workspace-local declaration identity, stable while its database lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TypeId(usize);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct MemberId(usize);

/// How an indexed source unit sees a candidate declaration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Visibility {
    /// Same package unit, or unpackaged code in its project.
    Own,
    /// Reachable through a declared dependency.
    Declared,
    /// Present in the workspace but not declared as a dependency.
    Undeclared,
}

/// A dependency named by package name, package ID or version ID.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DependencySpec {
    /// Package name (case-sensitive, as written by Salesforce).
    pub name: String,
    /// Optional 0Ho package ID.
    pub package_id: Option<String>,
    /// Optional 04t package-version ID.
    pub version_id: Option<String>,
}

impl DependencySpec {
    /// Dependency by package name.
    #[must_use]
    pub fn name(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ..Self::default()
        }
    }
}

/// One package directory in a project's source layout.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PackageUnit {
    /// Directory root; files below it belong to this unit.
    pub root: String,
    /// Package name, absent for unpackaged metadata source.
    pub package_name: Option<String>,
    /// Declared package dependencies.
    pub dependencies: Vec<DependencySpec>,
    /// Follow dependencies of dependencies, matching calculateTransitiveDependencies.
    pub transitive_dependencies: bool,
    /// Package IDs assigned to this source package.
    pub package_ids: Vec<String>,
    /// Version IDs that identify this source package.
    pub version_ids: Vec<String>,
}

/// Salesforce project ownership and namespace.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ProjectSpec {
    /// Project root.
    pub root: String,
    /// Project namespace, empty when absent.
    pub namespace: String,
    /// Package directories.
    pub units: Vec<PackageUnit>,
}

/// Project layout supplied by the host; the semantic core does not read files.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkspaceLayout {
    /// Projects in the host workspace.
    pub projects: Vec<ProjectSpec>,
}

/// A type candidate and how the requesting file sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeResolution {
    /// Interned declaration identity.
    pub id: TypeId,
    /// Position-free semantic key.
    pub key: TypeKey,
    /// Project/package visibility rank.
    pub visibility: Visibility,
}

/// A disposable declaration projection for host-side typing emission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclarationType {
    /// Stable source identity.
    pub key: TypeKey,
    /// Original type spelling.
    pub name: String,
    /// Declaration category.
    pub kind: TypeKind,
    /// Declaration modifiers.
    pub modifiers: Vec<String>,
    /// Supertypes as written.
    pub super_types: Vec<TypeRef>,
    /// Members in source order.
    pub members: Vec<DeclarationMember>,
}

/// A declaration member with its source name offset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclarationMember {
    /// Stable semantic member identity.
    pub key: MemberKey,
    /// Original spelling of the declaration name.
    pub name: String,
    /// Declared result or field type.
    pub value_type: Option<TypeRef>,
    /// Parameters in declaration order.
    pub params: Vec<(String, TypeRef)>,
    /// Modifiers as extracted by the facts reader.
    pub modifiers: Vec<String>,
    /// Annotation names and arguments in source order.
    pub annotations: Vec<(String, String)>,
    /// UTF-16 offset of the declaration name.
    pub offset: u32,
    /// Source metadata for an `@AuraEnabled` member.
    pub exposed: Option<DeclarationExposure>,
}

/// Source metadata for an exposed declaration member.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclarationExposure {
    /// Zero-based source line.
    pub line: u32,
    /// Zero-based UTF-16 column.
    pub column: u32,
    /// The preceding JSDoc-style block comment.
    pub doc_text: Option<String>,
}

/// One Apex method exposed to a project's generated import modules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportableMethod {
    /// Generated module name.
    pub module: String,
    /// The declaring type identity needed by generated imports.
    pub owner: ImportableOwner,
    /// The exposed method signature.
    pub method: DeclarationMember,
}

/// The compact owner projection used by importable method generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportableOwner {
    /// Source file containing the declaring type.
    pub file: String,
    /// Declaring type name.
    pub name: String,
}

/// A projected type and the visibility through which the caller sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDeclarationType {
    /// The resolved declaration.
    pub declaration: DeclarationType,
    /// Visibility from the requesting file.
    pub visibility: Visibility,
}

/// A member found on a type or one of its resolvable ancestors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberResolution {
    /// Type that declares this member.
    pub owner: TypeKey,
    /// Position-free declaration signature.
    pub member: MemberItem,
}

/// A local binding selected for a body name question.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalResolution {
    /// Declaring body type.
    pub owner: TypeKey,
    /// Scope that owns the binding.
    pub scope: u32,
    /// Index in that scope's local list.
    pub index: u32,
    /// Binding name.
    pub name: String,
    /// Parameter or local variable.
    pub kind: BodyLocalKind,
}

/// Initial symbol categories returned for a body name question.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BodyNameResolution {
    /// A visible parameter or local.
    Local(LocalResolution),
    /// Members with this name, including inherited overloads.
    Members(Vec<MemberResolution>),
    /// Source types visible from the body owner.
    Types(Vec<TypeResolution>),
    /// No source declaration was established.
    Unresolved,
}

/// A source definition location in UTF-16 code units.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefinitionLocation {
    /// Normalized source path.
    pub file: String,
    /// UTF-16 offset of the declaration name.
    pub offset: u32,
}

/// Source symbol hover backed by the indexed declaration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceHover {
    /// Declaration selected by the resolver.
    pub definition: DefinitionLocation,
    /// Conservative display text for the declaration.
    pub contents: String,
}

/// Metadata-backed answer for one SOQL object, relationship or field place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SoqlResolution {
    /// Metadata definition, absent when metadata has no source location.
    pub definition: Option<DefinitionLocation>,
    /// Human-readable hover text when this place is supported.
    pub hover: Option<String>,
}

/// A source reference span in UTF-16 code units.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ReferenceLocation {
    /// Normalized source path.
    pub file: String,
    /// UTF-16 start offset of the identifier.
    pub offset: u32,
    /// Identifier width in UTF-16 code units.
    pub length: u32,
}

/// Breadth-first ancestor types and unresolved written supertype names.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AncestorResolution {
    /// Resolvable ancestors, nearest first and classes before interfaces at a level.
    pub types: Vec<TypeKey>,
    /// Whether every written supertype had exactly one source declaration.
    pub complete: bool,
    /// Names that were unresolved or ambiguous.
    pub unresolved: Vec<String>,
}

/// Kind of change made by [`WorkspaceIndex::update_file`] or `remove_file`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UpdateKind {
    /// Neither semantic values nor positions changed.
    #[default]
    Unchanged,
    /// Only source positions changed.
    PositionsOnly,
    /// Declarations or bodies changed.
    SemanticChange,
    /// An indexed file was removed.
    Removed,
}

/// Effects of replacing or removing one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpdateReport {
    /// Whether source declarations/bodies or only positions changed.
    pub kind: UpdateKind,
    /// Type identities whose declaration signature was added, removed or changed.
    pub changed_types: Vec<TypeKey>,
    /// Bodies that require recomputation, including consumers of changed names.
    pub invalidated_bodies: Vec<BodyKey>,
    /// Measured work phases for this replacement.
    pub metrics: UpdateMetrics,
}

/// Phase timings and work counts for one incremental replacement.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UpdateMetrics {
    /// Parsing and lowering time, including facts extraction.
    pub lowering_micros: u64,
    /// Dependency graph preparation time.
    pub dependency_prepare_micros: u64,
    /// Bodies visited while preparing conservative dependency edges.
    pub dependency_prepared_bodies: usize,
    /// Conservative dependency edges installed during preparation.
    pub dependency_prepared_edges: usize,
    /// Time spent taking and restoring per-file body-name maps.
    pub dependency_body_names_micros: u64,
    /// Time spent constructing conservative dependency edges.
    pub dependency_edge_build_micros: u64,
    /// Time spent sorting and deduplicating per-body edges.
    pub dependency_sort_dedup_micros: u64,
    /// Time spent inserting reverse dependency postings.
    pub dependency_reverse_insert_micros: u64,
    /// Time spent clearing prior dependency storage.
    pub dependency_clear_micros: u64,
    /// Time spent collecting file paths for preparation.
    pub dependency_path_staging_micros: u64,
    /// Time spent storing forward edges per body.
    pub dependency_state_insert_micros: u64,
    /// Time spent counting prepared bodies and edges.
    pub dependency_count_micros: u64,
    /// Changed-name and invalidation traversal time.
    pub invalidation_micros: u64,
    /// Dependency edge refresh time.
    pub dependency_refresh_micros: u64,
    /// Bodies in the refresh set.
    pub refreshed_bodies: usize,
    /// Position-independent bodies equal to their prior version.
    pub unchanged_bodies: usize,
    /// Position-independent declarations equal to their prior version.
    pub unchanged_declarations: usize,
    /// Total executable bodies in the replacement.
    pub total_bodies: usize,
    /// Total declarations in the replacement.
    pub total_declarations: usize,
    /// Bodies reused by a syntax-delta update without re-lowering.
    pub reused_bodies: usize,
    /// Bodies lowered by the syntax-delta update.
    pub lowered_bodies: usize,
    /// Time spent selecting and applying syntax-delta reuse.
    pub delta_micros: u64,
}

#[cfg(not(target_arch = "wasm32"))]
struct PhaseTimer(Instant);

#[cfg(target_arch = "wasm32")]
struct PhaseTimer;

impl PhaseTimer {
    #[cfg(not(target_arch = "wasm32"))]
    fn start() -> Self {
        Self(Instant::now())
    }

    #[cfg(target_arch = "wasm32")]
    fn start() -> Self {
        Self
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn micros(&self) -> u64 {
        self.0.elapsed().as_micros() as u64
    }

    #[cfg(target_arch = "wasm32")]
    fn micros(&self) -> u64 {
        0
    }
}

/// Retained dependency graph sizes used to judge incremental overhead.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DependencyStats {
    /// Indexed executable bodies.
    pub bodies: usize,
    /// Forward body-to-identity edges.
    pub edges: usize,
    /// Reverse identity-to-body entries.
    pub reverse_entries: usize,
    /// Estimated retained capacity for the graph.
    pub memory_bytes: usize,
    /// Number of retained body-name vectors.
    pub body_name_vectors: usize,
    /// Total entries in retained body-name vectors.
    pub body_name_items: usize,
    /// Retained capacity of body-name vectors.
    pub body_name_capacity: usize,
    /// Smallest retained body-name vector length.
    pub body_name_min: usize,
    /// Largest retained body-name vector length.
    pub body_name_max: usize,
    /// Number of retained body-dependency vectors.
    pub body_dependency_vectors: usize,
    /// Total entries in retained body-dependency vectors.
    pub body_dependency_items: usize,
    /// Retained capacity of body-dependency vectors.
    pub body_dependency_capacity: usize,
    /// Smallest retained body-dependency vector length.
    pub body_dependency_min: usize,
    /// Largest retained body-dependency vector length.
    pub body_dependency_max: usize,
}

#[derive(Debug, Default)]
struct NameInterner {
    ids: HashMap<String, NameId>,
    names: Vec<String>,
}

impl NameInterner {
    fn intern(&mut self, name: &str) -> NameId {
        let normalized = name.to_ascii_lowercase();
        if let Some(&id) = self.ids.get(&normalized) {
            return id;
        }
        let id = NameId(self.names.len());
        self.names.push(normalized.clone());
        self.ids.insert(normalized, id);
        id
    }

    fn lookup(&self, name: &str) -> Option<NameId> {
        self.ids.get(&name.to_ascii_lowercase()).copied()
    }
}

#[derive(Debug)]
struct IndexedType {
    file: String,
    name: NameId,
    item: TypeItem,
}

#[derive(Debug, Default)]
struct FileState {
    types: Vec<TypeId>,
    declaration_positions: DeclarationPositions,
    bodies: LoweredBodies,
    body_names: HashMap<BodyId, Vec<NameId>>,
    body_dependencies: HashMap<BodyId, Vec<DependencyKey>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct BodyId(usize);

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum DependencyKey {
    Name(NameId),
    Type(TypeId),
    Member(MemberId),
    Metadata(NameId),
}

type DependencySet = HashSet<BodyId, FxBuildHasher>;
type DependencyMap = HashMap<DependencyKey, DependencySet, FxBuildHasher>;

/// Estimated retained container and string capacities by workspace subsystem.
///
/// This excludes allocator metadata, hash-table control bytes and process
/// memory. Syntax trees are temporary during lowering, and query results are
/// returned to callers rather than cached by the index.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WorkspaceMemoryBreakdown {
    /// Bytes retained for syntax trees (zero; trees are dropped after lowering).
    pub retained_syntax_tree_bytes: usize,
    /// HIR maps, operations, names, scopes, locals and token spellings.
    pub body_hir_bytes: usize,
    /// Interned normalized strings and their hash-map keys.
    pub interned_name_bytes: usize,
    /// Type/member/body identities and their owned key data.
    pub semantic_identity_bytes: usize,
    /// File/type/name/dependency maps and reverse-dependency sets.
    pub index_bytes: usize,
    /// Declaration and body source-position maps and offset arrays.
    pub source_position_bytes: usize,
    /// Host-fed Salesforce objects, fields and relationships.
    pub metadata_bytes: usize,
    /// Forward and reverse typed dependency edges.
    pub dependency_bytes: usize,
    /// Retained semantic query caches (zero; none are currently stored).
    pub cached_result_bytes: usize,
    /// Sum of the owned-capacity estimates above.
    pub total_bytes: usize,
}

/// Incrementally maintained source declarations and a conservative name index.
///
/// This first workspace engine owns normalized file inputs, interned names,
/// declaration IDs, project visibility and name-to-body reverse dependencies.
/// It answers type-name lookup only; it is not yet an Apex member resolver.
#[derive(Debug, Default)]
pub struct WorkspaceIndex {
    layout: WorkspaceLayout,
    names: NameInterner,
    type_ids: HashMap<TypeKey, TypeId>,
    member_ids: HashMap<MemberKey, MemberId>,
    types: Vec<Option<IndexedType>>,
    by_name: HashMap<NameId, Vec<TypeId>>,
    files: HashMap<String, FileState>,
    body_ids: HashMap<Arc<BodyKey>, BodyId>,
    body_keys: Vec<Arc<BodyKey>>,
    dependencies: DependencyMap,
    dependency_state: DependencyState,
    metadata: MetadataIndex,
    metadata_snapshots: HashMap<String, MetadataSnapshotState>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum DependencyState {
    #[default]
    Deferred,
    Partial,
    Ready,
    Complete,
    LayoutDirty,
}

impl WorkspaceIndex {
    fn declaration_member(&self, member: &MemberItem) -> DeclarationMember {
        let offset = self
            .files
            .get(&member.key.owner.file)
            .and_then(|file| file.declaration_positions.members.get(&member.key))
            .copied()
            .unwrap_or_default();
        let exposed = self
            .files
            .get(&member.key.owner.file)
            .and_then(|file| file.declaration_positions.exposed_members.get(&member.key))
            .map(|member| DeclarationExposure {
                line: member.line,
                column: member.column,
                doc_text: member.doc_text.clone(),
            });
        DeclarationMember {
            key: member.key.clone(),
            name: member.name.clone(),
            value_type: member.value_type.clone(),
            params: member.params.clone(),
            modifiers: member.modifiers.clone(),
            annotations: member.annotations.clone(),
            offset,
            exposed,
        }
    }

    fn declaration_type(&self, item: &TypeItem) -> DeclarationType {
        DeclarationType {
            key: item.key.clone(),
            name: item.name.clone(),
            kind: item.kind,
            modifiers: item.modifiers.clone(),
            super_types: item.super_types.clone(),
            members: item
                .members
                .iter()
                .map(|member| self.declaration_member(member))
                .collect(),
        }
    }

    /// Creates an empty index over an explicit project layout.
    #[must_use]
    pub fn new(layout: WorkspaceLayout) -> Self {
        Self {
            layout: normalize_layout(layout),
            ..Self::default()
        }
    }

    /// Builds an index from a set of `(path, text)` pairs.
    #[must_use]
    pub fn from_files<'a>(
        layout: WorkspaceLayout,
        files: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Self {
        let mut index = Self::new(layout);
        let _ = index.index_files(files);
        index.complete_dependencies();
        index
    }

    /// Indexes an initially empty workspace in one semantic pass.
    ///
    /// Initial files do not need invalidation reports. Storing declarations
    /// and bodies before resolving dependencies avoids repeating the
    /// name/type-dependent work once per file and permits source-read batches.
    /// Once dependencies are ready, this preserves the ordinary incremental
    /// update contract.
    pub fn index_files<'a>(
        &mut self,
        files: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Vec<(String, Facts)> {
        let files: Vec<_> = files
            .into_iter()
            .map(|(path, text)| (normalize_path(path), text))
            .collect();
        let mut indexed_facts = Vec::new();
        if matches!(
            self.dependency_state,
            DependencyState::Ready | DependencyState::Partial | DependencyState::Complete
        ) {
            for (path, text) in files {
                let (facts, lowered) = lower_file_with_facts(&path, text);
                indexed_facts.push((path.clone(), facts));
                self.replace_file(&path, Some(lowered));
            }
            return indexed_facts;
        }

        #[cfg(feature = "parallel")]
        let lowered_files: Vec<_> = {
            use rayon::prelude::*;

            files
                .par_iter()
                .map(|(path, text)| {
                    let (facts, lowered) = lower_file_with_facts(path, text);
                    (path.clone(), facts, lowered)
                })
                .collect()
        };
        #[cfg(not(feature = "parallel"))]
        let lowered_files: Vec<_> = files
            .into_iter()
            .map(|(path, text)| {
                let (facts, lowered) = lower_file_with_facts(&path, text);
                (path, facts, lowered)
            })
            .collect();

        for (path, facts, lowered) in lowered_files {
            indexed_facts.push((path.clone(), facts));
            if let Some(old) = self.files.remove(&path) {
                self.remove_file_state(&old);
            }
            self.store_file(&path, lowered);
        }
        indexed_facts
    }

    /// Replaces or adds a source file and reports semantic invalidation.
    pub fn update_file(&mut self, path: &str, text: &str) -> UpdateReport {
        let path = normalize_path(path);
        let started = PhaseTimer::start();
        let lowered = lower_file(&path, text);
        let lowering_micros = started.micros();
        let mut report = self.replace_file(&path, Some(lowered));
        report.metrics.lowering_micros = lowering_micros;
        report
    }

    /// Replaces a source file and returns its parser facts with the same parse
    /// used for the semantic update.
    pub fn update_file_with_facts(&mut self, path: &str, text: &str) -> (Facts, UpdateReport) {
        let path = normalize_path(path);
        let started = PhaseTimer::start();
        let (facts, lowered) = lower_file_with_facts(&path, text);
        let lowering_micros = started.micros();
        let mut report = self.replace_file(&path, Some(lowered));
        report.metrics.lowering_micros = lowering_micros;
        (facts, report)
    }

    /// Applies a parser-provenanced ordinary body edit without rediscovering
    /// or re-lowering unrelated bodies. Any uncertain edit falls back to the
    /// ordinary full replacement path.
    pub fn update_file_with_syntax_delta(
        &mut self,
        path: &str,
        text: &str,
        tree: &Tree,
        utf16: &Utf16Map,
        delta: SyntaxDelta,
    ) -> UpdateReport {
        let path = normalize_path(path);
        let delta_started = PhaseTimer::start();
        let previous_items = self.file_items_for_path(&path);
        let previous_bodies = self.files.get(&path).map(|state| state.bodies.clone());
        let Some(previous_bodies) = previous_bodies else {
            return self.update_file(&path, text);
        };
        let Some(previous_items) = previous_items else {
            return self.update_file(&path, text);
        };
        let Some(previous_positions) = self
            .files
            .get(&path)
            .map(|state| state.declaration_positions.clone())
        else {
            return self.update_file(&path, text);
        };
        let body_edit = !delta.full_reparse
            && previous_bodies.positions.values().any(|positions| {
                delta.old_utf16_range.0 <= positions.range.1
                    && positions.range.0 <= delta.old_utf16_range.1
            });
        let width_changed = delta.old_utf16_range.1 - delta.old_utf16_range.0
            != delta.new_utf16_range.1 - delta.new_utf16_range.0
            || delta.old_range.1 - delta.old_range.0 != delta.new_range.1 - delta.new_range.0;
        let declarations = if !body_edit {
            let (_facts, declarations) = lower_declarations_from_tree(&path, text, tree, utf16);
            declarations
        } else if width_changed {
            rebase_declaration_positions(text, utf16, &previous_positions, delta).map_or_else(
                || {
                    let (_facts, declarations) =
                        lower_declarations_from_tree(&path, text, tree, utf16);
                    declarations
                },
                |positions| LoweredDeclarations {
                    items: previous_items.clone(),
                    positions,
                },
            )
        } else {
            LoweredDeclarations {
                items: previous_items.clone(),
                positions: previous_positions,
            }
        };
        let Some((bodies, reused_without_lowering)) = lower_bodies_with_syntax_delta(
            text,
            tree,
            utf16,
            &declarations,
            &previous_items,
            &previous_bodies,
            delta,
        )
        .map(|bodies| (bodies, false))
        .or_else(|| {
            reuse_bodies_for_declaration_delta(
                tree,
                utf16,
                &declarations,
                &previous_items,
                &previous_bodies,
                delta,
            )
            .map(|bodies| (bodies, true))
        }) else {
            return self.update_file(&path, text);
        };
        let reused_bodies = if reused_without_lowering {
            bodies.bodies.len()
        } else {
            bodies.bodies.len().saturating_sub(1)
        };
        let lowered_bodies = usize::from(!reused_without_lowering);
        let mut report = self.replace_file(
            &path,
            Some(LoweredFile {
                declarations,
                bodies,
            }),
        );
        report.metrics.delta_micros = delta_started.micros();
        report.metrics.reused_bodies = reused_bodies;
        report.metrics.lowered_bodies = lowered_bodies;
        report.metrics.lowering_micros = report.metrics.delta_micros;
        report
    }

    /// Removes a source file and invalidates bodies that depended on its names.
    pub fn remove_file(&mut self, path: &str) -> UpdateReport {
        let path = normalize_path(path);
        self.replace_file(&path, None)
    }

    /// Replaces one host-fed Salesforce object and returns bodies mentioning
    /// its object, field or relationship names.
    pub fn update_metadata_object(&mut self, object: MetadataObject) -> Vec<BodyKey> {
        self.prepare_name_dependencies();
        let object_name = object.name.clone();
        let previous = self.metadata.update(object.clone());
        let current = self.metadata.object(&object_name);
        let mut invalidated = HashSet::new();
        for changed in previous.iter().chain(current) {
            self.invalidate_metadata_names(changed, &mut invalidated, None);
        }
        let mut snapshot_changes = Vec::new();
        for snapshot in self.metadata_snapshots.values_mut() {
            if let Some(previous) = snapshot.index.merge_object(&object) {
                snapshot_changes.push(previous);
                if let Some(current) = snapshot.index.object(&object_name) {
                    snapshot_changes.push(current.clone());
                }
            }
        }
        for changed in &snapshot_changes {
            self.invalidate_metadata_names(changed, &mut invalidated, None);
        }
        let mut keys: Vec<_> = invalidated.into_iter().collect();
        sort_body_keys(&mut keys);
        keys.dedup();
        keys
    }

    /// Atomically replaces the metadata view for one project root.
    pub fn replace_metadata_snapshot(
        &mut self,
        project_root: &str,
        snapshot: MetadataSnapshot,
    ) -> Vec<BodyKey> {
        self.prepare_name_dependencies();
        let root = normalize_path(project_root);
        let next = snapshot.into_state();
        let previous = self.metadata_snapshots.insert(root.clone(), next);
        if let Some(snapshot) = self.metadata_snapshots.get_mut(&root) {
            for object in self.metadata.objects() {
                snapshot.index.merge_object(object);
            }
        }
        let mut invalidated = HashSet::new();
        for index in previous.iter().chain(self.metadata_snapshots.get(&root)) {
            for object in index.index.objects() {
                self.invalidate_metadata_names(object, &mut invalidated, Some(&root));
            }
        }
        let mut keys: Vec<_> = invalidated.into_iter().collect();
        sort_body_keys(&mut keys);
        keys.dedup();
        keys
    }

    /// Removes the metadata view for one project root.
    pub fn remove_metadata_snapshot(&mut self, project_root: &str) -> Vec<BodyKey> {
        self.prepare_name_dependencies();
        let root = normalize_path(project_root);
        let Some(previous) = self.metadata_snapshots.remove(&root) else {
            return Vec::new();
        };
        let mut invalidated = HashSet::new();
        for object in previous.index.objects() {
            self.invalidate_metadata_names(object, &mut invalidated, Some(&root));
        }
        let mut keys: Vec<_> = invalidated.into_iter().collect();
        sort_body_keys(&mut keys);
        keys.dedup();
        keys
    }

    /// Returns the provenance of the snapshot visible to a source file.
    #[must_use]
    pub fn metadata_snapshot_origin(&self, file: &str) -> Option<&MetadataSnapshotOrigin> {
        let file = normalize_path(file);
        self.layout
            .projects
            .iter()
            .filter(|project| is_inside(&file, &project.root))
            .max_by_key(|project| project.root.len())
            .and_then(|project| self.metadata_snapshots.get(&project.root))
            .map(|snapshot| &snapshot.origin)
    }

    /// Removes one host-fed Salesforce object and returns bodies mentioning
    /// its object, field or relationship names.
    pub fn remove_metadata_object(&mut self, name: &str) -> Vec<BodyKey> {
        self.prepare_name_dependencies();
        let Some(removed) = self.metadata.remove(name) else {
            return Vec::new();
        };
        let mut invalidated = HashSet::new();
        self.invalidate_metadata_names(&removed, &mut invalidated, None);
        let mut keys: Vec<_> = invalidated.into_iter().collect();
        sort_body_keys(&mut keys);
        keys.dedup();
        keys
    }

    /// Looks up an explicitly supplied Salesforce object, case-insensitively.
    #[must_use]
    pub fn metadata_object(&self, name: &str) -> Option<&MetadataObject> {
        self.metadata.object(name)
    }

    /// Looks up an explicitly supplied Salesforce field, case-insensitively.
    #[must_use]
    pub fn metadata_field(&self, object: &str, field: &str) -> Option<&MetadataField> {
        self.metadata.field(object, field)
    }

    /// Resolves a unique child relationship across supplied metadata objects.
    #[must_use]
    pub fn child_relationship(
        &self,
        parent: &str,
        relationship: &str,
    ) -> Option<ChildRelationship> {
        self.metadata.child_relationship(parent, relationship)
    }

    /// Resolves an already parsed SOQL place against the shared metadata index.
    #[must_use]
    pub fn resolve_soql_place(&self, place: &SoqlPlace) -> Option<SoqlResolution> {
        self.resolve_soql_place_at("", place)
    }

    /// Resolves a SOQL place using the snapshot selected by the requesting file.
    #[must_use]
    pub fn resolve_soql_place_at(&self, file: &str, place: &SoqlPlace) -> Option<SoqlResolution> {
        let metadata = self.metadata_for_file(file);
        let (definition, hover) = match place {
            SoqlPlace::Object { object } => {
                let metadata = metadata.object(object)?;
                let definition =
                    metadata
                        .file
                        .as_ref()
                        .zip(metadata.offset)
                        .map(|(file, offset)| DefinitionLocation {
                            file: file.clone(),
                            offset,
                        });
                let hover = Some(format!("`{}`: object", metadata.name));
                (definition, hover)
            }
            SoqlPlace::Relationship {
                parent,
                relationship,
            } => {
                let child = metadata.child_relationship(parent, relationship)?;
                let definition = Some(DefinitionLocation {
                    file: child.field.file.clone(),
                    offset: child.field.offset,
                });
                let hover = Some(format!(
                    "`{}`: `{}` records whose `{}` is this `{}`",
                    relationship, child.child_object, child.field.name, parent
                ));
                (definition, hover)
            }
            SoqlPlace::Field { .. } => {
                let (object, field) = metadata.soql_field(place)?;
                let definition = Some(DefinitionLocation {
                    file: field.file.clone(),
                    offset: field.offset,
                });
                let type_text = field
                    .metadata_type
                    .as_deref()
                    .or(field.apex_type.as_deref())
                    .unwrap_or("field");
                let hover = Some(format!("`{object}.{}`: {type_text}", field.name));
                (definition, hover)
            }
            SoqlPlace::Other => return None,
        };
        Some(SoqlResolution { definition, hover })
    }

    /// Lists completion items for a supported SOQL or source-member position.
    #[must_use]
    pub fn completion_at(
        &self,
        file: &str,
        text: &str,
        offset: u32,
    ) -> Option<crate::semantic_db::CompletionResult> {
        self.metadata_completion_at(file, text, offset)
            .or_else(|| self.source_completion_at(file, text, offset))
    }

    fn metadata_for_file(&self, file: &str) -> &MetadataIndex {
        let file = normalize_path(file);
        self.layout
            .projects
            .iter()
            .filter(|project| is_inside(&file, &project.root))
            .max_by_key(|project| project.root.len())
            .and_then(|project| self.metadata_snapshots.get(&project.root))
            .map_or(&self.metadata, |snapshot| &snapshot.index)
    }

    /// Finds source-member hover at a uniquely resolved body name.
    #[must_use]
    pub fn source_hover_at(&self, file: &str, offset: u32) -> Option<SourceHover> {
        let file = normalize_path(file);
        let state = self.files.get(&file)?;
        for (body, hir) in &state.bodies.bodies {
            let positions = state.bodies.positions.get(body)?;
            let Some(question) = body_name_question_at(hir, positions, offset) else {
                continue;
            };
            let (definition, contents) = match self.resolve_body_name(body, question) {
                BodyNameResolution::Members(members) if members.len() == 1 => {
                    let member = &members[0];
                    let offset = *self
                        .files
                        .get(&member.owner.file)?
                        .declaration_positions
                        .members
                        .get(&member.member.key)?;
                    (
                        DefinitionLocation {
                            file: member.owner.file.clone(),
                            offset,
                        },
                        format_member_hover(member),
                    )
                }
                BodyNameResolution::Types(types) if types.len() == 1 => {
                    let candidate = &types[0];
                    let offset = *self
                        .files
                        .get(&candidate.key.file)?
                        .declaration_positions
                        .types
                        .get(&candidate.key)?;
                    (
                        DefinitionLocation {
                            file: candidate.key.file.clone(),
                            offset,
                        },
                        format!("type {}", candidate.key.qualified_name.join(".")),
                    )
                }
                _ => continue,
            };
            return Some(SourceHover {
                definition,
                contents,
            });
        }
        None
    }

    /// Replaces project configuration; all body answers must be reconsidered.
    pub fn set_layout(&mut self, layout: WorkspaceLayout) -> Vec<BodyKey> {
        self.layout = normalize_layout(layout);
        if !(self.files.is_empty() && self.dependency_state == DependencyState::Deferred) {
            self.dependency_state = DependencyState::LayoutDirty;
        }
        let mut bodies: Vec<_> = self
            .files
            .values()
            .flat_map(|file| file.bodies.bodies.keys().cloned())
            .collect();
        sort_body_keys(&mut bodies);
        bodies.dedup();
        bodies
    }

    /// Declaration positions for a currently indexed file.
    #[must_use]
    pub fn declaration_positions(&self, file: &str) -> Option<&DeclarationPositions> {
        self.files
            .get(&normalize_path(file))
            .map(|state| &state.declaration_positions)
    }

    /// Position-free HIR for an active body.
    #[must_use]
    pub fn body_hir(&self, key: &BodyKey) -> Option<&BodyHir> {
        self.files
            .get(&key.owner.file)
            .and_then(|state| state.bodies.bodies.get(key))
            .map(AsRef::as_ref)
    }

    /// Body identities in deterministic source-key order.
    #[must_use]
    pub fn body_keys(&self) -> Vec<BodyKey> {
        let mut keys: Vec<_> = self
            .files
            .values()
            .flat_map(|file| file.bodies.bodies.keys().cloned())
            .collect();
        sort_body_keys(&mut keys);
        keys
    }

    /// Resolves one HIR name question to the nearest visible parameter/local.
    #[must_use]
    pub fn resolve_local(&self, body: &BodyKey, question: usize) -> Option<LocalResolution> {
        let hir = self.body_hir(body)?;
        let name_use = hir.names.get(question)?;
        if name_use.kind != BodyNameUseKind::Value {
            return None;
        }
        let name = hir.symbol_text(name_use.name)?;
        let mut scope = Some(name_use.scope);
        while let Some(scope_id) = scope {
            let body_scope = hir.scopes.get(scope_id as usize)?;
            if let Some((index, local)) =
                body_scope
                    .locals
                    .iter()
                    .enumerate()
                    .rev()
                    .find(|(_, local)| {
                        hir.symbol_text(local.name) == Some(name) && local.order < name_use.order
                    })
            {
                return Some(LocalResolution {
                    owner: body.owner.clone(),
                    scope: scope_id,
                    index: index as u32,
                    name: name.to_owned(),
                    kind: local.kind,
                });
            }
            scope = body_scope.parent;
        }
        None
    }

    /// Resolves a body name as local, member, then source type.
    ///
    /// This is a conservative source-only query. It applies the supported
    /// access rules and resolves explicit receiver members where receiver
    /// types and overloads are established; it does not consult platform or
    /// metadata declarations.
    #[must_use]
    pub fn resolve_body_name(&self, body: &BodyKey, question: usize) -> BodyNameResolution {
        let Some(hir) = self.body_hir(body) else {
            return BodyNameResolution::Unresolved;
        };
        let Some(name_use) = hir.names.get(question) else {
            return BodyNameResolution::Unresolved;
        };
        let Some(name) = hir.symbol_text(name_use.name) else {
            return BodyNameResolution::Unresolved;
        };
        if name_use.kind == BodyNameUseKind::Member {
            if let Some(types) = self.resolve_nested_type_receiver(body, question) {
                return BodyNameResolution::Types(types);
            }
            return self
                .resolve_receiver_members(body, question)
                .map_or(BodyNameResolution::Unresolved, BodyNameResolution::Members);
        }
        if name_use.kind == BodyNameUseKind::Value
            && let Some(local) = self.resolve_local(body, question)
        {
            return BodyNameResolution::Local(local);
        }
        let members: Vec<_> = self
            .resolve_members(&body.owner, name)
            .into_iter()
            .filter(|member| self.member_accessible_from(&body.owner, member))
            .collect();
        if !members.is_empty() {
            return BodyNameResolution::Members(members);
        }
        let types = self.resolve_type(&body.owner.file, Some(&body.owner), name);
        if types.is_empty() {
            BodyNameResolution::Unresolved
        } else {
            BodyNameResolution::Types(types)
        }
    }

    fn resolve_nested_type_receiver(
        &self,
        body: &BodyKey,
        question: usize,
    ) -> Option<Vec<TypeResolution>> {
        let (owner, is_type_receiver) = self.receiver_owner_for_question(body, question)?;
        if !is_type_receiver {
            return None;
        }
        let hir = self.body_hir(body)?;
        let name = hir.symbol_text(hir.names.get(question)?.name)?;
        // A nested type only stands where TypeScript's `resolveAfterDot` lets
        // it: not when the name is called, and not when a static field or
        // property of the receiver obscures it. The question's token index
        // comes from its offset, which both position tables share; when the
        // offset matches no token the gates are skipped, preserving the
        // previous answer.
        if let Some(token) = self
            .question_token_index(body, question)
            .and_then(|token| isize::try_from(token).ok())
        {
            if position_kind(hir, token + 1) == SyntaxKind::L_PAREN {
                return None;
            }
            if self.is_obscured_by_field(body, hir, &owner, name, token) {
                return None;
            }
        }
        let mut qualified_name = owner.qualified_name;
        qualified_name.push(name.to_ascii_lowercase());
        let reference = qualified_name.join(".");
        let types = self.resolve_type(&body.owner.file, Some(&body.owner), &reference);
        (!types.is_empty()).then_some(types)
    }

    /// The body token index of a name question, by exact offset match.
    fn question_token_index(&self, body: &BodyKey, question: usize) -> Option<usize> {
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let name_offset = *positions.name_offsets.get(question)?;
        positions
            .token_offsets
            .iter()
            .position(|&offset| offset == name_offset)
    }

    /// Whether a static field or property of `owner` obscures the nested type
    /// at `token`, mirroring TypeScript's `isObscuredByField`: where only a
    /// type can stand the inner type stays; otherwise the nearest
    /// non-method member decides, and only a static one obscures.
    fn is_obscured_by_field(
        &self,
        body: &BodyKey,
        hir: &BodyHir,
        owner: &TypeKey,
        name: &str,
        token: isize,
    ) -> bool {
        if is_qualified_type_position(hir, token) {
            return false;
        }
        // The receiver is one resolved workspace type here, so TypeScript's
        // single-target member lookup applies directly: the nearest field or
        // property decides. The owner is never a collection on this path, so
        // TypeScript's element-type check has nothing to skip.
        let candidates: Vec<_> = self
            .resolve_members(owner, name)
            .into_iter()
            .filter(|member| {
                !matches!(
                    member.member.key.kind,
                    MemberKind::Method | MemberKind::Constructor
                ) && self.member_accessible_from(&body.owner, member)
            })
            .collect();
        candidates.first().is_some_and(|member| {
            matches!(
                member.member.key.kind,
                MemberKind::Field | MemberKind::Property
            ) && member
                .member
                .modifiers
                .iter()
                .any(|modifier| modifier == "static")
        })
    }

    pub(super) fn member_accessible_from(&self, from: &TypeKey, member: &MemberResolution) -> bool {
        if member.member.key.kind == MemberKind::EnumValue {
            let owner_name = member.owner.qualified_name.join(".");
            return self
                .resolve_type(&from.file, Some(from), &owner_name)
                .into_iter()
                .any(|candidate| {
                    candidate.key == member.owner && candidate.visibility != Visibility::Undeclared
                });
        }
        let same_defining_type = from.file == member.owner.file
            && from.qualified_name.first() == member.owner.qualified_name.first();
        if same_defining_type {
            return true;
        }
        if member
            .member
            .modifiers
            .iter()
            .any(|modifier| modifier == "global")
        {
            return true;
        }
        // A test class sees another type's `@TestVisible` members. The Rust
        // engine has no package model, so this answers as TypeScript's usable
        // result on both sides of a package boundary. Annotation names are
        // stored as written, so the comparison is case-insensitive.
        let test_visible = member
            .member
            .annotations
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("testvisible"))
            && from
                .qualified_name
                .first()
                .and_then(|outermost| {
                    let key = TypeKey::new(from.file.clone(), vec![outermost.clone()]);
                    self.type_id(&key).and_then(|id| self.type_item(id))
                })
                .is_some_and(|item| {
                    item.annotations
                        .iter()
                        .any(|(name, _)| name.eq_ignore_ascii_case("istest"))
                });
        if test_visible {
            return true;
        }
        if member
            .member
            .modifiers
            .iter()
            .any(|modifier| modifier == "protected")
        {
            return self.ancestors(from).types.contains(&member.owner);
        }
        if member
            .member
            .modifiers
            .iter()
            .any(|modifier| modifier == "private")
        {
            return false;
        }
        if !member
            .member
            .modifiers
            .iter()
            .any(|modifier| modifier == "public")
        {
            // TypeScript does not judge a member without an explicit access
            // modifier when its owner is an interface or the member may be
            // overridden (`override`, `virtual`, `abstract`); that answer is
            // usable rather than inaccessible. Members of other kinds without
            // a modifier are private.
            return self
                .type_id(&member.owner)
                .and_then(|id| self.type_item(id))
                .is_some_and(|item| item.kind == TypeKind::Interface)
                || member.member.modifiers.iter().any(|modifier| {
                    matches!(modifier.as_str(), "override" | "virtual" | "abstract")
                });
        }
        self.resolve_type(
            &from.file,
            Some(from),
            &member.owner.qualified_name.join("."),
        )
        .iter()
        .any(|candidate| candidate.key == member.owner && candidate.visibility == Visibility::Own)
    }

    fn type_reference_definition_at(
        &self,
        body: &BodyKey,
        offset: u32,
    ) -> Option<DefinitionLocation> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let token_index =
            positions
                .token_offsets
                .iter()
                .enumerate()
                .find_map(|(index, token_offset)| {
                    let token = hir.tokens.get(index)?;
                    let text = hir.symbol_text(token.text)?;
                    let width = u32::try_from(text.encode_utf16().count()).ok()?;
                    (token.kind == IDENT
                        && *token_offset <= offset
                        && offset < token_offset.saturating_add(width))
                    .then_some(index)
                })?;
        let mut start = token_index;
        while start >= 2
            && hir.tokens.get(start - 1)?.kind == SyntaxKind::DOT
            && hir.tokens.get(start - 2)?.kind == IDENT
        {
            start -= 2;
        }
        let mut reference = Vec::new();
        for index in (start..=token_index).step_by(2) {
            let token = hir.tokens.get(index)?;
            if token.kind != IDENT {
                return None;
            }
            reference.push(hir.symbol_text(token.text)?);
        }
        let types = self.resolve_type(&body.owner.file, Some(&body.owner), &reference.join("."));
        let [resolved] = types.as_slice() else {
            return None;
        };
        let declaration_offset = self
            .files
            .get(&resolved.key.file)?
            .declaration_positions
            .types
            .get(&resolved.key)?;
        Some(DefinitionLocation {
            file: resolved.key.file.clone(),
            offset: *declaration_offset,
        })
    }

    fn declaration_type_reference_definition_at(
        &self,
        file: &str,
        offset: u32,
    ) -> Option<DefinitionLocation> {
        let positions = self
            .files
            .get(file)?
            .declaration_positions
            .type_references
            .iter();
        for reference in positions {
            if !(reference.start <= offset && offset < reference.end) {
                continue;
            }
            let resolved_types =
                self.resolve_type(file, Some(&reference.owner), &reference.written);
            let [resolved] = resolved_types.as_slice() else {
                continue;
            };
            let declaration_offset = self
                .files
                .get(&resolved.key.file)?
                .declaration_positions
                .types
                .get(&resolved.key)?;
            return Some(DefinitionLocation {
                file: resolved.key.file.clone(),
                offset: *declaration_offset,
            });
        }
        None
    }

    /// Finds a unique source definition for a body name at a UTF-16 offset.
    ///
    /// Local declarations and uniquely resolved source names are supported,
    /// including covered explicit instance/static receivers. Unsupported
    /// syntax, overload ambiguity, platform symbols and metadata names remain
    /// unresolved.
    #[must_use]
    pub fn definition_at(&self, file: &str, offset: u32) -> Option<DefinitionLocation> {
        let file = normalize_path(file);
        let state = self.files.get(&file)?;
        if self
            .layout
            .projects
            .iter()
            .any(|project| is_inside(&file, &project.root))
            && let Some((_key, declaration_offset)) = state
                .declaration_positions
                .types
                .iter()
                .find(|(key, declaration_offset)| {
                    **declaration_offset <= offset
                        && offset
                            <= declaration_offset.saturating_add(
                                key.qualified_name
                                    .last()
                                    .map_or(0, |name| name.len() as u32),
                            )
                })
        {
            return Some(DefinitionLocation {
                file: file.clone(),
                offset: *declaration_offset,
            });
        }
        if let Some(definition) = self.declaration_type_reference_definition_at(&file, offset) {
            return Some(definition);
        }
        for (body, hir) in &state.bodies.bodies {
            let positions = state.bodies.positions.get(body)?;
            let Some(question) = body_name_question_at(hir, positions, offset) else {
                continue;
            };
            if hir.names.get(question)?.kind != BodyNameUseKind::Member {
                continue;
            }
            let Some(object) = self.metadata_receiver_for_question(body, question) else {
                continue;
            };
            let Some(field_name) = hir
                .symbol_text(hir.names.get(question)?.name)
                .map(str::to_owned)
            else {
                continue;
            };
            if let Some(field) = self.metadata_for_file(&file).field(&object, &field_name) {
                return Some(DefinitionLocation {
                    file: field.file.clone(),
                    offset: field.offset,
                });
            }
        }
        for (body, hir) in &state.bodies.bodies {
            let positions = state.bodies.positions.get(body)?;
            if let Some(definition) = self.constructed_definition_at(body, offset) {
                return Some(definition);
            }
            let Some(question) = body_name_question_at(hir, positions, offset) else {
                if let Some(definition) = self.type_reference_definition_at(body, offset) {
                    return Some(definition);
                }
                continue;
            };
            if let Some(field) = self.metadata_field_at(body, question) {
                return Some(DefinitionLocation {
                    file: field.file.clone(),
                    offset: field.offset,
                });
            }
            match self.resolve_body_name(body, question) {
                BodyNameResolution::Local(local) => {
                    let local_item = hir
                        .scopes
                        .get(local.scope as usize)?
                        .locals
                        .get(local.index as usize)?;
                    let declaration_index = hir
                        .operations
                        .get(..local_item.order as usize)?
                        .iter()
                        .filter(|operation| matches!(operation, BodyOperation::DeclareLocal(_)))
                        .count();
                    let declaration_offset = *positions.local_offsets.get(declaration_index)?;
                    return Some(DefinitionLocation {
                        file,
                        offset: declaration_offset,
                    });
                }
                BodyNameResolution::Members(members) if members.len() == 1 => {
                    let member = &members[0];
                    let declaration_offset = self
                        .files
                        .get(&member.owner.file)?
                        .declaration_positions
                        .members
                        .get(&member.member.key)?;
                    return Some(DefinitionLocation {
                        file: member.owner.file.clone(),
                        offset: *declaration_offset,
                    });
                }
                BodyNameResolution::Types(types) if types.len() == 1 => {
                    let declaration = &types[0];
                    let declaration_offset = self
                        .files
                        .get(&declaration.key.file)?
                        .declaration_positions
                        .types
                        .get(&declaration.key)?;
                    return Some(DefinitionLocation {
                        file: declaration.key.file.clone(),
                        offset: *declaration_offset,
                    });
                }
                _ => return None,
            }
        }
        None
    }

    /// Finds references to a uniquely resolved local, member, or type name.
    ///
    /// Unsupported or ambiguous symbols return `None`; a resolved symbol with
    /// no uses returns an empty vector when its declaration is excluded.
    #[must_use]
    pub fn references_at(
        &self,
        file: &str,
        offset: u32,
        include_declaration: bool,
    ) -> Option<Vec<ReferenceLocation>> {
        let file = normalize_path(file);
        let state = self.files.get(&file)?;
        let body_target = state.bodies.bodies.keys().find_map(|body| {
            let hir = state.bodies.bodies.get(body)?;
            let positions = state.bodies.positions.get(body)?;
            body_name_question_at(hir, positions, offset).map(|question| (body.clone(), question))
        });
        let (target_body, target_question, declaration_target) =
            if let Some((body, question)) = body_target {
                (Some(body), Some(question), None)
            } else {
                let type_key = self
                    .files
                    .get(&file)
                    .and_then(|candidate| {
                        candidate
                            .declaration_positions
                            .types
                            .iter()
                            .find_map(|(key, candidate_offset)| {
                                (*candidate_offset <= offset
                                    && offset
                                        <= candidate_offset
                                            .saturating_add(
                                                key.qualified_name
                                                    .last()
                                                    .map_or(0, |name| name.len() as u32),
                                            ))
                                    .then(|| key.clone())
                            })
                    })
                    .or_else(|| {
                        let declaration = self.definition_at(&file, offset)?;
                        self.files.iter().find_map(|(candidate_file, candidate)| {
                            candidate
                                .declaration_positions
                                .types
                                .iter()
                                .find_map(|(key, candidate_offset)| {
                                    (*candidate_offset == declaration.offset
                                        && normalize_path(candidate_file) == declaration.file)
                                        .then(|| key.clone())
                                })
                        })
                    })?;
                (None, None, Some(type_key))
            };
        let target_name = if let Some(body) = &target_body {
            let hir = self.body_hir(body)?;
            hir.symbol_text(hir.names.get(target_question?)?.name)?
                .to_owned()
        } else {
            declaration_target
                .as_ref()?
                .qualified_name
                .last()?
                .clone()
        };
        if !target_name.is_ascii() {
            return None;
        }
        let name_width = u32::try_from(target_name.len()).ok()?;
        let target_local = target_body
            .as_ref()
            .zip(target_question)
            .and_then(|(body, question)| self.resolve_local(body, question));
        let target_resolution = target_body
            .as_ref()
            .zip(target_question)
            .filter(|_| target_local.is_none())
            .map(|(body, question)| self.resolve_body_name(body, question));
        let declaration = if let Some(target) = &declaration_target {
            let declaration_offset = self
                .files
                .get(&target.file)?
                .declaration_positions
                .types
                .get(target)?;
            DefinitionLocation {
                file: target.file.clone(),
                offset: *declaration_offset,
            }
        } else {
            self.definition_at(&file, offset)?
        };
        let mut references = Vec::new();

        for (candidate_file, candidate_state) in &self.files {
            for (body, hir) in &candidate_state.bodies.bodies {
                let Some(positions) = candidate_state.bodies.positions.get(body) else {
                    continue;
                };
                for (question, name_use) in hir.names.iter().enumerate() {
                    if hir.symbol_text(name_use.name) != Some(target_name.as_str()) {
                        continue;
                    }
                    let resolves_to_target = if let Some(target) = &target_local {
                        self.resolve_local(body, question).as_ref() == Some(target)
                    } else {
                        match (
                            target_resolution.as_ref(),
                            declaration_target.as_ref(),
                            self.resolve_body_name(body, question),
                        ) {
                            (None, Some(target), BodyNameResolution::Types(candidates)) => {
                                candidates.iter().any(|candidate| &candidate.key == target)
                            }
                            (
                                Some(BodyNameResolution::Members(targets)),
                                None,
                                BodyNameResolution::Members(candidates),
                            ) => {
                                targets.len() == 1
                                    && candidates.len() == 1
                                    && targets[0].owner == candidates[0].owner
                                    && targets[0].member.key == candidates[0].member.key
                            }
                            (
                                Some(BodyNameResolution::Types(targets)),
                                None,
                                BodyNameResolution::Types(candidates),
                            ) => {
                                targets.len() == 1
                                    && candidates.len() == 1
                                    && targets[0].key == candidates[0].key
                            }
                            _ => false,
                        }
                    };
                    if !resolves_to_target {
                        continue;
                    }
                    let reference_offset = positions.name_offsets[question];
                    references.push(ReferenceLocation {
                        file: candidate_file.clone(),
                        offset: reference_offset,
                        length: name_width,
                    });
                }
            }
        }
        if include_declaration {
            references.push(ReferenceLocation {
                file: declaration.file,
                offset: declaration.offset,
                length: name_width,
            });
        }
        references.sort();
        references.dedup();
        Some(references)
    }

    /// Resolves a simple or qualified type name in a file and optional lexical type scope.
    ///
    /// An empty result means no candidate; multiple equally ranked candidates
    /// remain ambiguous and are all returned. No candidate is selected by
    /// insertion order.
    #[must_use]
    pub fn resolve_type(
        &self,
        from_file: &str,
        scope: Option<&TypeKey>,
        reference: &str,
    ) -> Vec<TypeResolution> {
        let from_file = normalize_path(from_file);
        let parts: Vec<_> = reference
            .split('.')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(str::to_ascii_lowercase)
            .collect();
        let Some(wanted) = parts.last().and_then(|name| self.names.lookup(name)) else {
            return Vec::new();
        };

        if parts.len() == 1
            && let Some(scope) = scope
        {
            for prefix_length in (0..=scope.qualified_name.len()).rev() {
                let mut nested_path = scope.qualified_name[..prefix_length].to_vec();
                nested_path.push(parts[0].clone());
                let nested: Vec<_> = self
                    .by_name
                    .get(&wanted)
                    .into_iter()
                    .flatten()
                    .filter_map(|&id| self.type_record(id).map(|candidate| (id, candidate)))
                    .filter(|(_, candidate)| {
                        scope.file == from_file
                            && candidate.file == from_file
                            && candidate.item.key.qualified_name == nested_path
                    })
                    .map(|(id, candidate)| TypeResolution {
                        id,
                        key: candidate.item.key.clone(),
                        visibility: Visibility::Own,
                    })
                    .collect();
                if !nested.is_empty() {
                    return nested;
                }
            }
        }

        let (from_project, from_unit) = self.ownership(&from_file);
        let mut found = Vec::new();
        for &id in self.by_name.get(&wanted).into_iter().flatten() {
            let Some(candidate) = self.type_record(id) else {
                continue;
            };
            let candidate_project = self.ownership(&candidate.file).0;
            let candidate_namespace =
                candidate_project.map_or("", |project| project.namespace.as_str());
            if parts.len() == 1
                && !candidate_namespace.is_empty()
                && !from_project.is_some_and(|project| {
                    project.namespace.eq_ignore_ascii_case(candidate_namespace)
                })
            {
                continue;
            }
            if !matches_qualifier(&candidate.item.key, &parts, Some(candidate_namespace)) {
                continue;
            }
            let Some(visibility) =
                self.visibility(from_project, from_unit, &candidate.file, &candidate.item)
            else {
                continue;
            };
            found.push(TypeResolution {
                id,
                key: candidate.item.key.clone(),
                visibility,
            });
        }
        found.sort_by(|left, right| {
            left.visibility
                .cmp(&right.visibility)
                .then_with(|| left.key.file.cmp(&right.key.file))
                .then_with(|| left.key.qualified_name.cmp(&right.key.qualified_name))
        });
        if let Some(best) = found.first().map(|candidate| candidate.visibility) {
            found.retain(|candidate| candidate.visibility == best);
        }
        found
    }

    /// Resolves supertypes breadth-first, cutting cycles and preserving unknown branches.
    #[must_use]
    pub fn ancestors(&self, owner: &TypeKey) -> AncestorResolution {
        let Some(root_id) = self.type_id(owner) else {
            return AncestorResolution::default();
        };
        let mut seen = HashSet::from([root_id]);
        let mut level = vec![owner.clone()];
        let mut result = AncestorResolution {
            complete: true,
            ..AncestorResolution::default()
        };

        while !level.is_empty() {
            let mut next_level = Vec::new();
            for current in &level {
                let Some(id) = self.type_id(current) else {
                    continue;
                };
                let Some(item) = self.type_item(id) else {
                    continue;
                };
                for super_type in &item.super_types {
                    let resolved =
                        self.resolve_type(&current.file, Some(current), &super_type.written);
                    if resolved.len() != 1 {
                        result.complete = false;
                        result.unresolved.push(super_type.written.clone());
                        continue;
                    }
                    let candidate = &resolved[0];
                    if seen.insert(candidate.id) {
                        let is_interface = self
                            .type_item(candidate.id)
                            .is_some_and(|candidate| candidate.kind == TypeKind::Interface);
                        next_level.push((candidate.key.clone(), is_interface));
                    }
                }
            }
            // Stable sorting retains source order within class/interface groups.
            next_level.sort_by_key(|(_, is_interface)| *is_interface);
            result
                .types
                .extend(next_level.iter().map(|(key, _)| key.clone()));
            level = next_level.into_iter().map(|(key, _)| key).collect();
        }
        result.unresolved.sort();
        result.unresolved.dedup();
        result
    }

    /// Resolves members on a type and its source ancestors, nearest signature first.
    ///
    /// Method and constructor overloads are distinguished by normalized parameter
    /// type spellings. Fields and properties are keyed by name. This initial
    /// query does not apply member access modifiers or resolve platform ancestors.
    #[must_use]
    pub fn resolve_members(&self, owner: &TypeKey, name: &str) -> Vec<MemberResolution> {
        let mut found = Vec::new();
        let mut signatures = HashSet::new();
        let owners = std::iter::once(owner.clone()).chain(self.ancestors(owner).types);
        for current in owners {
            let Some(id) = self.type_id(&current) else {
                continue;
            };
            let Some(item) = self.type_item(id) else {
                continue;
            };
            for member in &item.members {
                if !member.key.name.eq_ignore_ascii_case(name) {
                    continue;
                }
                let signature = self.member_signature(&current.file, member);
                if signatures.insert(signature) {
                    found.push(MemberResolution {
                        owner: current.clone(),
                        member: member.clone(),
                    });
                }
            }
        }
        found
    }

    fn member_signature(&self, file: &str, member: &MemberItem) -> String {
        let name = member.key.name.to_ascii_lowercase();
        if !matches!(
            member.key.kind,
            MemberKind::Method | MemberKind::Constructor
        ) {
            return name;
        }
        let parameters = member
            .params
            .iter()
            .map(|(_, ty)| self.canonical_type_signature(file, &ty.written))
            .collect::<Vec<_>>()
            .join(",");
        format!("{name}({parameters})")
    }

    fn canonical_type_signature(&self, file: &str, written: &str) -> String {
        let normalized: String = written
            .chars()
            .filter(|character| !character.is_ascii_whitespace())
            .flat_map(char::to_lowercase)
            .collect();
        canonical_type_part(self, file, &normalized)
    }

    /// The active type with this identity, if present.
    #[must_use]
    pub fn type_id(&self, key: &TypeKey) -> Option<TypeId> {
        self.type_ids
            .get(key)
            .copied()
            .filter(|id| self.type_record(*id).is_some())
    }

    /// Position-free type item for an active interned identity.
    #[must_use]
    pub fn type_item(&self, id: TypeId) -> Option<&TypeItem> {
        self.type_record(id).map(|record| &record.item)
    }

    /// Projects the Apex methods importable by components in one project.
    ///
    /// The returned values are clones of the authoritative semantic records
    /// and are not retained by the workspace.
    #[must_use]
    pub fn importable_methods(&self, project_root: &str) -> Vec<ImportableMethod> {
        let Some((target_index, target_project)) = self
            .layout
            .projects
            .iter()
            .enumerate()
            .find(|(_, project)| project.root == normalize_path(project_root))
        else {
            return Vec::new();
        };

        let mut methods = HashMap::<String, (bool, ImportableMethod)>::new();
        let mut ambiguous = HashSet::new();
        for record in self.types.iter().filter_map(Option::as_ref) {
            let item = &record.item;
            if item.kind != TypeKind::Class || item.key.qualified_name.len() != 1 {
                continue;
            }
            let (Some(owner_project), owner_unit) = self.ownership(&record.file) else {
                continue;
            };
            let is_own = owner_project.root == target_project.root;
            let same_namespace_reachable = !is_own
                && owner_project
                    .namespace
                    .eq_ignore_ascii_case(&target_project.namespace)
                && target_project
                    .units
                    .iter()
                    .enumerate()
                    .any(|(unit_index, _)| {
                        unit_reaches(
                            &self.layout,
                            (target_index, unit_index),
                            owner_unit.unwrap_or((usize::MAX, usize::MAX)),
                        )
                    });
            let prefix = if is_own || same_namespace_reachable {
                Some(String::new())
            } else if !owner_project.namespace.is_empty()
                && item.modifiers.iter().any(|modifier| modifier == "global")
            {
                Some(format!("{}.", owner_project.namespace))
            } else {
                None
            };
            let Some(prefix) = prefix else {
                continue;
            };

            for member in item.members.iter().filter(|member| {
                member.key.kind == MemberKind::Method
                    && member.modifiers.iter().any(|modifier| modifier == "static")
                    && !member
                        .modifiers
                        .iter()
                        .any(|modifier| modifier == "private" || modifier == "protected")
                    && (prefix.is_empty()
                        || member.modifiers.iter().any(|modifier| modifier == "global"))
                    && member
                        .annotations
                        .iter()
                        .any(|(name, _)| name.eq_ignore_ascii_case("auraenabled"))
            }) {
                let module = format!("@salesforce/apex/{}{}.{}", prefix, item.name, member.name);
                let candidate = ImportableMethod {
                    module: module.clone(),
                    owner: ImportableOwner {
                        file: record.file.clone(),
                        name: item.name.clone(),
                    },
                    method: self.declaration_member(member),
                };
                match methods.get(&module) {
                    None => {
                        methods.insert(module, (is_own, candidate));
                    }
                    Some((existing_own, _)) if is_own && !existing_own => {
                        methods.insert(module.clone(), (true, candidate));
                        ambiguous.remove(&module);
                    }
                    Some((existing_own, _)) if *existing_own == is_own => {
                        ambiguous.insert(module);
                    }
                    Some(_) => {}
                }
            }
        }

        let mut result: Vec<_> = methods
            .into_iter()
            .filter_map(|(module, (_, method))| (!ambiguous.contains(&module)).then_some(method))
            .collect();
        result.sort_by(|left, right| left.module.cmp(&right.module));
        result
    }

    /// Resolves a type for declaration emission without exposing workspace IDs.
    #[must_use]
    pub fn resolve_declaration_types(
        &self,
        from_file: &str,
        reference: &str,
    ) -> Vec<ResolvedDeclarationType> {
        let mut reference = reference
            .chars()
            .filter(|character| !character.is_ascii_whitespace())
            .collect::<String>();
        if let Some(open) = reference.find('<') {
            reference.truncate(open);
        }
        while reference.ends_with("[]") {
            reference.truncate(reference.len() - 2);
        }
        self.resolve_type(from_file, None, &reference)
            .into_iter()
            .filter_map(|resolution| {
                self.type_item(resolution.id)
                    .map(|item| ResolvedDeclarationType {
                        declaration: self.declaration_type(item),
                        visibility: resolution.visibility,
                    })
            })
            .collect()
    }

    /// Number of active files.
    #[must_use]
    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    /// Number of unique normalized names retained by this database.
    #[must_use]
    pub fn interned_name_count(&self) -> usize {
        self.names.names.len()
    }

    /// Estimates retained container and string capacities owned by the index.
    ///
    /// This is a stable logical estimate, not process RSS: allocator metadata,
    /// hash-table control bytes and allocations inside the standard library are
    /// intentionally excluded.
    #[must_use]
    pub fn estimated_owned_capacity_bytes(&self) -> usize {
        self.estimated_owned_capacity_breakdown().total_bytes
    }

    /// Returns graph sizes without exposing dependency identity internals.
    #[must_use]
    pub fn dependency_stats(&self) -> DependencyStats {
        let (body_name_vectors, body_name_items, body_name_capacity, body_name_min, body_name_max) =
            vector_summary(
                self.files
                    .values()
                    .flat_map(|file| file.body_names.values()),
            );
        let (
            body_dependency_vectors,
            body_dependency_items,
            body_dependency_capacity,
            body_dependency_min,
            body_dependency_max,
        ) = vector_summary(
            self.files
                .values()
                .flat_map(|file| file.body_dependencies.values()),
        );
        DependencyStats {
            bodies: self
                .files
                .values()
                .map(|file| file.body_dependencies.len())
                .sum(),
            edges: self
                .files
                .values()
                .flat_map(|file| file.body_dependencies.values())
                .map(Vec::len)
                .sum(),
            reverse_entries: self.dependencies.values().map(HashSet::len).sum(),
            memory_bytes: dependency_capacity(self),
            body_name_vectors,
            body_name_items,
            body_name_capacity,
            body_name_min,
            body_name_max,
            body_dependency_vectors,
            body_dependency_items,
            body_dependency_capacity,
            body_dependency_min,
            body_dependency_max,
        }
    }

    /// Estimates retained capacity, attributed to non-overlapping subsystems.
    #[must_use]
    pub fn estimated_owned_capacity_breakdown(&self) -> WorkspaceMemoryBreakdown {
        let mut memory = WorkspaceMemoryBreakdown {
            retained_syntax_tree_bytes: 0,
            body_hir_bytes: body_hir_capacity(self),
            interned_name_bytes: interned_name_capacity(self),
            semantic_identity_bytes: semantic_identity_capacity(self),
            index_bytes: index_capacity(self),
            source_position_bytes: source_position_capacity(self),
            metadata_bytes: self.metadata.owned_capacity_bytes(),
            dependency_bytes: dependency_capacity(self),
            cached_result_bytes: 0,
            total_bytes: 0,
        };
        memory.total_bytes = memory.retained_syntax_tree_bytes
            + memory.body_hir_bytes
            + memory.interned_name_bytes
            + memory.semantic_identity_bytes
            + memory.index_bytes
            + memory.source_position_bytes
            + memory.metadata_bytes
            + memory.dependency_bytes
            + memory.cached_result_bytes;
        memory
    }

    /// A deterministic full semantic snapshot for fresh/incremental checks.
    #[must_use]
    pub fn snapshot(&self) -> FileItems {
        let mut types: Vec<_> = self
            .types
            .iter()
            .flatten()
            .map(|record| record.item.clone())
            .collect();
        types.sort_by(|left, right| {
            left.key
                .file
                .cmp(&right.key.file)
                .then_with(|| left.key.qualified_name.cmp(&right.key.qualified_name))
        });
        FileItems { types }
    }

    fn file_items_for_path(&self, path: &str) -> Option<FileItems> {
        let state = self.files.get(path)?;
        Some(FileItems {
            types: state
                .types
                .iter()
                .filter_map(|id| self.type_record(*id).map(|record| record.item.clone()))
                .collect(),
        })
    }

    #[allow(clippy::too_many_lines)]
    fn replace_file(&mut self, path: &str, lowered: Option<LoweredFile>) -> UpdateReport {
        let work_counts = self.semantic_work_counts(path, lowered.as_ref());
        if let Some(lowered) = lowered.as_ref()
            && self.file_semantics_match(path, lowered)
        {
            let Some(state) = self.files.get_mut(path) else {
                return UpdateReport::default();
            };
            if state.declaration_positions == lowered.declarations.positions
                && state.bodies.positions == lowered.bodies.positions
            {
                return UpdateReport::default();
            }
            state
                .declaration_positions
                .clone_from(&lowered.declarations.positions);
            state.bodies.positions.clone_from(&lowered.bodies.positions);
            return UpdateReport {
                kind: UpdateKind::PositionsOnly,
                metrics: work_counts,
                ..UpdateReport::default()
            };
        }

        let empty_items = FileItems::default();
        let new_items = lowered
            .as_ref()
            .map_or(&empty_items, |file| &file.declarations.items);
        let (preview_changed_types, preview_changed_names) = self.files.get(path).map_or_else(
            || self.changed_declarations(None, new_items),
            |old| self.changed_declarations(Some(old), new_items),
        );
        let empty_bodies = LoweredBodies::default();
        let preview_body_changes = self.files.get(path).map_or_else(Vec::new, |old| {
            changed_bodies(
                &old.bodies,
                lowered.as_ref().map_or(&empty_bodies, |file| &file.bodies),
            )
        });
        let body_only = lowered.is_some()
            && preview_changed_types.is_empty()
            && preview_changed_names.is_empty()
            && !preview_body_changes.is_empty();
        let skip_dependency_prepare = body_only
            && self.dependency_state != DependencyState::LayoutDirty
            && matches!(
                self.dependency_state,
                DependencyState::Deferred | DependencyState::Partial
            );
        let phase_started = PhaseTimer::start();
        let (
            dependency_prepared_bodies,
            dependency_prepared_edges,
            dependency_body_names_micros,
            dependency_edge_build_micros,
            dependency_sort_dedup_micros,
            dependency_reverse_insert_micros,
            dependency_clear_micros,
            dependency_path_staging_micros,
            dependency_state_insert_micros,
            dependency_count_micros,
        ) = if skip_dependency_prepare {
            (0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
        } else {
            self.prepare_name_dependencies()
        };
        let dependency_prepare_micros = phase_started.micros();
        let old = self.files.remove(path);
        if old.is_none() && lowered.is_none() {
            return UpdateReport::default();
        }

        let phase_started = PhaseTimer::start();
        let changed_types = preview_changed_types;
        let changed_names = preview_changed_names;
        let body_changes = preview_body_changes;
        let changed_body_set: HashSet<_> = body_changes.iter().cloned().collect();
        let preserved_dependencies = self.preserved_dependencies(
            old.as_ref(),
            lowered.as_ref(),
            &changed_body_set,
            &changed_types,
        );
        let has_body_changes = !body_changes.is_empty();
        let had_new_file = lowered.is_some();
        let file_was_removed = lowered.is_none();
        let position_changes = positions_changed(old.as_ref(), lowered.as_ref());
        let invalidation_micros = phase_started.micros();
        let mut invalidated: HashSet<_> = body_changes.into_iter().collect();
        let mut refresh = invalidated.clone();
        self.invalidate_name_dependents(changed_names, &mut invalidated);
        self.invalidate_type_dependents(&changed_types, &mut invalidated);
        refresh.extend(invalidated.iter().cloned());

        if let Some(old) = &old {
            self.remove_file_state(old);
        }

        if let Some(lowered) = lowered {
            self.store_file(path, lowered);
            if !preserved_dependencies.is_empty() {
                self.restore_dependencies(preserved_dependencies, path);
            } else if let Some(state) = self.files.get(path) {
                refresh.extend(state.bodies.bodies.keys().cloned());
            }
        }
        let phase_started = PhaseTimer::start();
        self.refresh_dependencies(&refresh);
        if skip_dependency_prepare {
            self.dependency_state = DependencyState::Partial;
        }
        let dependency_refresh_micros = phase_started.micros();

        let mut invalidated_bodies: Vec<_> = invalidated.into_iter().collect();
        sort_body_keys(&mut invalidated_bodies);

        let kind = if old.is_none() && had_new_file {
            UpdateKind::SemanticChange
        } else if file_was_removed {
            UpdateKind::Removed
        } else if !changed_types.is_empty() || has_body_changes {
            UpdateKind::SemanticChange
        } else if position_changes {
            UpdateKind::PositionsOnly
        } else {
            UpdateKind::Unchanged
        };

        UpdateReport {
            kind,
            changed_types,
            invalidated_bodies,
            metrics: UpdateMetrics {
                dependency_prepare_micros,
                dependency_prepared_bodies,
                dependency_prepared_edges,
                dependency_body_names_micros,
                dependency_edge_build_micros,
                dependency_sort_dedup_micros,
                dependency_reverse_insert_micros,
                dependency_clear_micros,
                dependency_path_staging_micros,
                dependency_state_insert_micros,
                dependency_count_micros,
                invalidation_micros,
                dependency_refresh_micros,
                refreshed_bodies: refresh.len(),
                ..work_counts
            },
        }
    }

    fn semantic_work_counts(&self, path: &str, lowered: Option<&LoweredFile>) -> UpdateMetrics {
        let Some(lowered) = lowered else {
            return UpdateMetrics::default();
        };
        let total_bodies = lowered.bodies.bodies.len();
        let total_declarations = lowered.declarations.items.types.len();
        let Some(old) = self.files.get(path) else {
            return UpdateMetrics {
                total_bodies,
                total_declarations,
                ..UpdateMetrics::default()
            };
        };
        let unchanged_bodies = lowered
            .bodies
            .bodies
            .iter()
            .filter(|(key, body)| {
                old.bodies
                    .bodies
                    .get(*key)
                    .is_some_and(|candidate| candidate == *body)
            })
            .count();
        let unchanged_declarations = old
            .types
            .iter()
            .filter_map(|id| self.type_record(*id))
            .filter(|record| {
                lowered
                    .declarations
                    .items
                    .types
                    .iter()
                    .find(|item| item.key == record.item.key)
                    .is_some_and(|item| item == &record.item)
            })
            .count();
        UpdateMetrics {
            unchanged_bodies,
            unchanged_declarations,
            total_bodies,
            total_declarations,
            ..UpdateMetrics::default()
        }
    }

    fn preserved_dependencies(
        &self,
        old: Option<&FileState>,
        lowered: Option<&LoweredFile>,
        changed_bodies: &HashSet<BodyKey>,
        changed_types: &[TypeKey],
    ) -> Vec<(BodyKey, Vec<DependencyKey>)> {
        let Some((old, lowered)) = old.zip(lowered) else {
            return Vec::new();
        };
        old.body_dependencies
            .iter()
            .filter_map(|(body_id, dependencies)| {
                let body = self.body_keys.get(body_id.0)?;
                (!changed_bodies.contains(body.as_ref())
                    && !changed_types.iter().any(|key| key == &body.owner)
                    && lowered.bodies.bodies.contains_key(body.as_ref()))
                .then(|| (body.as_ref().clone(), dependencies.clone()))
            })
            .collect()
    }

    fn restore_dependencies(&mut self, preserved: Vec<(BodyKey, Vec<DependencyKey>)>, path: &str) {
        for (body, dependencies) in preserved {
            let Some(body_id) = self.body_ids.get(&body).copied() else {
                continue;
            };
            for dependency in &dependencies {
                self.dependencies
                    .entry(dependency.clone())
                    .or_default()
                    .insert(body_id);
            }
            if let Some(state) = self.files.get_mut(path) {
                state.body_dependencies.insert(body_id, dependencies);
            }
        }
    }

    fn file_semantics_match(&self, path: &str, lowered: &LoweredFile) -> bool {
        let Some(old) = self.files.get(path) else {
            return false;
        };
        if old.types.len() != lowered.declarations.items.types.len()
            || old.bodies.bodies != lowered.bodies.bodies
        {
            return false;
        }
        old.types
            .iter()
            .zip(&lowered.declarations.items.types)
            .all(|(id, item)| {
                self.type_record(*id)
                    .is_some_and(|record| record.item == *item)
            })
    }

    fn changed_declarations(
        &self,
        old: Option<&FileState>,
        new_items: &FileItems,
    ) -> (Vec<TypeKey>, HashSet<String>) {
        let old_items: HashMap<_, _> = old
            .into_iter()
            .flat_map(|state| &state.types)
            .filter_map(|id| self.type_record(*id))
            .map(|record| (&record.item.key, &record.item))
            .collect();
        let new_items: HashMap<_, _> = new_items
            .types
            .iter()
            .map(|item| (&item.key, item))
            .collect();
        let mut keys = Vec::new();
        let mut names = HashSet::new();
        for (key, old_item) in &old_items {
            if new_items.get(key) != Some(old_item) {
                keys.push((*key).clone());
                if let Some(new_item) = new_items.get(key) {
                    changed_item_names(old_item, new_item, &mut names);
                } else if !is_renamed_type(old_item, &new_items) {
                    declaration_names(old_item, &mut names);
                } else {
                    type_name(old_item, &mut names);
                }
            }
        }
        for (key, new_item) in &new_items {
            if old_items.get(key) != Some(new_item) && !old_items.contains_key(key) {
                keys.push((*key).clone());
                if is_renamed_type(new_item, &old_items) {
                    type_name(new_item, &mut names);
                } else {
                    declaration_names(new_item, &mut names);
                }
            }
        }
        keys.sort_by(|left, right| {
            left.file
                .cmp(&right.file)
                .then_with(|| left.qualified_name.cmp(&right.qualified_name))
        });
        keys.dedup();
        (keys, names)
    }

    fn invalidate_name_dependents(
        &self,
        changed_names: HashSet<String>,
        invalidated: &mut HashSet<BodyKey>,
    ) {
        for changed_name in changed_names {
            if let Some(name_id) = self.names.lookup(&changed_name) {
                self.invalidate_dependency(&DependencyKey::Name(name_id), invalidated);
            }
        }
    }

    fn invalidate_type_dependents(
        &self,
        changed_types: &[TypeKey],
        invalidated: &mut HashSet<BodyKey>,
    ) {
        for key in changed_types {
            if let Some(&type_id) = self.type_ids.get(key) {
                self.invalidate_dependency(&DependencyKey::Type(type_id), invalidated);
            }
        }
    }

    fn invalidate_dependency(
        &self,
        dependency: &DependencyKey,
        invalidated: &mut HashSet<BodyKey>,
    ) {
        invalidated.extend(
            self.dependencies
                .get(dependency)
                .into_iter()
                .flatten()
                .filter_map(|body_id| {
                    self.body_keys
                        .get(body_id.0)
                        .map(|key| key.as_ref().clone())
                }),
        );
    }

    fn invalidate_metadata_names(
        &self,
        object: &MetadataObject,
        invalidated: &mut HashSet<BodyKey>,
        project_root: Option<&str>,
    ) {
        for name in metadata_names(object) {
            let Some(name_id) = self.names.lookup(name) else {
                continue;
            };
            let Some(dependents) = self.dependencies.get(&DependencyKey::Metadata(name_id)) else {
                continue;
            };
            invalidated.extend(
                dependents
                    .iter()
                    .filter_map(|body_id| self.body_keys.get(body_id.0))
                    .filter(|body| {
                        project_root.is_none_or(|root| {
                            self.ownership(&body.owner.file)
                                .0
                                .is_some_and(|project| project.root == root)
                        })
                    })
                    .map(|body| body.as_ref().clone()),
            );
        }
    }

    fn remove_file_state(&mut self, state: &FileState) {
        for id in &state.types {
            self.remove_type(*id);
        }
        for (body, dependencies) in &state.body_dependencies {
            for dependency in dependencies {
                let remove_entry = if let Some(dependents) = self.dependencies.get_mut(dependency) {
                    dependents.remove(body);
                    dependents.is_empty()
                } else {
                    false
                };
                if remove_entry {
                    self.dependencies.remove(dependency);
                }
            }
        }
    }

    fn store_file(&mut self, path: &str, lowered: LoweredFile) {
        let mut type_ids = Vec::with_capacity(lowered.declarations.items.types.len());
        for item in lowered.declarations.items.types {
            let name = item.key.qualified_name.last().cloned().unwrap_or_default();
            let name_id = self.names.intern(&name);
            for member in &item.members {
                self.names.intern(&member.key.name);
                if !self.member_ids.contains_key(&member.key) {
                    let id = MemberId(self.member_ids.len());
                    self.member_ids.insert(member.key.clone(), id);
                }
                for (parameter, _) in &member.params {
                    self.names.intern(parameter);
                }
            }
            for super_type in &item.super_types {
                if let Some(name) = super_type.written.rsplit('.').next() {
                    self.names.intern(name);
                }
            }
            let id = if let Some(id) = self.type_ids.get(&item.key).copied() {
                id
            } else {
                let id = TypeId(self.types.len());
                self.types.push(None);
                self.type_ids.insert(item.key.clone(), id);
                id
            };
            self.types[id.0] = Some(IndexedType {
                file: path.to_owned(),
                name: name_id,
                item,
            });
            let by_name = self.by_name.entry(name_id).or_default();
            if !by_name.contains(&id) {
                by_name.push(id);
            }
            type_ids.push(id);
        }

        let body_names = self.register_body_names(&lowered.bodies);
        self.files.insert(
            path.to_owned(),
            FileState {
                types: type_ids,
                declaration_positions: lowered.declarations.positions,
                bodies: lowered.bodies,
                body_names,
                body_dependencies: HashMap::new(),
            },
        );
    }

    fn refresh_dependencies(&mut self, bodies: &HashSet<BodyKey>) {
        let body_ids: Vec<_> = bodies
            .iter()
            .filter_map(|body| {
                self.body_ids
                    .get(body)
                    .copied()
                    .map(|id| (id, body.clone()))
            })
            .collect();
        for (body_id, body) in body_ids {
            let old_dependencies = self
                .files
                .get(&body.owner.file)
                .and_then(|state| state.body_dependencies.get(&body_id))
                .cloned()
                .unwrap_or_default();
            for dependency in old_dependencies {
                let remove_entry = if let Some(dependents) = self.dependencies.get_mut(&dependency)
                {
                    dependents.remove(&body_id);
                    dependents.is_empty()
                } else {
                    false
                };
                if remove_entry {
                    self.dependencies.remove(&dependency);
                }
            }

            let next = self.dependencies_for_body(&body);
            for dependency in &next {
                self.dependencies
                    .entry(dependency.clone())
                    .or_default()
                    .insert(body_id);
            }
            if let Some(state) = self.files.get_mut(&body.owner.file) {
                state.body_dependencies.insert(body_id, next);
            }
        }
        self.dependency_state = DependencyState::Ready;
    }

    fn complete_dependencies(&mut self) {
        if self.dependency_state == DependencyState::Complete {
            return;
        }
        let bodies: HashSet<_> = self
            .files
            .values()
            .flat_map(|file| file.bodies.bodies.keys().cloned())
            .collect();
        self.refresh_dependencies(&bodies);
        self.dependency_state = DependencyState::Complete;
    }

    fn prepare_name_dependencies(
        &mut self,
    ) -> (usize, usize, u64, u64, u64, u64, u64, u64, u64, u64) {
        if matches!(
            self.dependency_state,
            DependencyState::Ready | DependencyState::Complete
        ) {
            return (0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        }
        let counts = self.initialize_name_dependencies();
        self.dependency_state = DependencyState::Ready;
        counts
    }

    fn initialize_name_dependencies(
        &mut self,
    ) -> (usize, usize, u64, u64, u64, u64, u64, u64, u64, u64) {
        // Name edges are conservative but cheap. They make the first semantic
        // edit incremental; affected bodies are replaced with exact edges by
        // `refresh_dependencies` below.
        let clear_started = PhaseTimer::start();
        self.dependencies.clear();
        for state in self.files.values_mut() {
            state.body_dependencies.clear();
        }
        let clear_micros = clear_started.micros();
        let path_staging_started = PhaseTimer::start();
        let paths: Vec<_> = self.files.keys().cloned().collect();
        let path_staging_micros = path_staging_started.micros();
        let mut body_names_micros = 0;
        let mut edge_build_micros = 0;
        let mut sort_dedup_micros = 0;
        let mut reverse_insert_micros = 0;
        let mut state_insert_micros = 0;
        for path in paths {
            let phase_started = PhaseTimer::start();
            let Some(mut body_names) = self
                .files
                .get_mut(&path)
                .map(|state| std::mem::take(&mut state.body_names))
            else {
                continue;
            };
            body_names_micros += phase_started.micros();
            for (body_id, names) in body_names.drain() {
                let phase_started = PhaseTimer::start();
                let mut dependencies = Vec::with_capacity(names.len() * 2);
                for name_id in names {
                    dependencies.push(DependencyKey::Name(name_id));
                    dependencies.push(DependencyKey::Metadata(name_id));
                }
                edge_build_micros += phase_started.micros();
                let phase_started = PhaseTimer::start();
                dependencies.sort_unstable();
                dependencies.dedup();
                sort_dedup_micros += phase_started.micros();
                let phase_started = PhaseTimer::start();
                for dependency in &dependencies {
                    self.dependencies
                        .entry(dependency.clone())
                        .or_default()
                        .insert(body_id);
                }
                reverse_insert_micros += phase_started.micros();
                let phase_started = PhaseTimer::start();
                if let Some(state) = self.files.get_mut(&path) {
                    state.body_dependencies.insert(body_id, dependencies);
                }
                state_insert_micros += phase_started.micros();
            }
            let phase_started = PhaseTimer::start();
            if let Some(state) = self.files.get_mut(&path) {
                state.body_names = body_names;
            }
            body_names_micros += phase_started.micros();
        }
        let phase_started = PhaseTimer::start();
        let prepared_bodies = self
            .files
            .values()
            .map(|state| state.body_dependencies.len())
            .sum();
        let prepared_edges = self
            .files
            .values()
            .flat_map(|state| state.body_dependencies.values())
            .map(Vec::len)
            .sum();
        let count_micros = phase_started.micros();
        (
            prepared_bodies,
            prepared_edges,
            body_names_micros,
            edge_build_micros,
            sort_dedup_micros,
            reverse_insert_micros,
            clear_micros,
            path_staging_micros,
            state_insert_micros,
            count_micros,
        )
    }

    fn dependencies_for_body(&self, body: &BodyKey) -> Vec<DependencyKey> {
        let Some(hir) = self.body_hir(body) else {
            return Vec::new();
        };
        let mut dependencies = Vec::new();
        for (question, name_use) in hir.names.iter().enumerate() {
            let Some(name) = hir.symbol_text(name_use.name) else {
                continue;
            };
            if let Some(name_id) = self.names.lookup(name) {
                dependencies.push(DependencyKey::Metadata(name_id));
                match self.resolve_body_name(body, question) {
                    BodyNameResolution::Members(members) if members.len() == 1 => {
                        if let Some(&type_id) = self.type_ids.get(&members[0].owner) {
                            dependencies.push(DependencyKey::Type(type_id));
                        }
                        if let Some(&member_id) = self.member_ids.get(&members[0].member.key) {
                            dependencies.push(DependencyKey::Member(member_id));
                        }
                    }
                    BodyNameResolution::Types(types) if types.len() == 1 => {
                        if let Some(&type_id) = self.type_ids.get(&types[0].key) {
                            dependencies.push(DependencyKey::Type(type_id));
                        }
                    }
                    BodyNameResolution::Local(_) => {}
                    BodyNameResolution::Members(_)
                    | BodyNameResolution::Types(_)
                    | BodyNameResolution::Unresolved => {
                        if name_use.kind == BodyNameUseKind::Member {
                            if let Some((owner, _)) =
                                self.receiver_owner_for_question(body, question)
                            {
                                if let Some(&type_id) = self.type_ids.get(&owner) {
                                    dependencies.push(DependencyKey::Type(type_id));
                                }
                            } else {
                                dependencies.push(DependencyKey::Name(name_id));
                            }
                        } else {
                            dependencies.push(DependencyKey::Name(name_id));
                        }
                    }
                }
            }
        }
        dependencies.sort_unstable();
        dependencies.dedup();
        dependencies
    }

    fn register_body_names(&mut self, bodies: &LoweredBodies) -> HashMap<BodyId, Vec<NameId>> {
        let mut body_names = HashMap::new();
        for (body, hir) in &bodies.bodies {
            let body_id = self.intern_body_id(body);
            let mut mentions = Vec::new();
            for token in &hir.tokens {
                if token.kind == IDENT {
                    let Some(text) = hir.symbol_text(token.text) else {
                        continue;
                    };
                    let name_id = self.names.intern(text);
                    if !mentions.contains(&name_id) {
                        mentions.push(name_id);
                    }
                }
            }
            body_names.insert(body_id, mentions);
        }
        body_names
    }

    fn intern_body_id(&mut self, key: &BodyKey) -> BodyId {
        if let Some(&id) = self.body_ids.get(key) {
            return id;
        }
        let id = BodyId(self.body_keys.len());
        let key = Arc::new(key.clone());
        self.body_keys.push(Arc::clone(&key));
        self.body_ids.insert(key, id);
        id
    }

    fn remove_type(&mut self, id: TypeId) {
        let Some(record) = self.types.get_mut(id.0).and_then(Option::take) else {
            return;
        };
        if let Some(ids) = self.by_name.get_mut(&record.name) {
            ids.retain(|candidate| *candidate != id);
            if ids.is_empty() {
                self.by_name.remove(&record.name);
            }
        }
    }

    fn type_record(&self, id: TypeId) -> Option<&IndexedType> {
        self.types.get(id.0).and_then(Option::as_ref)
    }

    fn ownership(&self, file: &str) -> (Option<&ProjectSpec>, Option<(usize, usize)>) {
        let project_index = self
            .layout
            .projects
            .iter()
            .enumerate()
            .filter(|(_, project)| is_inside(file, &project.root))
            .max_by_key(|(_, project)| project.root.len())
            .map(|(index, _)| index);
        let Some(project_index) = project_index else {
            return (None, None);
        };
        let project = &self.layout.projects[project_index];
        let unit_index = project
            .units
            .iter()
            .enumerate()
            .filter(|(_, unit)| is_inside(file, &unit.root))
            .max_by_key(|(_, unit)| unit.root.len())
            .map(|(index, _)| index);
        (
            Some(project),
            unit_index.map(|index| (project_index, index)),
        )
    }

    fn visibility(
        &self,
        from_project: Option<&ProjectSpec>,
        from_unit: Option<(usize, usize)>,
        candidate_file: &str,
        candidate: &TypeItem,
    ) -> Option<Visibility> {
        for depth in 1..candidate.key.qualified_name.len() {
            let key = TypeKey::new(
                candidate_file,
                candidate.key.qualified_name[..depth].to_vec(),
            );
            let id = self.type_ids.get(&key)?;
            let enclosing = &self.type_record(*id)?.item;
            self.type_visibility(from_project, from_unit, candidate_file, enclosing)?;
        }
        self.type_visibility(from_project, from_unit, candidate_file, candidate)
    }

    fn type_visibility(
        &self,
        from_project: Option<&ProjectSpec>,
        from_unit: Option<(usize, usize)>,
        candidate_file: &str,
        candidate: &TypeItem,
    ) -> Option<Visibility> {
        let (to_project, to_unit) = self.ownership(candidate_file);
        let same_project = from_project.map(|project| project.root.as_str())
            == to_project.map(|project| project.root.as_str());
        if same_project && (from_unit.is_none() || from_unit == to_unit) {
            return Some(Visibility::Own);
        }
        if same_project
            && from_unit
                .and_then(|id| unit_at(&self.layout, id))
                .is_some_and(|unit| unit.package_name.is_none())
        {
            return Some(Visibility::Own);
        }
        let (Some(from_project), Some(from_unit), Some(to_project), Some(to_unit)) =
            (from_project, from_unit, to_project, to_unit)
        else {
            return Some(Visibility::Undeclared);
        };
        let (Some(from), Some(to)) = (
            unit_at(&self.layout, from_unit),
            unit_at(&self.layout, to_unit),
        ) else {
            return Some(Visibility::Undeclared);
        };
        if from_unit == to_unit || (from.package_name.is_none() && same_project) {
            return Some(Visibility::Own);
        }
        if from.package_name.is_some() && to.package_name.is_none() {
            return None;
        }

        let is_declared = unit_reaches(&self.layout, from_unit, to_unit);
        let visibility = if is_declared {
            Visibility::Declared
        } else {
            Visibility::Undeclared
        };
        if visibility == Visibility::Own {
            return Some(visibility);
        }
        if !to_project.namespace.is_empty() && !candidate.modifiers.iter().any(|m| m == "global") {
            let same_namespace = from_project
                .namespace
                .eq_ignore_ascii_case(&to_project.namespace);
            let namespace_accessible = candidate
                .annotations
                .iter()
                .any(|(name, _)| name.eq_ignore_ascii_case("namespaceaccessible"));
            if !same_namespace || !namespace_accessible {
                return None;
            }
        }
        Some(visibility)
    }
}

/// Words that end in an expression, so they cannot be a declaration's type.
/// Mirrors TypeScript's `NOT_A_TYPE`.
const NOT_A_TYPE: [&str; 16] = [
    "new",
    "return",
    "throw",
    "instanceof",
    "else",
    "insert",
    "update",
    "upsert",
    "delete",
    "undelete",
    "merge",
    "when",
    "in",
    "and",
    "or",
    "not",
];

/// The kind of the body token at `at`, or `EOF` past either end. TypeScript's
/// `kind()` answers `Eof` out of range, so look-around before a body's first
/// token and after its last behaves the same on both sides.
///
/// The Rust lexer emits `SHL` for `<<`, where TypeScript emits two `LT`
/// tokens; the two cannot appear in type or cast positions, and every walk
/// over kinds stops at the first token outside the accepted set, so the
/// divergence converges before it can change an answer.
fn position_kind(hir: &BodyHir, at: isize) -> SyntaxKind {
    usize::try_from(at)
        .ok()
        .and_then(|index| hir.tokens.get(index))
        .map_or(SyntaxKind::EOF, |token| token.kind)
}

/// The lowercased text of an identifier token at `at`, empty otherwise —
/// TypeScript's `word()`. Every word compared against it is ASCII, so an
/// ASCII lowercase is faithful.
fn position_word(hir: &BodyHir, at: isize) -> String {
    usize::try_from(at)
        .ok()
        .and_then(|index| hir.tokens.get(index).filter(|token| token.kind == IDENT))
        .and_then(|token| hir.symbol_text(token.text))
        .map_or_else(String::new, str::to_ascii_lowercase)
}

/// Whether the dotted name ending at a token stands where only a type can —
/// TypeScript's `isQualifiedTypePosition`: a declaration's type, a `.class`,
/// an array type, after `instanceof`, a cast, or a type argument.
fn is_qualified_type_position(hir: &BodyHir, token: isize) -> bool {
    let mut first = token;
    while position_kind(hir, first - 1) == SyntaxKind::DOT && position_kind(hir, first - 2) == IDENT
    {
        first -= 2;
    }
    let next = position_kind(hir, token + 1);
    let is_cast = position_kind(hir, first - 1) == SyntaxKind::L_PAREN
        && next == SyntaxKind::R_PAREN
        && position_kind(hir, first - 2) != IDENT
        && (position_kind(hir, token + 2) == IDENT
            || position_kind(hir, token + 2) == SyntaxKind::L_PAREN);
    (next == IDENT && !NOT_A_TYPE.contains(&position_word(hir, token + 1).as_str()))
        || (next == SyntaxKind::DOT && position_word(hir, token + 2) == "class")
        || (next == SyntaxKind::L_BRACK && position_kind(hir, token + 2) == SyntaxKind::R_BRACK)
        || position_word(hir, first - 1) == "instanceof"
        || is_cast
        || is_type_argument(hir, token)
}

/// Whether a name is an argument of a generic type, as in `List<Name>`.
/// TypeScript's `isTypeArgument`: looks back at most 40 tokens, over names,
/// dots, commas, angle and square brackets only, for a `Type<` whose type
/// reaches past the name.
fn is_type_argument(hir: &BodyHir, token: isize) -> bool {
    let mut i = token - 1;
    while i >= 0 && i > token - 40 {
        let k = position_kind(hir, i);
        if k == SyntaxKind::LT && position_kind(hir, i - 1) == IDENT {
            if type_end(hir, i - 1, 0) > token {
                return true;
            }
        } else if k != IDENT
            && k != SyntaxKind::DOT
            && k != SyntaxKind::COMMA
            && k != SyntaxKind::LT
            && k != SyntaxKind::GT
            && k != SyntaxKind::L_BRACK
            && k != SyntaxKind::R_BRACK
        {
            return false;
        }
        i -= 1;
    }
    false
}

/// Index after a type reference starting at a token, or -1: a dotted name,
/// optional type arguments (each read recursively, at most 16 deep), then
/// any number of `[]`. TypeScript's `typeEnd`; `>>` is two tokens on both
/// sides, so nested arguments close.
fn type_end(hir: &BodyHir, at: isize, depth: u32) -> isize {
    if depth > 16 || position_kind(hir, at) != IDENT {
        return -1;
    }
    let mut i = at + 1;
    while position_kind(hir, i) == SyntaxKind::DOT && position_kind(hir, i + 1) == IDENT {
        i += 2;
    }
    if position_kind(hir, i) == SyntaxKind::LT {
        i += 1;
        loop {
            i = type_end(hir, i, depth + 1);
            if i < 0 {
                return -1;
            }
            if position_kind(hir, i) != SyntaxKind::COMMA {
                break;
            }
            i += 1;
        }
        if position_kind(hir, i) != SyntaxKind::GT {
            return -1;
        }
        i += 1;
    }
    while position_kind(hir, i) == SyntaxKind::L_BRACK
        && position_kind(hir, i + 1) == SyntaxKind::R_BRACK
    {
        i += 2;
    }
    i
}

fn metadata_names(object: &MetadataObject) -> impl Iterator<Item = &str> {
    std::iter::once(object.name.as_str())
        .chain(object.fields.iter().flat_map(|field| {
            std::iter::once(field.name.as_str()).chain(
                field
                    .relationship_name
                    .as_deref()
                    .into_iter()
                    .chain(field.reference_to.iter().map(String::as_str)),
            )
        }))
        .chain(object.child_relationships.iter().flat_map(|relationship| {
            [
                relationship.name.as_str(),
                relationship.child_object.as_str(),
                relationship.field.as_str(),
            ]
        }))
}

fn unit_at(layout: &WorkspaceLayout, id: (usize, usize)) -> Option<&PackageUnit> {
    layout.projects.get(id.0)?.units.get(id.1)
}

fn unit_reaches(layout: &WorkspaceLayout, from: (usize, usize), to: (usize, usize)) -> bool {
    let Some(source) = unit_at(layout, from) else {
        return false;
    };
    let follows_transitive = source.transitive_dependencies;
    let mut pending: VecDeque<_> = source.dependencies.iter().cloned().collect();
    let mut seen = HashSet::from([from]);
    while let Some(dependency) = pending.pop_front() {
        for (project_index, project) in layout.projects.iter().enumerate() {
            for (unit_index, candidate) in project.units.iter().enumerate() {
                let candidate_id = (project_index, unit_index);
                if dependency_matches(&dependency, candidate) && candidate_id != from {
                    if candidate_id == to {
                        return true;
                    }
                    if follows_transitive && seen.insert(candidate_id) {
                        pending.extend(candidate.dependencies.iter().cloned());
                    }
                }
            }
        }
    }
    false
}

fn dependency_matches(dependency: &DependencySpec, unit: &PackageUnit) -> bool {
    unit.package_name.as_deref() == Some(dependency.name.as_str())
        || dependency
            .package_id
            .as_ref()
            .is_some_and(|id| unit.package_ids.contains(id))
        || dependency
            .version_id
            .as_ref()
            .is_some_and(|id| unit.version_ids.contains(id))
}

fn matches_qualifier(key: &TypeKey, parts: &[String], namespace: Option<&str>) -> bool {
    if parts.len() == 1 {
        return key.qualified_name.len() == 1
            && key.qualified_name[0].eq_ignore_ascii_case(&parts[0]);
    }
    if key
        .qualified_name
        .iter()
        .map(String::as_str)
        .eq(parts.iter().map(String::as_str))
    {
        return true;
    }
    namespace.is_some_and(|namespace| {
        parts.len() == key.qualified_name.len() + 1
            && parts[0].eq_ignore_ascii_case(namespace)
            && key
                .qualified_name
                .iter()
                .map(String::as_str)
                .eq(parts[1..].iter().map(String::as_str))
    })
}

fn declaration_names(item: &TypeItem, names: &mut HashSet<String>) {
    type_name(item, names);
    for member in &item.members {
        names.insert(member.key.name.clone());
    }
    for super_type in &item.super_types {
        if let Some(name) = super_type.written.rsplit('.').next() {
            names.insert(name.to_ascii_lowercase());
        }
    }
}

fn type_name(item: &TypeItem, names: &mut HashSet<String>) {
    if let Some(name) = item.key.qualified_name.last() {
        names.insert(name.clone());
    }
}

fn changed_item_names(old: &TypeItem, new: &TypeItem, names: &mut HashSet<String>) {
    if old.kind != new.kind
        || old.modifiers != new.modifiers
        || old.annotations != new.annotations
        || old.super_types != new.super_types
    {
        type_name(old, names);
        type_name(new, names);
    }
    if old.kind != new.kind
        || old.modifiers != new.modifiers
        || old.annotations != new.annotations
        || old.super_types != new.super_types
    {
        declaration_names(old, names);
        declaration_names(new, names);
    }
    let old_members: HashMap<_, _> = old
        .members
        .iter()
        .map(|member| (&member.key, member))
        .collect();
    let new_members: HashMap<_, _> = new
        .members
        .iter()
        .map(|member| (&member.key, member))
        .collect();
    for (key, old_member) in &old_members {
        if new_members.get(key) != Some(old_member) {
            names.insert(old_member.key.name.clone());
        }
    }
    for (key, new_member) in &new_members {
        if old_members.get(key) != Some(new_member) {
            names.insert(new_member.key.name.clone());
        }
    }
}

fn is_renamed_type(item: &TypeItem, candidates: &HashMap<&TypeKey, &TypeItem>) -> bool {
    candidates.values().any(|candidate| {
        item.key.file == candidate.key.file
            && item.key.qualified_name.len() == candidate.key.qualified_name.len()
            && item
                .key
                .qualified_name
                .iter()
                .zip(&candidate.key.qualified_name)
                .take(item.key.qualified_name.len().saturating_sub(1))
                .all(|(left, right)| left == right)
            && item.kind == candidate.kind
            && item.super_types == candidate.super_types
            && item.modifiers == candidate.modifiers
            && item.annotations == candidate.annotations
            && item.members.len() == candidate.members.len()
            && item
                .members
                .iter()
                .zip(&candidate.members)
                .all(|(left, right)| {
                    left.key.kind == right.key.kind
                        && left.key.name == right.key.name
                        && left.key.ordinal == right.key.ordinal
                        && left.value_type == right.value_type
                        && left.params == right.params
                        && left.modifiers == right.modifiers
                        && left.annotations == right.annotations
                })
    })
}

fn canonical_type_part(index: &WorkspaceIndex, file: &str, written: &str) -> String {
    if let Some(element) = written.strip_suffix("[]") {
        return format!("list<{}>", canonical_type_part(index, file, element));
    }
    if let Some(open) = written.find('<')
        && written.ends_with('>')
    {
        let base = &written[..open];
        let args = split_type_arguments(&written[open + 1..written.len() - 1]);
        return format!(
            "{}<{}>",
            canonical_type_name(index, file, base),
            args.into_iter()
                .map(|argument| canonical_type_part(index, file, argument))
                .collect::<Vec<_>>()
                .join(",")
        );
    }
    canonical_type_name(index, file, written)
}

fn canonical_type_name(index: &WorkspaceIndex, file: &str, written: &str) -> String {
    let candidates = index.resolve_type(file, None, written);
    if candidates.len() == 1 {
        let key = &candidates[0].key;
        let (project, unit) = index.ownership(&key.file);
        let package = unit.and_then(|id| unit_at(&index.layout, id));
        let package_identity = package
            .and_then(|unit| unit.package_name.as_deref())
            .unwrap_or_else(|| project.map_or("", |project| project.root.as_str()));
        return format!(
            "{}:{}:{}",
            project.map_or("", |project| project.root.as_str()),
            package_identity,
            key.qualified_name.join(".")
        );
    }
    written
        .strip_prefix("system.")
        .or_else(|| written.strip_prefix("schema."))
        .unwrap_or(written)
        .to_owned()
}

fn split_type_arguments(arguments: &str) -> Vec<&str> {
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut parts = Vec::new();
    for (offset, character) in arguments.char_indices() {
        match character {
            '<' => depth += 1,
            '>' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(&arguments[start..offset]);
                start = offset + character.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&arguments[start..]);
    parts
}

fn interned_name_capacity(index: &WorkspaceIndex) -> usize {
    index.names.names.capacity() * size_of::<String>()
        + index.names.ids.capacity() * size_of::<(String, NameId)>()
        + index.member_ids.capacity() * size_of::<(MemberKey, MemberId)>()
        + index
            .member_ids
            .keys()
            .map(member_key_capacity_bytes)
            .sum::<usize>()
        + index
            .names
            .names
            .iter()
            .map(String::capacity)
            .sum::<usize>()
        + index.names.ids.keys().map(String::capacity).sum::<usize>()
}

fn semantic_identity_capacity(index: &WorkspaceIndex) -> usize {
    let mut bytes = index.type_ids.capacity() * size_of::<(TypeKey, TypeId)>()
        + index
            .type_ids
            .keys()
            .map(type_key_capacity_bytes)
            .sum::<usize>()
        + index.types.capacity() * size_of::<Option<IndexedType>>()
        + index.body_ids.capacity() * size_of::<(Arc<BodyKey>, BodyId)>()
        + index.body_keys.capacity() * size_of::<Arc<BodyKey>>()
        + index
            .body_keys
            .iter()
            .map(|key| size_of::<BodyKey>() + body_key_capacity_bytes(key))
            .sum::<usize>();
    for record in index.types.iter().flatten() {
        bytes += record.file.capacity() + type_item_capacity_bytes(&record.item);
    }
    for file in index.files.values() {
        bytes += file
            .bodies
            .bodies
            .keys()
            .map(body_key_capacity_bytes)
            .sum::<usize>()
            + file
                .bodies
                .positions
                .keys()
                .map(body_key_capacity_bytes)
                .sum::<usize>();
    }
    bytes
}

fn index_capacity(index: &WorkspaceIndex) -> usize {
    let mut bytes = index.by_name.capacity() * size_of::<(NameId, Vec<TypeId>)>()
        + index.files.capacity() * size_of::<(String, FileState)>();
    for ids in index.by_name.values() {
        bytes += ids.capacity() * size_of::<TypeId>();
    }
    for (path, file) in &index.files {
        bytes += path.capacity()
            + file.types.capacity() * size_of::<TypeId>()
            + file.body_names.capacity() * size_of::<(BodyId, Vec<NameId>)>()
            + file
                .body_names
                .values()
                .map(|names| names.capacity() * size_of::<NameId>())
                .sum::<usize>();
    }
    bytes
}

fn vector_summary<'a, T>(
    vectors: impl Iterator<Item = &'a Vec<T>>,
) -> (usize, usize, usize, usize, usize)
where
    T: 'a,
{
    let mut count = 0;
    let mut items = 0;
    let mut capacity = 0;
    let mut min = usize::MAX;
    let mut max = 0;
    for vector in vectors {
        count += 1;
        items += vector.len();
        capacity += vector.capacity();
        min = min.min(vector.len());
        max = max.max(vector.len());
    }
    let min = if count == 0 { 0 } else { min };
    (count, items, capacity, min, max)
}

fn dependency_capacity(index: &WorkspaceIndex) -> usize {
    let mut bytes = index.dependencies.capacity() * size_of::<(DependencyKey, DependencySet)>();
    for (dependency, dependents) in &index.dependencies {
        bytes += dependency_capacity_bytes(dependency);
        bytes += dependents.capacity() * size_of::<BodyId>();
    }
    for file in index.files.values() {
        bytes += file.body_dependencies.capacity() * size_of::<(BodyId, Vec<DependencyKey>)>();
        bytes += file
            .body_dependencies
            .values()
            .map(|dependencies| dependencies.capacity() * size_of::<DependencyKey>())
            .sum::<usize>();
    }
    bytes
}

fn dependency_capacity_bytes(dependency: &DependencyKey) -> usize {
    match dependency {
        DependencyKey::Name(_) | DependencyKey::Metadata(_) => size_of::<NameId>(),
        DependencyKey::Type(_) => size_of::<TypeId>(),
        DependencyKey::Member(_) => size_of::<MemberId>(),
    }
}

fn body_hir_capacity(index: &WorkspaceIndex) -> usize {
    index
        .files
        .values()
        .map(|file| {
            file.bodies.bodies.capacity() * size_of::<(BodyKey, BodyHir)>()
                + file
                    .bodies
                    .bodies
                    .values()
                    .map(|hir| body_hir_capacity_bytes(hir))
                    .sum::<usize>()
        })
        .sum()
}

fn source_position_capacity(index: &WorkspaceIndex) -> usize {
    index
        .files
        .values()
        .map(|file| {
            file.bodies.positions.capacity() * size_of::<(BodyKey, BodyPositions)>()
                + file
                    .bodies
                    .positions
                    .values()
                    .map(|positions| {
                        (positions.token_offsets.capacity()
                            + positions.expression_ranges.capacity() * 2
                            + positions.statement_ranges.capacity() * 2
                            + positions.name_offsets.capacity()
                            + positions.local_offsets.capacity())
                            * size_of::<u32>()
                    })
                    .sum::<usize>()
                + file.declaration_positions.types.capacity() * size_of::<(TypeKey, u32)>()
                + file.declaration_positions.members.capacity() * size_of::<(MemberKey, u32)>()
                + file.declaration_positions.type_references.capacity()
                    * size_of::<TypeReferencePosition>()
                + file
                    .declaration_positions
                    .type_references
                    .iter()
                    .map(|reference| {
                        reference.written.capacity()
                            + size_of::<TypeKey>()
                            + type_key_capacity_bytes(&reference.owner)
                    })
                    .sum::<usize>()
                + file
                    .declaration_positions
                    .types
                    .keys()
                    .map(type_key_capacity_bytes)
                    .sum::<usize>()
                + file
                    .declaration_positions
                    .members
                    .keys()
                    .map(member_key_capacity_bytes)
                    .sum::<usize>()
        })
        .sum()
}

fn type_item_capacity_bytes(item: &TypeItem) -> usize {
    item.key.file.capacity()
        + item.name.capacity()
        + item.key.qualified_name.capacity() * size_of::<String>()
        + item
            .key
            .qualified_name
            .iter()
            .map(String::capacity)
            .sum::<usize>()
        + item.super_types.capacity() * size_of::<crate::semantic::TypeRef>()
        + item
            .super_types
            .iter()
            .map(|ty| ty.written.capacity())
            .sum::<usize>()
        + item.members.capacity() * size_of::<MemberItem>()
        + item
            .members
            .iter()
            .map(|member| {
                member_key_capacity_bytes(&member.key)
                    + member.name.capacity()
                    + member.params.capacity() * size_of::<(String, crate::semantic::TypeRef)>()
                    + member
                        .params
                        .iter()
                        .map(|(name, ty)| name.capacity() + ty.written.capacity())
                        .sum::<usize>()
                    + member
                        .value_type
                        .as_ref()
                        .map_or(0, |ty| ty.written.capacity())
                    + member.modifiers.capacity() * size_of::<String>()
                    + member.modifiers.iter().map(String::capacity).sum::<usize>()
                    + member.annotations.capacity() * size_of::<(String, String)>()
                    + member
                        .annotations
                        .iter()
                        .map(|(name, args)| name.capacity() + args.capacity())
                        .sum::<usize>()
            })
            .sum::<usize>()
}

fn body_hir_capacity_bytes(hir: &BodyHir) -> usize {
    hir.tokens.capacity() * size_of::<crate::semantic::BodyToken>()
        + hir.expressions.capacity() * size_of::<crate::semantic::BodyExpression>()
        + hir.statements.capacity() * size_of::<crate::semantic::BodyStatement>()
        + hir.symbols.capacity()
        + hir.symbol_ranges.capacity() * size_of::<(u32, u32)>()
        + hir.scopes.capacity() * size_of::<crate::semantic::BodyScope>()
        + hir.names.capacity() * size_of::<crate::semantic::BodyNameUse>()
        + hir.operations.capacity() * size_of::<crate::semantic::BodyOperation>()
        + hir
            .scopes
            .iter()
            .map(|scope| scope.locals.capacity() * size_of::<crate::semantic::BodyLocal>())
            .sum::<usize>()
}

fn body_key_capacity_bytes(key: &BodyKey) -> usize {
    type_key_capacity_bytes(&key.owner) + key.name.capacity()
}

fn type_key_capacity_bytes(key: &TypeKey) -> usize {
    key.file.capacity()
        + key.qualified_name.capacity() * size_of::<String>()
        + key
            .qualified_name
            .iter()
            .map(String::capacity)
            .sum::<usize>()
}

fn member_key_capacity_bytes(key: &MemberKey) -> usize {
    type_key_capacity_bytes(&key.owner) + key.name.capacity()
}

fn positions_changed(old: Option<&FileState>, new: Option<&LoweredFile>) -> bool {
    old.zip(new).is_some_and(|(old, new)| {
        old.declaration_positions != new.declarations.positions
            || old.bodies.positions != new.bodies.positions
    })
}

fn sort_body_keys(bodies: &mut [BodyKey]) {
    bodies.sort_by(|left, right| {
        left.owner
            .file
            .cmp(&right.owner.file)
            .then_with(|| left.owner.qualified_name.cmp(&right.owner.qualified_name))
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.kind.cmp(&right.kind))
            .then_with(|| left.ordinal.cmp(&right.ordinal))
    });
}

fn normalize_layout(mut layout: WorkspaceLayout) -> WorkspaceLayout {
    for project in &mut layout.projects {
        project.root = normalize_path(&project.root);
        for unit in &mut project.units {
            unit.root = normalize_path(&unit.root);
        }
        project
            .units
            .retain(|unit| is_inside(&unit.root, &project.root));
    }
    layout
}

fn body_name_question_at(hir: &BodyHir, positions: &BodyPositions, offset: u32) -> Option<usize> {
    hir.names
        .iter()
        .zip(&positions.name_offsets)
        .enumerate()
        .find_map(|(question, (name_use, &start))| {
            let spelling = hir.symbol_text(name_use.name)?;
            if !spelling.is_ascii() {
                return None;
            }
            let end = start.checked_add(u32::try_from(spelling.len()).ok()?)?;
            (start <= offset && offset < end).then_some(question)
        })
}

fn format_member_hover(member: &MemberResolution) -> String {
    let declaration = &member.member;
    match declaration.key.kind {
        MemberKind::Method | MemberKind::Constructor => {
            let parameters = declaration
                .params
                .iter()
                .map(|(name, ty)| format!("{} {}", ty.written, name))
                .collect::<Vec<_>>()
                .join(", ");
            let prefix = if declaration.key.kind == MemberKind::Constructor {
                "constructor"
            } else {
                declaration
                    .value_type
                    .as_ref()
                    .map_or("method", |ty| ty.written.as_str())
            };
            format!("{prefix} {}({parameters})", declaration.name)
        }
        _ => format!(
            "{} {}",
            declaration
                .value_type
                .as_ref()
                .map_or("member", |ty| ty.written.as_str()),
            declaration.name
        ),
    }
}

fn normalize_path(path: &str) -> String {
    let replaced = path.replace('\\', "/");
    let absolute = replaced.starts_with('/');
    let mut components: Vec<&str> = Vec::new();
    for component in replaced.split('/') {
        if component.is_empty() || component == "." {
            continue;
        }
        match component {
            ".." if components.last().is_some_and(|last| *last != "..") => {
                components.pop();
            }
            ".." if !absolute => components.push(component),
            ".." => {}
            _ => components.push(component),
        }
    }
    let joined = components.join("/");
    if absolute {
        format!("/{joined}")
    } else {
        joined
    }
}

fn is_inside(path: &str, root: &str) -> bool {
    path == root
        || (root == "/" && path.starts_with('/'))
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use crate::positions::soql::SoqlPlace;
    use crate::syntax::Document;
    use crate::syntax::incremental::edit_with_delta;

    use super::{
        BodyLocalKind, BodyNameResolution, DefinitionLocation, DependencySpec,
        MetadataChildRelationship, MetadataField, MetadataObject, MetadataSnapshot,
        MetadataSnapshotOrigin, PackageUnit, ProjectSpec, TypeRef, UpdateKind, Visibility,
        WorkspaceIndex, WorkspaceLayout,
    };

    fn layout() -> WorkspaceLayout {
        WorkspaceLayout {
            projects: vec![
                ProjectSpec {
                    root: "/consumer".into(),
                    namespace: String::new(),
                    units: vec![PackageUnit {
                        root: "/consumer/app".into(),
                        package_name: Some("App".into()),
                        dependencies: vec![DependencySpec::name("Core")],
                        transitive_dependencies: false,
                        package_ids: vec![],
                        version_ids: vec![],
                    }],
                },
                ProjectSpec {
                    root: "/provider".into(),
                    namespace: String::new(),
                    units: vec![PackageUnit {
                        root: "/provider/core".into(),
                        package_name: Some("Core".into()),
                        dependencies: vec![],
                        transitive_dependencies: false,
                        package_ids: vec![],
                        version_ids: vec![],
                    }],
                },
            ],
        }
    }

    #[test]
    fn signature_help_excludes_instance_methods_from_static_bodies() {
        let file = "/consumer/app/StaticSignatures.cls";
        let source = concat!(
            "class Use { ",
            "public static void run() { work( ); } ",
            "public void work(Integer value) {} ",
            "public static void work(String value) {} ",
            "}"
        );
        let index = WorkspaceIndex::from_files(layout(), [(file, source)]);

        let help = index
            .signature_help_at(file, source, source.find("( )").unwrap() as u32 + 2)
            .expect("the static overload should provide signature help");

        assert_eq!(
            help.signatures
                .iter()
                .map(|signature| signature.label.as_str())
                .collect::<Vec<_>>(),
            ["void work(String value)"]
        );
    }

    #[test]
    fn signature_help_keeps_instance_overload_in_instance_body() {
        let file = "/consumer/app/Overloads.cls";
        let source = concat!(
            "class Overloads { ",
            "static void work(String value) {} ",
            "void work(Integer value) { work(1); } ",
            "}"
        );
        let index = WorkspaceIndex::from_files(layout(), [(file, source)]);
        let offset = source.find("work(1").unwrap() as u32 + "work(".len() as u32;

        let help = index
            .signature_help_at(file, source, offset)
            .expect("instance overload should remain available");

        assert_eq!(
            help.signatures
                .iter()
                .map(|signature| signature.label.as_str())
                .collect::<Vec<_>>(),
            ["void work(String value)", "void work(Integer value)"]
        );
    }

    #[test]
    fn malformed_call_updates_do_not_retain_stale_signature_help() {
        let file = "/consumer/app/Damaged.cls";
        let complete = "class Damaged { void work(Integer value) {} void run() { work(1); } }";
        let malformed = "class Damaged { void work(Integer value) {} void run() { work(1; ";
        let offset = malformed.find("work(1").unwrap() as u32 + "work(".len() as u32;
        let mut incremental = WorkspaceIndex::from_files(layout(), [(file, complete)]);

        assert!(
            incremental
                .signature_help_at(
                    file,
                    complete,
                    complete.find("work(1").unwrap() as u32 + "work(".len() as u32,
                )
                .is_some()
        );

        incremental.update_file(file, malformed);
        assert_eq!(incremental.signature_help_at(file, malformed, offset), None);

        let fresh = WorkspaceIndex::from_files(layout(), [(file, malformed)]);
        assert_eq!(fresh.signature_help_at(file, malformed, offset), None);

        incremental.update_file(file, complete);
        assert!(
            incremental
                .signature_help_at(
                    file,
                    complete,
                    complete.find("work(1").unwrap() as u32 + "work(".len() as u32,
                )
                .is_some()
        );
    }

    #[test]
    fn initial_parallel_indexing_is_deterministic_after_serial_merge() {
        let files = [
            (
                "/consumer/app/Client.cls",
                "class Client { void run() { Shared.make(); } }",
            ),
            (
                "/provider/core/Shared.cls",
                "class Shared { static void make() {} }",
            ),
            (
                "/consumer/app/Other.cls",
                "class Other { void run() { Integer value = 1; } }",
            ),
        ];
        let first = WorkspaceIndex::from_files(layout(), files.iter().copied());
        let second = WorkspaceIndex::from_files(layout(), files.iter().copied());

        assert_eq!(first.snapshot(), second.snapshot());
        assert_eq!(first.dependency_stats(), second.dependency_stats());
    }

    #[test]
    fn syntax_delta_reuses_unedited_bodies_and_matches_fresh_lowering() {
        let file = "/consumer/app/Delta.cls";
        let source = "class Delta { void a() { Integer x = 1; x++; } void b() { String y = 'x'; y += 'z'; } }";
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        let mut document = Document::open(source.to_string());
        let edit_at = document.text.find("x++;").unwrap() as u32;
        let (how, delta) = edit_with_delta(&mut document, edit_at, edit_at + 1, "y");
        assert!(matches!(
            how,
            crate::syntax::incremental::Reparse::Block { .. }
        ));

        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.lowered_bodies, 1);
        assert_eq!(report.metrics.reused_bodies, 1);

        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
        assert_eq!(
            incremental.body_hir(
                &incremental
                    .body_keys()
                    .into_iter()
                    .find(|key| key.name == "b")
                    .unwrap(),
            ),
            fresh.body_hir(
                &fresh
                    .body_keys()
                    .into_iter()
                    .find(|key| key.name == "b")
                    .unwrap(),
            ),
        );
    }

    #[test]
    fn syntax_delta_falls_back_for_signature_and_malformed_edits() {
        let file = "/consumer/app/Fallback.cls";
        let source = "class Fallback { void a() { Integer x = 1; x++; } void b() {} }";
        for (needle, replacement) in [("void a", "void c"), ("x++;", "/*")] {
            let mut incremental = WorkspaceIndex::new(layout());
            incremental.update_file(file, source);
            let mut document = Document::open(source.to_string());
            let at = document.text.find(needle).unwrap() as u32;
            let end = if replacement == "/*" {
                at + needle.len() as u32
            } else {
                at + 4
            };
            let (how, delta) = edit_with_delta(&mut document, at, end, replacement);
            assert!(
                matches!(how, crate::syntax::incremental::Reparse::Full),
                "{needle}: {how:?}"
            );
            let report = incremental.update_file_with_syntax_delta(
                file,
                &document.text,
                &document.tree,
                &document.utf16,
                delta,
            );
            assert_eq!(report.metrics.reused_bodies, 0);
            assert_eq!(report.metrics.lowered_bodies, 0);
            let mut fresh = WorkspaceIndex::new(layout());
            fresh.update_file(file, &document.text);
            assert_eq!(incremental.snapshot(), fresh.snapshot());
        }
    }

    #[test]
    fn syntax_delta_reuses_bodies_for_return_type_declaration_edits() {
        let file = "/consumer/app/DeclarationReuse.cls";
        let source = "class DeclarationReuse { Integer first() { return 1; } String second() { return 'x'; } }";
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        let mut document = Document::open(source.to_string());
        let at = document.text.find("Integer").unwrap() as u32;
        let (how, delta) = edit_with_delta(&mut document, at, at + 7, "Long");
        assert!(matches!(
            how,
            crate::syntax::incremental::Reparse::Full
                | crate::syntax::incremental::Reparse::Block { .. }
        ));

        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.reused_bodies, 2);
        assert_eq!(report.metrics.lowered_bodies, 0);

        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
    }

    #[test]
    fn declaration_body_reuse_does_not_skip_signature_invalidation() {
        let provider = "/provider/core/Provider.cls";
        let client = "/consumer/app/Client.cls";
        let source = "class Provider { Integer make() { return 1; } }";
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(provider, source);
        incremental.update_file(client, "class Client { void run() { Provider.make(); } }");

        let mut document = Document::open(source.to_string());
        let at = document.text.find("Integer").unwrap() as u32;
        let (_how, delta) = edit_with_delta(&mut document, at, at + 7, "Long");
        let report = incremental.update_file_with_syntax_delta(
            provider,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.reused_bodies, 1);
        assert_eq!(report.metrics.lowered_bodies, 0);
        assert!(
            report
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );

        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(provider, &document.text);
        fresh.update_file(client, "class Client { void run() { Provider.make(); } }");
        assert_eq!(incremental.snapshot(), fresh.snapshot());
    }

    #[test]
    fn declaration_body_reuse_rejects_parameter_changes() {
        let file = "/consumer/app/ParameterChange.cls";
        let source = "class ParameterChange { Integer make(Integer value) { return value; } }";
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        let mut document = Document::open(source.to_string());
        let at = document.text.find("value").unwrap() as u32;
        let (_how, delta) = edit_with_delta(&mut document, at, at + 5, "input");
        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.reused_bodies, 0);
        assert_eq!(report.metrics.lowered_bodies, 0);
        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
    }

    #[test]
    fn syntax_delta_falls_back_for_brace_balanced_malformed_body() {
        let file = "/consumer/app/MalformedBody.cls";
        let source = "class MalformedBody { void a() { Integer x = 1; x++; } void b() {} }";
        let mut document = Document::open(source.to_string());
        let at = document.text.find("x++;").unwrap() as u32;
        let (how, delta) = edit_with_delta(&mut document, at, at + 4, "x = ;");
        assert!(matches!(how, crate::syntax::incremental::Reparse::Full));
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.reused_bodies, 0);
        assert_eq!(report.metrics.lowered_bodies, 0);
        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
    }

    #[test]
    fn incomplete_method_repair_matches_a_fresh_workspace() {
        let file = "/consumer/app/Incomplete.cls";
        let source = "class Incomplete { void broken() { if (ready { work(); }";
        let updated = format!("{source} }}");
        let mut document = Document::open(source.to_string());
        let at = document.text.encode_utf16().count() as u32;
        let (how, delta) = edit_with_delta(&mut document, at, at, " }");
        assert!(matches!(how, crate::syntax::incremental::Reparse::Full));
        assert!(delta.full_reparse);

        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );

        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &updated);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
    }

    #[test]
    fn syntax_delta_reuses_bodies_for_width_changing_body_edits() {
        let file = "/consumer/app/Width.cls";
        let source =
            "class Width { void a() { Integer x = 1; x++; } void b() { Integer y = 2; y++; } }";
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        let mut document = Document::open(source.to_string());
        let at = document.text.find("x++;").unwrap() as u32;
        let (how, delta) = edit_with_delta(&mut document, at, at, "/* changed */");
        assert!(matches!(
            how,
            crate::syntax::incremental::Reparse::Block { .. }
        ));

        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.reused_bodies, 1);
        assert_eq!(report.metrics.lowered_bodies, 1);

        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
        let use_offset = document.text.rfind("y++;").unwrap() as u32;
        assert_eq!(
            incremental.definition_at(file, use_offset),
            fresh.definition_at(file, use_offset),
        );
        assert_eq!(
            incremental.declaration_positions(file),
            fresh.declaration_positions(file),
        );
    }

    #[test]
    fn syntax_delta_shifts_multiple_later_bodies_and_utf16_positions() {
        let file = "/consumer/app/Shift.cls";
        let source = "class Shift { void before() { Integer a = 1; a++; } void changed() { Integer b = 2; b++; } void afterOne() { Integer c = 3; c++; } void afterTwo() { Integer d = 4; d++; } }";
        let mut incremental = WorkspaceIndex::new(layout());
        incremental.update_file(file, source);
        let mut document = Document::open(source.to_string());
        let edit_at = document.text.find("b++;").unwrap() as u32;
        let inserted = "/*😀*/ ";
        let (how, delta) = edit_with_delta(&mut document, edit_at, edit_at, inserted);
        assert!(matches!(
            how,
            crate::syntax::incremental::Reparse::Block { .. }
        ));
        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.lowered_bodies, 1);
        assert_eq!(report.metrics.reused_bodies, 3);

        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
        assert_eq!(
            incremental.declaration_positions(file),
            fresh.declaration_positions(file),
        );
        for needle in ["c++;", "d++;"] {
            let offset = document.text.find(needle).unwrap() as u32;
            assert_eq!(
                incremental.definition_at(file, offset),
                fresh.definition_at(file, offset),
            );
        }

        let remove_at = document.text.find(inserted).unwrap() as u32;
        let (how, delta) = edit_with_delta(
            &mut document,
            remove_at,
            remove_at + inserted.len() as u32,
            "",
        );
        assert!(matches!(
            how,
            crate::syntax::incremental::Reparse::Block { .. }
        ));
        let report = incremental.update_file_with_syntax_delta(
            file,
            &document.text,
            &document.tree,
            &document.utf16,
            delta,
        );
        assert_eq!(report.metrics.lowered_bodies, 1);
        assert_eq!(report.metrics.reused_bodies, 3);
        let mut fresh = WorkspaceIndex::new(layout());
        fresh.update_file(file, &document.text);
        assert_eq!(incremental.snapshot(), fresh.snapshot());
        assert_eq!(
            incremental.declaration_positions(file),
            fresh.declaration_positions(file),
        );
    }

    #[test]
    fn projects_importable_aura_methods_without_retaining_a_second_index() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_file(
            "/provider/core/Ctrl.cls",
            "global class Ctrl { @AuraEnabled global static String hello(Integer value) { return ''; } }",
        );

        let methods = index.importable_methods("/consumer");

        assert_eq!(methods.len(), 1);
        assert_eq!(methods[0].module, "@salesforce/apex/Ctrl.hello");
        assert_eq!(methods[0].owner.file, "/provider/core/Ctrl.cls");
        assert_eq!(methods[0].method.name, "hello");
        assert_eq!(methods[0].method.params[0].1.written, "Integer");
    }

    #[test]
    fn projects_resolved_declaration_types_without_exposing_type_ids() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_file(
            "/provider/core/Shared.cls",
            "public class Shared { public String value; }",
        );

        let resolved = index.resolve_declaration_types("/consumer/app/Client.cls", "Shared");

        assert_eq!(resolved.len(), 1);
        assert_eq!(
            resolved[0].declaration.key.file,
            "/provider/core/Shared.cls"
        );
        assert_eq!(resolved[0].visibility, Visibility::Declared);
    }

    #[test]
    fn resolves_visible_types_and_preserves_interned_identity_on_position_edits() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_file(
            "/consumer/app/Client.cls",
            "class Client { void run() { Shared.make(); } }",
        );
        index.update_file("/provider/core/Shared.cls", "class Shared {}");

        let before = index.resolve_type("/consumer/app/Client.cls", None, "shared");
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].visibility, Visibility::Declared);
        let id = before[0].id;
        let names_before = index.interned_name_count();

        let update = index.update_file("/provider/core/Shared.cls", "\n\nclass Shared { }\n");
        let after = index.resolve_type("/consumer/app/Client.cls", None, "Shared");
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, id);
        assert_eq!(update.kind, UpdateKind::PositionsOnly);
        assert_eq!(update.invalidated_bodies, Vec::new());
        assert_eq!(index.interned_name_count(), names_before);
    }

    #[test]
    fn reports_position_independent_work_unchanged_by_an_edit() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Client.cls";
        index.update_file(file, "class Client { void run() { Shared.make(); } }");

        let update = index.update_file(
            file,
            "class Client { void run() { Shared.make(); /* moved */ } }",
        );

        assert_eq!(update.kind, UpdateKind::PositionsOnly);
        assert_eq!(update.metrics.total_declarations, 1);
        assert_eq!(update.metrics.unchanged_declarations, 1);
        assert_eq!(update.metrics.total_bodies, 1);
        assert_eq!(update.metrics.unchanged_bodies, 1);
    }

    #[test]
    fn nested_type_visibility_requires_every_enclosing_type_to_be_visible() {
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![
                ProjectSpec {
                    root: "/managed".into(),
                    namespace: "mgd".into(),
                    units: vec![PackageUnit {
                        root: "/managed/src".into(),
                        package_name: Some("Managed".into()),
                        ..PackageUnit::default()
                    }],
                },
                ProjectSpec {
                    root: "/peer".into(),
                    namespace: "mgd".into(),
                    units: vec![PackageUnit {
                        root: "/peer/src".into(),
                        package_name: Some("Peer".into()),
                        ..PackageUnit::default()
                    }],
                },
                ProjectSpec {
                    root: "/foreign".into(),
                    namespace: "ext".into(),
                    units: vec![PackageUnit {
                        root: "/foreign/src".into(),
                        package_name: Some("Foreign".into()),
                        ..PackageUnit::default()
                    }],
                },
            ],
        });
        index.update_file(
            "/managed/src/Bags.cls",
            "public class Bag { global class GlobalIn {} } \
             @NamespaceAccessible public class SharedBag { \
               @NamespaceAccessible public class SharedIn {} \
             } \
             public class OuterRestricted { \
               @NamespaceAccessible public class SharedInner {} \
             } \
             global class WideBag { private class SecretIn {} } \
             global class OpenBag { global class OpenIn {} }",
        );

        assert!(
            index
                .resolve_type("/foreign/src/Use.cls", None, "mgd.Bag.GlobalIn")
                .is_empty(),
            "a globally visible inner type cannot widen its public outer type"
        );
        assert_eq!(
            index
                .resolve_type("/peer/src/Use.cls", None, "mgd.SharedBag.SharedIn")
                .len(),
            1,
            "namespace access on both declarations permits a same-namespace peer"
        );
        assert!(
            index
                .resolve_type("/peer/src/Use.cls", None, "mgd.OuterRestricted.SharedInner")
                .is_empty(),
            "namespace access on an inner type cannot widen its public outer type"
        );
        assert!(
            index
                .resolve_type("/foreign/src/Use.cls", None, "mgd.WideBag.SecretIn")
                .is_empty(),
            "a private inner type stays private inside a global outer type"
        );
        assert_eq!(
            index
                .resolve_type("/foreign/src/Use.cls", None, "mgd.OpenBag.OpenIn")
                .len(),
            1,
            "globally visible enclosing and inner types remain visible cross-namespace"
        );
    }

    #[test]
    fn host_package_layout_resolves_declared_namespaced_dependencies() {
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![
                ProjectSpec {
                    root: "/consumer".into(),
                    namespace: String::new(),
                    units: vec![PackageUnit {
                        root: "/consumer/app".into(),
                        package_name: Some("App".into()),
                        dependencies: vec![DependencySpec::name("Core")],
                        ..PackageUnit::default()
                    }],
                },
                ProjectSpec {
                    root: "/provider".into(),
                    namespace: "acme".into(),
                    units: vec![PackageUnit {
                        root: "/provider/core".into(),
                        package_name: Some("Core".into()),
                        ..PackageUnit::default()
                    }],
                },
            ],
        });
        index.update_file(
            "/consumer/app/Client.cls",
            "class Client { void run() { acme.Shared value; } }",
        );
        index.update_file(
            "/provider/core/Api.cls",
            "global class Shared { global static void call() {} }",
        );

        let visible = index.resolve_type("/consumer/app/Client.cls", None, "acme.Shared");
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].visibility, Visibility::Declared);
    }

    #[test]
    fn name_changes_invalidate_bodies_that_used_present_or_missing_names() {
        let mut index = WorkspaceIndex::new(layout());
        let client = "/consumer/app/Client.cls";
        let shared = "/provider/core/Shared.cls";
        index.update_file(client, "class Client { void run() { FutureType.make(); } }");
        index.update_file(
            "/consumer/app/Unrelated.cls",
            "class Unrelated { void run() { OtherType.call(); } }",
        );

        let added = index.update_file(shared, "class FutureType {}");
        assert_eq!(added.invalidated_bodies.len(), 1);
        assert_eq!(added.invalidated_bodies[0].owner.file, client);
        assert_eq!(index.resolve_type(client, None, "FutureType").len(), 1);

        let removed = index.remove_file(shared);
        assert_eq!(removed.invalidated_bodies.len(), 1);
        assert_eq!(index.resolve_type(client, None, "FutureType"), Vec::new());
    }

    #[test]
    fn renaming_a_type_does_not_invalidate_unrelated_bodies_using_its_member_name() {
        let mut index = WorkspaceIndex::new(layout());
        let shared = "/provider/core/Shared.cls";
        let client = "/consumer/app/Client.cls";
        let unrelated = "/consumer/app/Unrelated.cls";
        index.update_file(shared, "class Shared { void make() {} }");
        index.update_file(client, "class Client { void run() { Shared.make(); } }");
        index.update_file(unrelated, "class Unrelated { void run() { make(); } }");

        let update = index.update_file(shared, "class Renamed { void make() {} }");

        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
        assert!(
            update
                .invalidated_bodies
                .iter()
                .all(|body| body.owner.file != unrelated)
        );
    }

    #[test]
    fn type_visibility_changes_invalidate_bodies_that_may_resolve_its_members() {
        let mut index = WorkspaceIndex::new(layout());
        let shared = "/provider/core/Shared.cls";
        let client = "/consumer/app/Client.cls";
        index.update_file(shared, "public class Shared { void invoke() {} }");
        index.update_file(client, "class Client { void run() { Shared.invoke(); } }");

        let update = index.update_file(shared, "global class Shared { void invoke() {} }");

        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
    }

    #[test]
    fn incremental_file_replacement_matches_a_fresh_workspace_index() {
        let layout = layout();
        let mut incremental = WorkspaceIndex::new(layout.clone());
        let client = "/consumer/app/Client.cls";
        let shared = "/provider/core/Shared.cls";
        incremental.update_file(client, "class Client { void run() { Shared.make(); } }");
        incremental.update_file(shared, "class Shared { void make() {} }");
        incremental.update_file(
            client,
            "class Client { void run() { Shared.make(); } void next() {} }",
        );
        let fresh = WorkspaceIndex::from_files(
            layout.clone(),
            [
                (
                    client,
                    "class Client { void run() { Shared.make(); } void next() {} }",
                ),
                (shared, "class Shared { void make() {} }"),
            ],
        );

        assert_eq!(incremental.snapshot(), fresh.snapshot());
        assert_eq!(
            incremental.resolve_type(client, None, "Shared"),
            fresh.resolve_type(client, None, "Shared")
        );

        incremental.remove_file(shared);
        let fresh_without_shared = WorkspaceIndex::from_files(
            layout,
            [(
                client,
                "class Client { void run() { Shared.make(); } void next() {} }",
            )],
        );
        assert_eq!(incremental.snapshot(), fresh_without_shared.snapshot());
        assert_eq!(
            incremental.resolve_type(client, None, "Shared"),
            fresh_without_shared.resolve_type(client, None, "Shared")
        );
        assert_eq!(
            incremental.dependency_stats(),
            fresh_without_shared.dependency_stats()
        );
    }

    #[test]
    fn declaration_changes_do_not_preserve_stale_inherited_dependencies() {
        let mut index = WorkspaceIndex::new(layout());
        let base = "/consumer/app/Base.cls";
        let other = "/consumer/app/Other.cls";
        let child = "/consumer/app/Child.cls";
        index.update_file(base, "public class Base { public void invoke() {} }");
        index.update_file(other, "public class Other { public void invoke() {} }");
        index.update_file(
            child,
            "public class Child extends Base { void run() { invoke(); } }",
        );
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.owner.file == child && body.name == "run")
            .unwrap();
        let question = index
            .body_hir(&body)
            .unwrap()
            .names
            .iter()
            .position(|name| {
                index.body_hir(&body).unwrap().symbol_text(name.name) == Some("invoke")
            })
            .unwrap();
        let BodyNameResolution::Members(before) = index.resolve_body_name(&body, question) else {
            panic!("the inherited call should resolve before the edit");
        };
        assert_eq!(before[0].owner.qualified_name.last().unwrap(), "base");

        index.update_file(
            child,
            "public class Child extends Other { void run() { invoke(); } }",
        );

        let body = index
            .body_keys()
            .into_iter()
            .find(|candidate| candidate.owner.file == child && candidate.name == "run")
            .unwrap();
        let hir = index.body_hir(&body).unwrap();
        let question = hir
            .names
            .iter()
            .position(|name| hir.symbol_text(name.name) == Some("invoke"))
            .unwrap();
        let BodyNameResolution::Members(after) = index.resolve_body_name(&body, question) else {
            panic!("the inherited call should resolve after the edit");
        };
        assert_eq!(after[0].owner.qualified_name.last().unwrap(), "other");
    }

    #[test]
    fn split_initial_batches_defer_dependencies_until_a_semantic_edit() {
        let client = "/consumer/app/Client.cls";
        let shared = "/provider/core/Shared.cls";
        let mut index = WorkspaceIndex::new(layout());

        index.index_files([(client, "class Client { void run() { Shared.make(); } }")]);
        index.index_files([(shared, "class Shared { void make() {} }")]);

        assert_eq!(index.dependency_stats().bodies, 0);
        assert_eq!(index.resolve_type(client, None, "Shared").len(), 1);

        let update = index.update_file(shared, "class Shared { void make(Integer value) {} }");
        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
        assert!(index.dependency_stats().bodies > 0);
    }

    #[test]
    fn first_body_only_edit_skips_global_dependency_preparation() {
        let client = "/consumer/app/Client.cls";
        let provider = "/provider/core/Shared.cls";
        let mut index = WorkspaceIndex::new(layout());
        index.index_files([
            (
                client,
                "class Client { void run() { Shared.make(); Integer x = 1; } }",
            ),
            (provider, "class Shared { void make() {} }"),
        ]);

        let report = index.update_file(
            client,
            "class Client { void run() { Shared.make(); Integer x = 2; } }",
        );
        assert_eq!(report.metrics.dependency_prepare_micros, 0);
        assert_eq!(report.metrics.dependency_prepared_bodies, 0);
        assert_eq!(report.metrics.dependency_prepared_edges, 0);

        let report = index.update_file(provider, "class Shared { void make(Integer value) {} }");
        assert!(report.metrics.dependency_prepared_bodies > 0);
        assert!(
            report
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
    }

    #[test]
    fn initial_layout_does_not_dirty_an_empty_workspace() {
        let client = "/consumer/app/Client.cls";
        let provider = "/provider/core/Shared.cls";
        let mut index = WorkspaceIndex::new(layout());

        assert_eq!(index.set_layout(layout()).len(), 0);
        index.index_files([
            (
                client,
                "class Client { void run() { Shared.make(); Integer x = 1; } }",
            ),
            (provider, "class Shared { void make() {} }"),
        ]);

        let report = index.update_file(
            client,
            "class Client { void run() { Shared.make(); Integer x = 2; } }",
        );
        assert_eq!(report.metrics.dependency_prepare_micros, 0);
        assert_eq!(report.metrics.dependency_prepared_bodies, 0);
        assert_eq!(report.metrics.dependency_prepared_edges, 0);
    }

    #[test]
    fn partial_dependencies_replace_body_edges_before_later_declaration_edits() {
        let client = "/consumer/app/Client.cls";
        let old_provider = "/provider/core/Old.cls";
        let new_provider = "/provider/core/New.cls";
        let mut index = WorkspaceIndex::new(layout());
        index.index_files([
            (
                client,
                "class Client { void run() { Old.make(); Integer x = 1; } }",
            ),
            (old_provider, "class Old { void make() {} }"),
            (new_provider, "class New { void make() {} }"),
        ]);

        let report = index.update_file(
            client,
            "class Client { void run() { New.make(); Integer x = 1; } }",
        );
        assert_eq!(report.metrics.dependency_prepare_micros, 0);

        let old_change =
            index.update_file(old_provider, "class Old { void make(Integer value) {} }");
        assert!(
            old_change
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );

        let old_change_again =
            index.update_file(old_provider, "class Old { void make(String value) {} }");
        assert!(
            old_change_again
                .invalidated_bodies
                .iter()
                .all(|body| body.owner.file != client)
        );

        let new_change =
            index.update_file(new_provider, "class New { void make(Integer value) {} }");
        assert!(
            new_change
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
    }

    #[test]
    fn partial_dependencies_prepare_before_metadata_changes() {
        let file = "/consumer/app/MetadataUse.cls";
        let mut index = WorkspaceIndex::new(layout());
        index.index_files([(
            file,
            "class MetadataUse { void run() { Account.Id; Integer x = 1; } }",
        )]);

        let report = index.update_file(
            file,
            "class MetadataUse { void run() { Account.Name; Integer x = 1; } }",
        );
        assert_eq!(report.metrics.dependency_prepare_micros, 0);

        let invalidated = index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: vec![MetadataField {
                name: "Name".to_owned(),
                metadata_type: Some("Text".to_owned()),
                apex_type: Some("String".to_owned()),
                reference_to: Vec::new(),
                relationship_name: None,
                file: "/consumer/objects/Account/fields/Name.field-meta.xml".to_owned(),
                offset: 0,
            }],
        });
        assert!(invalidated.iter().any(|body| body.owner.file == file));
    }

    #[test]
    fn partial_dependencies_rebuild_after_layout_before_cross_project_edits() {
        let client = "/consumer/app/Client.cls";
        let provider = "/provider/core/Shared.cls";
        let initial_layout = layout();
        let mut index = WorkspaceIndex::new(initial_layout.clone());
        index.index_files([
            (
                client,
                "class Client { void run() { Shared.make(); Integer x = 1; } }",
            ),
            (provider, "class Shared { void make() {} }"),
        ]);

        let report = index.update_file(
            client,
            "class Client { void run() { Shared.make(); Integer x = 2; } }",
        );
        assert_eq!(report.metrics.dependency_prepare_micros, 0);

        let invalidated = index.set_layout(initial_layout);
        assert!(invalidated.iter().any(|body| body.owner.file == client));

        let provider_change =
            index.update_file(provider, "class Shared { void make(Integer value) {} }");
        assert!(
            provider_change
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
    }

    #[test]
    fn partial_dependencies_follow_cross_project_visibility_add_and_remove() {
        let client = "/consumer/app/Client.cls";
        let provider = "/provider/core/Shared.cls";
        let mut without_dependency = layout();
        without_dependency.projects[0].units[0].dependencies.clear();
        let mut index = WorkspaceIndex::new(without_dependency.clone());
        index.index_files([
            (
                client,
                "class Client { void run() { Shared.make(); Integer x = 1; } }",
            ),
            (provider, "class Shared { void make() {} }"),
        ]);
        index.update_file(
            client,
            "class Client { void run() { Shared.make(); Integer x = 2; } }",
        );

        let with_dependency = layout();
        let invalidated = index.set_layout(with_dependency.clone());
        assert!(invalidated.iter().any(|body| body.owner.file == client));
        assert_eq!(
            index.resolve_type(client, None, "Shared")[0].visibility,
            Visibility::Declared
        );

        let mut fresh = WorkspaceIndex::from_files(
            with_dependency.clone(),
            [
                (
                    client,
                    "class Client { void run() { Shared.make(); Integer x = 2; } }",
                ),
                (provider, "class Shared { void make() {} }"),
            ],
        );
        assert_eq!(
            index.resolve_type(client, None, "Shared"),
            fresh.resolve_type(client, None, "Shared")
        );

        let without_dependency_for_fresh = without_dependency.clone();
        index.set_layout(without_dependency);
        assert_eq!(
            index.resolve_type(client, None, "Shared")[0].visibility,
            Visibility::Undeclared
        );
        fresh = WorkspaceIndex::from_files(
            without_dependency_for_fresh,
            [
                (
                    client,
                    "class Client { void run() { Shared.make(); Integer x = 2; } }",
                ),
                (provider, "class Shared { void make() {} }"),
            ],
        );
        assert_eq!(
            index.resolve_type(client, None, "Shared"),
            fresh.resolve_type(client, None, "Shared")
        );
    }

    #[test]
    fn index_files_after_partial_dependencies_rebuilds_before_later_edits() {
        let client = "/consumer/app/Client.cls";
        let provider = "/provider/core/Shared.cls";
        let mut index = WorkspaceIndex::new(layout());
        index.index_files([
            (
                client,
                "class Client { void run() { Shared.make(); Integer x = 1; } }",
            ),
            (provider, "class Shared { void make() {} }"),
        ]);
        index.update_file(
            client,
            "class Client { void run() { Shared.make(); Integer x = 2; } }",
        );

        index.index_files([("/consumer/app/Added.cls", "class Added { void run() {} }")]);
        let update = index.update_file(provider, "class Shared { void make(Integer value) {} }");
        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
    }

    #[test]
    fn position_only_edit_does_not_construct_deferred_dependencies() {
        let file = "/consumer/app/Client.cls";
        let mut index = WorkspaceIndex::new(layout());
        index.index_files([(file, "class Client { void run() {} }")]);

        let update = index.update_file(file, "\nclass Client { void run() {} }\n");

        assert_eq!(update.kind, UpdateKind::PositionsOnly);
        assert_eq!(index.dependency_stats().bodies, 0);
    }

    #[test]
    fn typed_member_dependencies_avoid_same_named_unrelated_bodies() {
        let mut index = WorkspaceIndex::new(layout());
        let shared = "/consumer/app/Shared.cls";
        let other = "/consumer/app/Other.cls";
        let client = "/consumer/app/Client.cls";
        let unrelated = "/consumer/app/Unrelated.cls";
        index.update_file(shared, "class Shared { void make() {} }");
        index.update_file(other, "class Other { void make() {} }");
        index.update_file(client, "class Client { void run() { Shared.make(); } }");
        index.update_file(
            unrelated,
            "class Unrelated { void run() { Other.make(); } }",
        );

        let update = index.update_file(shared, "class Shared { void make(Integer value) {} }");
        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
        assert!(
            update
                .invalidated_bodies
                .iter()
                .all(|body| body.owner.file != unrelated)
        );
        assert!(index.dependency_stats().edges >= 4);
    }

    #[test]
    fn equally_visible_duplicate_names_remain_ambiguous() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_file("/consumer/app/First.cls", "class Shared {}");
        index.update_file("/consumer/app/Second.cls", "class Shared {}");

        let result = index.resolve_type("/consumer/app/Client.cls", None, "Shared");
        assert_eq!(result.len(), 2);
        assert!(
            result
                .iter()
                .all(|candidate| candidate.visibility == Visibility::Own)
        );
    }

    #[test]
    fn lexical_inner_types_resolve_before_top_level_candidates() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_file(
            "/consumer/app/Outer.cls",
            "class Outer { class Inner {} void run() {} }",
        );
        let outer = index
            .snapshot()
            .types
            .into_iter()
            .find(|item| item.key.qualified_name == ["outer"])
            .unwrap()
            .key;
        index.update_file("/provider/core/Inner.cls", "class Inner {}");

        let result = index.resolve_type("/consumer/app/Outer.cls", Some(&outer), "Inner");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].key.qualified_name, ["outer", "inner"]);
        assert_eq!(result[0].visibility, Visibility::Own);
    }

    #[test]
    fn package_visibility_honors_transitive_dependency_configuration() {
        let mut transitive_layout = WorkspaceLayout {
            projects: vec![
                ProjectSpec {
                    root: "/consumer".into(),
                    namespace: String::new(),
                    units: vec![PackageUnit {
                        root: "/consumer/app".into(),
                        package_name: Some("App".into()),
                        dependencies: vec![DependencySpec::name("Middle")],
                        transitive_dependencies: true,
                        ..PackageUnit::default()
                    }],
                },
                ProjectSpec {
                    root: "/provider".into(),
                    namespace: String::new(),
                    units: vec![
                        PackageUnit {
                            root: "/provider/middle".into(),
                            package_name: Some("Middle".into()),
                            dependencies: vec![DependencySpec::name("Core")],
                            ..PackageUnit::default()
                        },
                        PackageUnit {
                            root: "/provider/core".into(),
                            package_name: Some("Core".into()),
                            ..PackageUnit::default()
                        },
                    ],
                },
            ],
        };
        let mut index = WorkspaceIndex::new(transitive_layout.clone());
        index.update_file("/provider/core/Shared.cls", "class Shared {}");
        let resolved = index.resolve_type("/consumer/app/Client.cls", None, "Shared");
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].visibility, Visibility::Declared);

        transitive_layout.projects[0].units[0].transitive_dependencies = false;
        let mut direct_only = WorkspaceIndex::new(transitive_layout);
        direct_only.update_file("/provider/core/Shared.cls", "class Shared {}");
        let unresolved_as_declared =
            direct_only.resolve_type("/consumer/app/Client.cls", None, "Shared");
        assert_eq!(unresolved_as_declared.len(), 1);
        assert_eq!(unresolved_as_declared[0].visibility, Visibility::Undeclared);
    }

    #[test]
    fn a_layout_change_invalidates_all_body_answers() {
        let initial_layout = layout();
        let mut index = WorkspaceIndex::new(initial_layout.clone());
        let file = "/consumer/app/Client.cls";
        index.update_file(file, "class Client { void run() { Missing.call(); } }");

        let mut changed_layout = initial_layout.clone();
        changed_layout.projects[0].units[0].dependencies = vec![DependencySpec::name("Core")];
        let invalidated = index.set_layout(changed_layout.clone());

        assert_eq!(invalidated.len(), 1);
        assert_eq!(invalidated[0].name, "run");

        let fresh = WorkspaceIndex::from_files(
            changed_layout,
            [(file, "class Client { void run() { Missing.call(); } }")],
        );
        assert_eq!(index.snapshot(), fresh.snapshot());
        assert_eq!(
            index.resolve_type(file, None, "Missing"),
            fresh.resolve_type(file, None, "Missing")
        );
    }

    #[test]
    fn paths_use_component_boundaries_and_reject_units_outside_project_roots() {
        let layout = WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/w".into(),
                namespace: String::new(),
                units: vec![
                    PackageUnit {
                        root: "/w/src".into(),
                        package_name: Some("Inside".into()),
                        ..PackageUnit::default()
                    },
                    PackageUnit {
                        root: "/w-escape".into(),
                        package_name: Some("Outside".into()),
                        ..PackageUnit::default()
                    },
                ],
            }],
        };
        let mut index = WorkspaceIndex::new(layout);
        index.update_file("/w-escape/Hidden.cls", "class Hidden {}");
        index.update_file("/w/src/Visible.cls", "class Visible {}");

        assert_eq!(
            index.resolve_type("/w/src/Client.cls", None, "Hidden")[0].visibility,
            Visibility::Undeclared
        );
        assert_eq!(
            index.resolve_type("/w/src/Client.cls", None, "Visible")[0].visibility,
            Visibility::Own
        );
    }

    #[test]
    fn changed_member_signatures_invalidate_only_bodies_that_mention_the_name() {
        let mut index = WorkspaceIndex::new(layout());
        let client = "/consumer/app/Client.cls";
        let unrelated = "/consumer/app/Unrelated.cls";
        let shared = "/provider/core/Shared.cls";
        index.update_file(client, "class Client { void run() { Shared.make(); } }");
        index.update_file(
            unrelated,
            "class Unrelated { void run() { OtherType.call(); } }",
        );
        index.update_file(shared, "class Shared { void make() {} }");

        let update = index.update_file(
            shared,
            "class Shared { void make() {} void make(String arg) {} }",
        );

        assert_eq!(update.kind, UpdateKind::SemanticChange);
        assert_eq!(update.invalidated_bodies.len(), 2);
        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == client)
        );
        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.owner.file == shared)
        );
        assert!(
            update
                .invalidated_bodies
                .iter()
                .all(|body| body.owner.file != unrelated)
        );
    }

    #[test]
    fn body_name_questions_resolve_visible_parameters_and_nested_locals() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Scopes.cls";
        index.update_file(
            file,
            "class Scopes { void run(String parameter) { Integer outer = parameter.length(); { Integer inner = outer; consume(inner); } consume(inner); } }",
        );
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        let hir = index.body_hir(&body).unwrap();
        let question = |name: &str, occurrence: usize| {
            hir.names
                .iter()
                .enumerate()
                .filter(|(_, candidate)| hir.symbol_text(candidate.name) == Some(name))
                .nth(occurrence)
                .map(|(index, _)| index)
                .unwrap()
        };

        let parameter = index
            .resolve_local(&body, question("parameter", 0))
            .unwrap();
        assert_eq!(parameter.kind, BodyLocalKind::Parameter);
        let outer = index.resolve_local(&body, question("outer", 0)).unwrap();
        assert_eq!(outer.scope, 0);
        let inner = index.resolve_local(&body, question("inner", 0)).unwrap();
        assert_eq!(inner.scope, 1);
        assert_eq!(
            index.resolve_local(&body, question("inner", 1)),
            None,
            "an inner binding is not visible after its lexical block"
        );
    }

    #[test]
    fn expression_types_propagate_from_literals_to_locals() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Types.cls";
        let source = "class Types { Integer run() { Integer count = 1; return count + 1; } }";
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();

        let literal = source.find('1').unwrap() as u32;
        let local_use = source.find("return count").unwrap() as u32 + "return ".len() as u32;
        let addition = source.find("count +").unwrap() as u32 + "count ".len() as u32;
        assert_eq!(
            index.infer_expression_type(&body, literal),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
        assert_eq!(
            index.infer_expression_type(&body, local_use),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
        assert_eq!(
            index.infer_expression_type(&body, addition),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
        assert_eq!(
            index.infer_expression_type_at(file, addition),
            index.infer_expression_type(&body, addition)
        );
    }

    #[test]
    fn expression_inference_propagates_operator_types_without_crossing_nested_operators() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Operators.cls";
        let source = "class Operators { String run() { return 1 * 2 + 'x'; } }";
        index.update_file(file, source);
        let body = index.body_keys().into_iter().next().unwrap();
        let outer_plus = source.find("2 +").unwrap() as u32 + 2;

        assert_eq!(
            index.infer_expression_type(&body, outer_plus),
            Some(TypeRef {
                written: "String".to_owned()
            })
        );
    }

    #[test]
    fn member_expression_type_uses_inherited_source_members() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/MemberTypes.cls";
        let source = "class Parent { public Integer value; } class Box extends Parent {} class Use { Integer run(Box item) { return item.value; } }";
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        let member = source.find("item.value").unwrap() as u32 + "item.".len() as u32;

        assert_eq!(
            index.infer_expression_type(&body, member),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
    }

    #[test]
    fn call_inference_selects_overloads_by_arity_and_known_argument_type() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Overloads.cls";
        let source = "class Factory { public String make(Integer value) { return ''; } public Integer make(String value) { return 1; } } class Use { String run(Factory factory) { return factory.make(1); } }";
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.owner.qualified_name.last().unwrap() == "use")
            .unwrap();
        let call = source.find("make(1").unwrap() as u32;

        assert_eq!(
            index.infer_expression_type(&body, call),
            Some(TypeRef {
                written: "String".to_owned()
            })
        );
    }

    #[test]
    fn call_inference_stays_silent_for_concatenation_arguments() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Overloads.cls";
        let source = "class Factory { public String make(Integer value) { return ''; } public Integer make(String value) { return 1; } } class Use { Integer literal(Factory factory) { return factory.make('text'); } String bare(Factory factory, String label) { return factory.make(label + 'x'); } Integer sum(Factory factory, String label) { return factory.make((label + 'x')); } String pair(Factory factory, String label, Integer count) { return factory.make((label + count)); } }";
        index.update_file(file, source);
        let body = |name: &str| {
            index
                .body_keys()
                .into_iter()
                .find(|body| body.name == name)
                .unwrap()
        };
        let literal = source.find("make('text')").unwrap() as u32;
        let bare = source.find("make(label + 'x')").unwrap() as u32;
        let sum = source.find("make((label + 'x'))").unwrap() as u32;
        let pair = source.find("make((label + count))").unwrap() as u32;

        // A plain literal still selects the String overload, whose return is
        // an Integer; the gate must not block what TypeScript types.
        assert_eq!(
            index.infer_expression_type(&body("literal"), literal),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
        // TypeScript types a bare binary-operator argument as unknown, so
        // both overloads stay compatible; Rust stays silent beside it.
        assert_eq!(index.infer_expression_type(&body("bare"), bare), None);
        // A parenthesized string sum is a string, selecting the String
        // overload exactly as TypeScript's parenthesized path does.
        assert_eq!(
            index.infer_expression_type(&body("sum"), sum),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
        // A parenthesized sum without a string operand fails the lone
        // postfix loop, in both engines.
        assert_eq!(index.infer_expression_type(&body("pair"), pair), None);
    }

    #[test]
    fn expression_inference_keeps_unsupported_and_ambiguous_results_unknown() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Uncertain.cls";
        let source = "class Factory { String make(Integer value) { return ''; } Integer make(String value) { return 1; } String run(Factory factory) { return factory.make(missing); } }";
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        let call = source.find("make(missing").unwrap() as u32;
        let unknown_name = source.find("missing").unwrap() as u32;

        assert_eq!(index.infer_expression_type(&body, call), None);
        assert_eq!(index.infer_expression_type(&body, unknown_name), None);
    }

    #[test]
    fn generic_collections_and_platform_string_methods_propagate_types() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Collections.cls";
        let source = "class Collections { Account first(List<Account> records) { return records.get(0); } Account at(List<Account> records) { return records[0]; } Account value(Map<Id, Account> records, Id key) { return records[key]; } Integer size(String label) { return label.length(); } }";
        index.update_file(file, source);
        let bodies = index.body_keys();
        let first = bodies.iter().find(|body| body.name == "first").unwrap();
        let at = bodies.iter().find(|body| body.name == "at").unwrap();
        let value = bodies.iter().find(|body| body.name == "value").unwrap();
        let size = bodies.iter().find(|body| body.name == "size").unwrap();
        let get = source.find("get(0").unwrap() as u32;
        let index_access = source.find("records[0").unwrap() as u32;
        let map_access = source.find("records[key").unwrap() as u32;
        let length = source.find("length()").unwrap() as u32;

        assert_eq!(
            index.infer_expression_type(first, get),
            Some(TypeRef {
                written: "Account".to_owned()
            })
        );
        assert_eq!(
            index.infer_expression_type(size, length),
            Some(TypeRef {
                written: "Integer".to_owned()
            })
        );
        assert_eq!(
            index.infer_expression_type(at, index_access),
            Some(TypeRef {
                written: "Account".to_owned()
            })
        );
        assert_eq!(
            index.infer_expression_type(value, map_access),
            Some(TypeRef {
                written: "Account".to_owned()
            })
        );
    }

    #[test]
    fn platform_collection_methods_preserve_nested_type_arguments() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/CollectionMethods.cls";
        let source = "class CollectionMethods { Account remove(List<Account> values) { return values.remove(0); } Boolean removeFromSet(Set<Account> values, Account value) { return values.remove(value); } Account removeFromMap(Map<Id, Account> entries, Id key) { return entries.remove(key); } Account put(Map<Id, Account> entries, Id key, Account value) { return entries.put(key, value); } List<Account> values(Map<Id, Account> entries) { return entries.values(); } Set<Id> keys(Map<Id, Account> entries) { return entries.keySet(); } Account chained(Map<Id, List<Account>> entries, Id key) { return entries.get(key).get(0); } Account next(List<Account> values) { return values.iterator().next(); } }";
        index.update_file(file, source);

        for (name, expression, expected) in [
            ("remove", "values.remove", "Account"),
            ("removeFromSet", "values.remove", "Boolean"),
            ("removeFromMap", "entries.remove", "Account"),
            ("put", "entries.put", "Account"),
            ("values", "entries.values", "List<Account>"),
            ("keys", "entries.keySet", "Set<Id>"),
            ("chained", "get(0)", "Account"),
        ] {
            let body = index
                .body_keys()
                .into_iter()
                .find(|body| body.name.eq_ignore_ascii_case(name))
                .unwrap();
            let method_start = source
                .find(&format!(" {name}("))
                .unwrap_or_else(|| source.find(&format!(" {name}FromSet(")).unwrap());
            let offset = source[method_start..]
                .find(expression)
                .map(|offset| offset + method_start)
                .unwrap() as u32;
            assert_eq!(
                index.infer_expression_type(&body, offset),
                Some(TypeRef {
                    written: expected.to_owned(),
                }),
                "{name}"
            );
        }
    }

    #[test]
    fn retained_capacity_estimate_tracks_indexed_semantics() {
        let mut index = WorkspaceIndex::new(layout());
        let empty = index.estimated_owned_capacity_bytes();

        index.update_file(
            "/consumer/app/Memory.cls",
            "class Memory { void run(String value) { String copy = value; use(copy); } }",
        );

        assert!(index.estimated_owned_capacity_bytes() > empty);
        assert!(index.estimated_owned_capacity_bytes() > 0);
    }

    #[test]
    fn retained_capacity_breakdown_attributes_storage_without_double_counting() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_file(
            "/consumer/app/Memory.cls",
            "class Memory { void run(String value) { String copy = value; use(copy); } }",
        );

        let memory = index.estimated_owned_capacity_breakdown();

        assert_eq!(memory.total_bytes, index.estimated_owned_capacity_bytes());
        assert!(memory.body_hir_bytes > 0);
        assert!(memory.interned_name_bytes > 0);
        assert!(memory.semantic_identity_bytes > 0);
        assert!(memory.index_bytes > 0);
        assert!(memory.source_position_bytes > 0);
        assert_eq!(memory.retained_syntax_tree_bytes, 0);
        assert_eq!(memory.cached_result_bytes, 0);
    }

    #[test]
    fn host_fed_metadata_updates_invalidate_bodies_mentioning_object_and_field_names() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/MetadataUse.cls";
        index.update_file(
            file,
            "class MetadataUse { String read(Account account) { return account.Name; } }",
        );
        let field = MetadataField {
            name: "Name".to_owned(),
            metadata_type: Some("Text".to_owned()),
            apex_type: Some("String".to_owned()),
            reference_to: Vec::new(),
            relationship_name: None,
            file: "/consumer/objects/Account/fields/Name.field-meta.xml".to_owned(),
            offset: 17,
        };
        let invalidated = index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Account".to_owned(),
            file: Some("/consumer/objects/Account/Account.object-meta.xml".to_owned()),
            offset: Some(12),
            fields: vec![field.clone()],
        });
        assert_eq!(invalidated.len(), 1);
        assert_eq!(index.metadata_field("account", "name"), Some(&field));
        assert!(index.estimated_owned_capacity_breakdown().metadata_bytes > 0);

        let removed = index.remove_metadata_object("ACCOUNT");
        assert_eq!(removed, invalidated);
        assert_eq!(index.metadata_field("Account", "Name"), None);
    }

    #[test]
    fn metadata_snapshots_are_project_scoped_and_replaced_atomically() {
        let mut index = WorkspaceIndex::new(layout());
        let account_field = |name: &str, file: &str| MetadataField {
            name: name.to_owned(),
            metadata_type: Some("Text".to_owned()),
            apex_type: Some("String".to_owned()),
            reference_to: Vec::new(),
            relationship_name: None,
            file: file.to_owned(),
            offset: 0,
        };
        let snapshot = |field: &str, file: &str| MetadataSnapshot {
            origin: MetadataSnapshotOrigin {
                file: file.to_owned(),
                org_id: "org".to_owned(),
                user_id: "user".to_owned(),
                generation: 1,
                captured_at: "now".to_owned(),
            },
            objects: vec![MetadataObject {
                name: "Account".to_owned(),
                file: None,
                offset: None,
                fields: vec![account_field(field, file)],
                child_relationships: Vec::new(),
            }],
        };
        index.replace_metadata_snapshot(
            "/consumer",
            snapshot("ConsumerOnly", "/consumer/schema.json"),
        );
        index.replace_metadata_snapshot(
            "/provider",
            snapshot("ProviderOnly", "/provider/schema.json"),
        );

        let place = SoqlPlace::Field {
            object: "Account".to_owned(),
            path: vec!["ConsumerOnly".to_owned()],
            segment: 0,
            parent: None,
        };
        assert_eq!(
            index
                .resolve_soql_place_at("/consumer/app/Query.cls", &place)
                .and_then(|answer| answer.definition)
                .map(|location| location.file),
            Some("/consumer/schema.json".to_owned())
        );
        assert!(
            index
                .resolve_soql_place_at("/provider/core/Query.cls", &place)
                .is_none()
        );

        index.replace_metadata_snapshot(
            "/consumer",
            snapshot("ReplacementOnly", "/consumer/replacement.json"),
        );
        assert!(
            index
                .resolve_soql_place_at("/consumer/app/Query.cls", &place)
                .is_none()
        );
        let replacement = SoqlPlace::Field {
            object: "Account".to_owned(),
            path: vec!["ReplacementOnly".to_owned()],
            segment: 0,
            parent: None,
        };
        assert_eq!(
            index
                .resolve_soql_place_at("/consumer/app/Query.cls", &replacement)
                .and_then(|answer| answer.definition)
                .map(|location| location.file),
            Some("/consumer/replacement.json".to_owned())
        );
    }

    #[test]
    fn metadata_snapshot_replacement_only_invalidates_its_project_bodies() {
        let mut index = WorkspaceIndex::new(layout());
        let consumer = "/consumer/app/Query.cls";
        let provider = "/provider/core/Query.cls";
        index.update_file(consumer, "class Query { void run() { Account.Name; } }");
        index.update_file(provider, "class Query { void run() { Account.Name; } }");
        let snapshot = |field: &str, file: &str| MetadataSnapshot {
            origin: MetadataSnapshotOrigin {
                file: file.to_owned(),
                org_id: "org".to_owned(),
                user_id: "user".to_owned(),
                generation: 1,
                captured_at: "now".to_owned(),
            },
            objects: vec![MetadataObject {
                name: "Account".to_owned(),
                file: None,
                offset: None,
                fields: vec![MetadataField {
                    name: field.to_owned(),
                    metadata_type: Some("Text".to_owned()),
                    apex_type: Some("String".to_owned()),
                    reference_to: Vec::new(),
                    relationship_name: None,
                    file: file.to_owned(),
                    offset: 0,
                }],
                child_relationships: Vec::new(),
            }],
        };
        index.replace_metadata_snapshot("/consumer", snapshot("Name", "/consumer/schema.json"));
        index.replace_metadata_snapshot("/provider", snapshot("Name", "/provider/schema.json"));

        let invalidated =
            index.replace_metadata_snapshot("/consumer", snapshot("Other", "/consumer/new.json"));

        assert!(invalidated.iter().any(|body| body.owner.file == consumer));
        assert!(invalidated.iter().all(|body| body.owner.file != provider));
    }

    #[test]
    fn metadata_updates_prepare_typed_dependencies_before_semantic_edits() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/RelationshipUse.cls";
        index.index_files([(
            file,
            "class RelationshipUse { void run() { Account.Contacts; } }",
        )]);

        let invalidated = index.update_metadata_object(MetadataObject {
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: Vec::new(),
            child_relationships: vec![MetadataChildRelationship {
                name: "Contacts".to_owned(),
                child_object: "Contact".to_owned(),
                field: "AccountId".to_owned(),
                file: "/schema/Contact/AccountId.xml".to_owned(),
                offset: 12,
            }],
        });

        assert!(invalidated.iter().any(|body| body.owner.file == file));
    }

    #[test]
    fn expression_inference_follows_metadata_fields_and_relationships() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/MetadataChain.cls";
        let source =
            "class MetadataChain { String read(Account account) { return account.Owner.Name; } }";
        index.update_file(file, source);
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: vec![MetadataField {
                name: "OwnerId".to_owned(),
                metadata_type: Some("Lookup".to_owned()),
                apex_type: None,
                reference_to: vec!["User".to_owned()],
                relationship_name: Some("Owner".to_owned()),
                file: "/consumer/objects/Account/fields/OwnerId.field-meta.xml".to_owned(),
                offset: 10,
            }],
        });
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "User".to_owned(),
            file: None,
            offset: None,
            fields: vec![MetadataField {
                name: "Name".to_owned(),
                metadata_type: Some("Text".to_owned()),
                apex_type: Some("String".to_owned()),
                reference_to: Vec::new(),
                relationship_name: None,
                file: "/schema/User/Name.xml".to_owned(),
                offset: 4,
            }],
        });
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "read")
            .unwrap();
        let end_of_chain = source.rfind("Name").unwrap() as u32;

        assert_eq!(
            index.infer_expression_type(&body, end_of_chain),
            Some(TypeRef {
                written: "String".to_owned(),
            })
        );
        assert_eq!(
            index.definition_at(file, end_of_chain),
            Some(DefinitionLocation {
                file: "/schema/User/Name.xml".to_owned(),
                offset: 4,
            })
        );
    }

    #[test]
    fn metadata_fields_resolve_through_platform_qualified_and_bare_spellings() {
        // `Schema.LoggerPlugin__mdt.Field__c` and a bare
        // `LoggerPlugin__mdt.Field__c` name the metadata object behind the
        // qualifier, as TypeScript resolves it; a field the index does not
        // know stays unanswered rather than guessed.
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/MetadataNames.cls";
        let source = "class MetadataNames { \
            Decimal qualified() { return Schema.LoggerPlugin__mdt.BatchPurgerExecutionOrder__c; } \
            String bare() { return LoggerPlugin__mdt.ImplementationType__c; } \
            String unknown() { return LoggerPlugin__mdt.Nope__c; } \
        }";
        index.update_file(file, source);
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "LoggerPlugin__mdt".to_owned(),
            file: None,
            offset: None,
            fields: vec![
                MetadataField {
                    name: "BatchPurgerExecutionOrder__c".to_owned(),
                    metadata_type: Some("Number".to_owned()),
                    apex_type: Some("Decimal".to_owned()),
                    reference_to: Vec::new(),
                    relationship_name: None,
                    file: "/consumer/objects/LoggerPlugin__mdt/fields/BatchPurgerExecutionOrder__c.field-meta.xml"
                        .to_owned(),
                    offset: 115,
                },
                MetadataField {
                    name: "ImplementationType__c".to_owned(),
                    metadata_type: Some("Picklist".to_owned()),
                    apex_type: None,
                    reference_to: Vec::new(),
                    relationship_name: None,
                    file: "/consumer/objects/LoggerPlugin__mdt/fields/ImplementationType__c.field-meta.xml"
                        .to_owned(),
                    offset: 118,
                },
            ],
        });

        let qualified = source.find("BatchPurgerExecutionOrder__c").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, qualified),
            Some(DefinitionLocation {
                file: "/consumer/objects/LoggerPlugin__mdt/fields/BatchPurgerExecutionOrder__c.field-meta.xml"
                    .to_owned(),
                offset: 115,
            })
        );
        let bare = source.find("ImplementationType__c").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, bare),
            Some(DefinitionLocation {
                file: "/consumer/objects/LoggerPlugin__mdt/fields/ImplementationType__c.field-meta.xml"
                    .to_owned(),
                offset: 118,
            })
        );
        let unknown = source.find("Nope__c").unwrap() as u32;
        assert_eq!(index.definition_at(file, unknown), None);
    }

    #[test]
    fn this_argument_disambiguates_same_arity_overloads_through_static_property_chain() {
        // Mirrors fflib_SObjectDomain: a static property's inner class has two
        // three-parameter `error` overloads, and the call site's `this`
        // argument is what tells them apart.
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Domain.cls";
        let source = "public class Domain {\n\tpublic static Domain.ErrorFactory Errors { get; private set; }\n\n\tpublic String error(String message, SObject record) {\n\t\treturn Domain.Errors.error(this, message, record);\n\t}\n\n\tpublic class ErrorFactory {\n\t\tprivate String error(Domain domain, String message, SObject record) { return null; }\n\t\tpublic String error(String message, SObject record, Schema.SObjectField field) { return null; }\n\t}\n}";
        index.update_file(file, source);
        let call_error = source.find(".error(this").unwrap() as u32 + 1;
        let private_overload =
            source.find("private String error").unwrap() as u32 + "private String ".len() as u32;

        // Arity alone leaves both overloads; the `this` argument's type is the
        // only thing that separates them, so the private overload wins.
        assert_eq!(
            index.definition_at(file, call_error),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: private_overload,
            })
        );
    }

    #[test]
    fn soql_places_resolve_field_paths_relationships_and_subqueries_from_metadata() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Account".to_owned(),
            file: Some("/schema/Account.object-meta.xml".to_owned()),
            offset: Some(9),
            fields: vec![MetadataField {
                name: "OwnerId".to_owned(),
                metadata_type: Some("Lookup".to_owned()),
                apex_type: None,
                reference_to: vec!["User".to_owned()],
                relationship_name: Some("Owner".to_owned()),
                file: "/schema/Account/OwnerId.xml".to_owned(),
                offset: 10,
            }],
        });
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "User".to_owned(),
            file: None,
            offset: None,
            fields: vec![MetadataField {
                name: "Name".to_owned(),
                metadata_type: Some("Text".to_owned()),
                apex_type: Some("String".to_owned()),
                reference_to: Vec::new(),
                relationship_name: None,
                file: "/schema/User/Name.xml".to_owned(),
                offset: 11,
            }],
        });
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Contact".to_owned(),
            file: None,
            offset: None,
            fields: vec![MetadataField {
                name: "AccountId".to_owned(),
                metadata_type: Some("Lookup".to_owned()),
                apex_type: None,
                reference_to: vec!["Account".to_owned()],
                relationship_name: Some("Contacts".to_owned()),
                file: "/schema/Contact/AccountId.xml".to_owned(),
                offset: 12,
            }],
        });
        let owner_name = index
            .resolve_soql_place(&SoqlPlace::Field {
                object: "Account".to_owned(),
                path: vec!["Owner".to_owned(), "Name".to_owned()],
                segment: 1,
                parent: None,
            })
            .unwrap();
        assert_eq!(
            owner_name.definition,
            Some(DefinitionLocation {
                file: "/schema/User/Name.xml".to_owned(),
                offset: 11,
            })
        );
        assert_eq!(owner_name.hover.as_deref(), Some("`User.Name`: Text"));

        let child_field = index
            .resolve_soql_place(&SoqlPlace::Field {
                object: "Contacts".to_owned(),
                path: vec!["AccountId".to_owned()],
                segment: 0,
                parent: Some("Account".to_owned()),
            })
            .unwrap();
        assert_eq!(
            child_field.definition,
            Some(DefinitionLocation {
                file: "/schema/Contact/AccountId.xml".to_owned(),
                offset: 12,
            })
        );
        let relationship = index
            .resolve_soql_place(&SoqlPlace::Relationship {
                parent: "Account".to_owned(),
                relationship: "Contacts".to_owned(),
            })
            .unwrap();
        assert!(relationship.hover.unwrap().contains("Contact"));
    }

    #[test]
    fn polymorphic_soql_paths_remain_unresolved_without_a_unique_target() {
        let mut index = WorkspaceIndex::new(layout());
        for (name, fields) in [
            (
                "Task",
                vec![MetadataField {
                    name: "WhatId".to_owned(),
                    metadata_type: Some("Lookup".to_owned()),
                    apex_type: None,
                    reference_to: vec!["Account".to_owned(), "Opportunity".to_owned()],
                    relationship_name: Some("What".to_owned()),
                    file: "/schema/Task/WhatId.xml".to_owned(),
                    offset: 10,
                }],
            ),
            (
                "Account",
                vec![MetadataField {
                    name: "OwnerId".to_owned(),
                    metadata_type: Some("Lookup".to_owned()),
                    apex_type: None,
                    reference_to: vec!["User".to_owned()],
                    relationship_name: Some("Owner".to_owned()),
                    file: "/schema/Account/OwnerId.xml".to_owned(),
                    offset: 20,
                }],
            ),
            (
                "User",
                vec![MetadataField {
                    name: "Name".to_owned(),
                    metadata_type: Some("Text".to_owned()),
                    apex_type: Some("String".to_owned()),
                    reference_to: Vec::new(),
                    relationship_name: None,
                    file: "/schema/User/Name.xml".to_owned(),
                    offset: 30,
                }],
            ),
        ] {
            index.update_metadata_object(MetadataObject {
                name: name.to_owned(),
                file: None,
                offset: None,
                fields,
                child_relationships: Vec::new(),
            });
        }

        assert!(
            index
                .resolve_soql_place(&SoqlPlace::Field {
                    object: "Task".to_owned(),
                    path: vec!["What".to_owned(), "Name".to_owned()],
                    segment: 1,
                    parent: None,
                })
                .is_none()
        );
        assert!(
            index
                .resolve_soql_place(&SoqlPlace::Field {
                    object: "Task".to_owned(),
                    path: vec!["What".to_owned()],
                    segment: 0,
                    parent: None,
                })
                .is_some()
        );
        assert!(
            index
                .resolve_soql_place(&SoqlPlace::Field {
                    object: "Account".to_owned(),
                    path: vec!["Owner".to_owned(), "Name".to_owned()],
                    segment: 1,
                    parent: None,
                })
                .is_some()
        );
        let completion = index.completion_at(
            "/workspace/Query.cls",
            "class Query { void run() { [SELECT What.Na FROM Task]; } }",
            "class Query { void run() { [SELECT What.Na FROM Task]; } }"
                .find("What.Na")
                .unwrap() as u32
                + "What.Na".len() as u32,
        );
        assert!(completion.is_some_and(|completion| completion.items.is_empty()));
    }

    #[test]
    fn explicit_child_relationships_resolve_without_child_lookup_fields() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_metadata_object(MetadataObject {
            name: "Account".to_owned(),
            file: Some("/schema/Account.object-meta.xml".to_owned()),
            offset: Some(9),
            fields: Vec::new(),
            child_relationships: vec![MetadataChildRelationship {
                name: "Contacts".to_owned(),
                child_object: "Contact".to_owned(),
                field: "AccountId".to_owned(),
                file: "/schema/Contact/AccountId.xml".to_owned(),
                offset: 12,
            }],
        });

        let relationship = index
            .resolve_soql_place(&SoqlPlace::Relationship {
                parent: "Account".to_owned(),
                relationship: "Contacts".to_owned(),
            })
            .expect("explicit child relationship");

        assert_eq!(
            relationship.definition,
            Some(DefinitionLocation {
                file: "/schema/Contact/AccountId.xml".to_owned(),
                offset: 12,
            })
        );
        assert!(relationship.hover.unwrap().contains("Contact"));
    }

    #[test]
    fn soql_metadata_completion_lists_objects_and_fields() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: vec![
                MetadataField {
                    name: "Name".to_owned(),
                    metadata_type: Some("Text".to_owned()),
                    apex_type: None,
                    reference_to: Vec::new(),
                    relationship_name: None,
                    file: "/schema/Account/Name.xml".to_owned(),
                    offset: 1,
                },
                MetadataField {
                    name: "OwnerId".to_owned(),
                    metadata_type: Some("Lookup".to_owned()),
                    apex_type: None,
                    reference_to: vec!["User".to_owned()],
                    relationship_name: Some("Owner".to_owned()),
                    file: "/schema/Account/OwnerId.xml".to_owned(),
                    offset: 2,
                },
            ],
        });
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "User".to_owned(),
            file: None,
            offset: None,
            fields: Vec::new(),
        });

        let field_source =
            "class Query { void run() { List<Account> rows = [SELECT Na FROM Account]; } }";
        let field_offset = field_source.find("Na").unwrap() as u32 + 2;
        let fields = index
            .completion_at("/consumer/app/Query.cls", field_source, field_offset)
            .unwrap();
        assert_eq!(fields.context, "soql-field");
        assert_eq!(fields.replace_offset, field_offset - 2);
        assert_eq!(
            fields
                .items
                .iter()
                .map(|item| item.label.as_str())
                .collect::<Vec<_>>(),
            vec!["Name", "Owner", "OwnerId"]
        );

        let object_source =
            "class Query { void run() { List<Account> rows = [SELECT Name FROM Ac]; } }";
        let object_offset = object_source.rfind("Ac").unwrap() as u32 + 2;
        let objects = index
            .completion_at("/consumer/app/Query.cls", object_source, object_offset)
            .unwrap();
        assert_eq!(objects.context, "soql-object");
        assert_eq!(
            objects
                .items
                .iter()
                .map(|item| item.label.as_str())
                .collect::<Vec<_>>(),
            vec!["Account", "User"]
        );
    }

    #[test]
    fn soql_metadata_completion_lists_child_relationship_fields() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_metadata_object(MetadataObject {
            child_relationships: vec![MetadataChildRelationship {
                name: "Contacts".to_owned(),
                child_object: "Contact".to_owned(),
                field: "AccountId".to_owned(),
                file: "/schema/Contact/AccountId.xml".to_owned(),
                offset: 12,
            }],
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: Vec::new(),
        });
        index.update_metadata_object(MetadataObject {
            child_relationships: Vec::new(),
            name: "Contact".to_owned(),
            file: None,
            offset: None,
            fields: vec![
                MetadataField {
                    name: "Name".to_owned(),
                    metadata_type: Some("Text".to_owned()),
                    apex_type: None,
                    reference_to: Vec::new(),
                    relationship_name: None,
                    file: "/schema/Contact/Name.xml".to_owned(),
                    offset: 20,
                },
                MetadataField {
                    name: "AccountId".to_owned(),
                    metadata_type: Some("Lookup".to_owned()),
                    apex_type: None,
                    reference_to: vec!["Account".to_owned()],
                    relationship_name: None,
                    file: "/schema/Contact/AccountId.xml".to_owned(),
                    offset: 12,
                },
            ],
        });

        let source =
            "class Query { void run() { [SELECT (SELECT Na FROM Contacts) FROM Account]; } }";
        let offset = source.find("Na").unwrap() as u32 + 2;
        let fields = index
            .completion_at("/consumer/app/Query.cls", source, offset)
            .unwrap();

        assert_eq!(
            fields
                .items
                .iter()
                .map(|item| item.label.as_str())
                .collect::<Vec<_>>(),
            vec!["AccountId", "Name"]
        );
        assert_eq!(fields.unresolved, None);
    }

    #[test]
    fn soql_metadata_completion_walks_parent_relationship_paths() {
        let mut index = WorkspaceIndex::new(layout());
        index.update_metadata_object(MetadataObject {
            name: "Account".to_owned(),
            file: None,
            offset: None,
            child_relationships: Vec::new(),
            fields: vec![MetadataField {
                name: "OwnerId".to_owned(),
                metadata_type: Some("Lookup".to_owned()),
                apex_type: None,
                reference_to: vec!["User".to_owned()],
                relationship_name: Some("Owner".to_owned()),
                file: "/schema/Account/OwnerId.xml".to_owned(),
                offset: 1,
            }],
        });
        index.update_metadata_object(MetadataObject {
            name: "User".to_owned(),
            file: None,
            offset: None,
            child_relationships: Vec::new(),
            fields: vec![MetadataField {
                name: "Name".to_owned(),
                metadata_type: Some("Text".to_owned()),
                apex_type: None,
                reference_to: Vec::new(),
                relationship_name: None,
                file: "/schema/User/Name.xml".to_owned(),
                offset: 2,
            }],
        });

        let source = "class Query { void run() { [SELECT Owner.Na FROM Account]; } }";
        let offset = source.find("Na").unwrap() as u32 + 2;
        let fields = index
            .completion_at("/consumer/app/Query.cls", source, offset)
            .unwrap();

        assert_eq!(fields.items[0].label, "Name");
        assert_eq!(fields.unresolved, None);
    }

    #[test]
    fn body_name_query_returns_declared_members_without_guessing_receivers() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Queries.cls";
        index.update_file(
            file,
            "class Queries { void invoke() {} void run() { invoke(); } }",
        );
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        let hir = index.body_hir(&body).unwrap();
        let invoke = hir
            .names
            .iter()
            .position(|name| hir.symbol_text(name.name) == Some("invoke"))
            .unwrap();

        let resolution = index.resolve_body_name(&body, invoke);

        let BodyNameResolution::Members(members) = resolution else {
            panic!("the unqualified call should resolve to its source member");
        };
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].member.key.name, "invoke");
    }

    #[test]
    fn completion_lists_expression_names_from_hir() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Query.cls";
        let source =
            "class Query { Integer limitTo; void run() { Integer count = 1; return co; } }";
        index.update_file(file, source);
        let offset = source.find("co;").unwrap() as u32 + 2;

        let result = index.completion_at(file, source, offset).unwrap();
        assert_eq!(result.context, "apex-name");
        assert_eq!(result.replace_offset, offset - 2);
        assert_eq!(
            result
                .items
                .iter()
                .map(|item| (item.label.as_str(), item.kind))
                .collect::<Vec<_>>(),
            vec![
                ("Query", "type"),
                ("count", "variable"),
                ("limitTo", "field"),
                ("run", "method"),
            ]
        );
    }

    #[test]
    fn definition_query_navigates_visible_locals_parameters_and_unique_members() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Queries.cls";
        let source = "class Queries { void invoke(Integer value) {} void run(Integer argument) { Integer local = argument; invoke(local); } }";
        index.update_file(file, source);

        let local_use = source.rfind("local").unwrap() as u32;
        let argument_use = source.find("= argument").unwrap() as u32 + 2;
        let member_use = source.find("invoke(local").unwrap() as u32;

        assert_eq!(
            index.definition_at(file, local_use + 2),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Integer local").unwrap() as u32 + "Integer ".len() as u32,
            })
        );
        assert_eq!(
            index.definition_at(file, argument_use),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Integer argument").unwrap() as u32 + "Integer ".len() as u32,
            })
        );
        assert_eq!(
            index.definition_at(file, member_use),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("invoke(Integer").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_explicit_receiver_chains_and_selected_overloads() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/ReceiverQueries.cls";
        let source = "class Parent { public Integer value; public String choose(Integer count) { return ''; } public Integer choose(String text) { return 1; } } class Child extends Parent { public Parent next() { return null; } } class Use { String run(Child child) { return child.next().choose(1); } Object uncertain(Child child) { return child.next().choose(missing); } Integer read(Parent parent) { return parent.value; } }";
        index.update_file(file, source);
        let selected_call = source.rfind("choose(1").unwrap() as u32;
        let chained_call = source.find("next().choose").unwrap() as u32;
        let uncertain_call = source.find("choose(missing").unwrap() as u32;
        let field_use = source.find("parent.value").unwrap() as u32 + "parent.".len() as u32;

        assert_eq!(
            index.definition_at(file, selected_call),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("String choose").unwrap() as u32 + "String ".len() as u32,
            })
        );
        assert_eq!(
            index.definition_at(file, chained_call),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Parent next").unwrap() as u32 + "Parent ".len() as u32,
            })
        );
        let selected_references = index.references_at(file, selected_call, true).unwrap();
        assert_eq!(selected_references.len(), 2);
        assert!(selected_references.iter().any(|reference| {
            reference.offset
                == source.find("String choose").unwrap() as u32 + "String ".len() as u32
        }));
        assert!(
            selected_references
                .iter()
                .any(|reference| reference.offset == selected_call)
        );
        assert_eq!(index.definition_at(file, uncertain_call), None);
        assert_eq!(
            index.definition_at(file, field_use),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Integer value").unwrap() as u32 + "Integer ".len() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_static_receiver_methods_without_instance_members() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/StaticQueries.cls";
        let source = "class Factory { public static String build(Integer size) { return ''; } public String instance() { return ''; } } class Use { String run() { return Factory.build(1); } String invalid() { return Factory.instance(); } String shadow(Factory Factory) { return Factory.build(1); } }";
        index.update_file(file, source);
        let static_use = source.find("build(1").unwrap() as u32;
        let instance_use = source.find("instance();").unwrap() as u32;
        let shadow_use = source.rfind("build(1").unwrap() as u32;

        assert_eq!(
            index.definition_at(file, static_use),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("String build").unwrap() as u32 + "String ".len() as u32,
            })
        );
        assert_eq!(index.definition_at(file, instance_use), None);
        assert_eq!(index.definition_at(file, shadow_use), None);
    }

    #[test]
    fn definition_query_resolves_unmodified_interface_and_virtual_members() {
        let mut index = WorkspaceIndex::new(layout());
        // Both files share one package, mirroring the single-package corpora
        // where these chains fail on member accessibility, not visibility.
        let cache = "/provider/core/LoggerCache.cls";
        let cache_source = "public class LoggerCache { public interface Cacheable { String get(String key); } public static Cacheable getOrganizationCache() { return null; } }";
        index.update_file(cache, cache_source);
        let client = "/provider/core/Selector.cls";
        let client_source = "public class Selector { String read() { return LoggerCache.getOrganizationCache().get(\"key\"); } } class Helper { virtual String label() { return ''; } } class Caller { String run(Helper helper) { return helper.label(); } }";
        index.update_file(client, client_source);

        let chain = client_source.find("getOrganizationCache().get").unwrap() as u32
            + "getOrganizationCache().".len() as u32;
        assert_eq!(
            index.definition_at(client, chain),
            Some(DefinitionLocation {
                file: cache.to_owned(),
                offset: cache_source.find("String get").unwrap() as u32 + "String ".len() as u32,
            })
        );
        // A member without an explicit access modifier is usable when it may
        // be overridden, mirroring TypeScript's `unknown` acceptance.
        let virtual_use =
            client_source.find("helper.label").unwrap() as u32 + "helper.".len() as u32;
        assert_eq!(
            index.definition_at(client, virtual_use),
            Some(DefinitionLocation {
                file: client.to_owned(),
                offset: client_source.find("String label").unwrap() as u32 + "String ".len() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_nested_enum_values_on_type_receivers() {
        let mut index = WorkspaceIndex::new(layout());
        let source = "class Query { enum SortOrder { ASCENDING, DESCENDING } String run() { return SortOrder.ASCENDING.name(); } }";
        index.update_file("/consumer/app/Query.cls", source);

        let snapshot = index.snapshot();
        let sort_order = snapshot
            .types
            .iter()
            .find(|item| item.key.qualified_name.last() == Some(&"sortorder".to_owned()))
            .expect("nested enum should be indexed");
        assert!(
            sort_order
                .members
                .iter()
                .any(|member| member.key.name == "ascending")
        );
        let query = snapshot
            .types
            .iter()
            .find(|item| item.key.qualified_name == ["query"])
            .expect("outer type should be indexed");
        let resolved_type =
            index.resolve_type("/consumer/app/Query.cls", Some(&query.key), "SortOrder");
        assert_eq!(resolved_type.len(), 1);
        assert_eq!(
            index
                .resolve_members(&resolved_type[0].key, "ascending")
                .len(),
            1
        );
        let value_offset = source.rfind("ASCENDING").unwrap() as u32;
        assert_eq!(
            index.definition_at("/consumer/app/Query.cls", value_offset),
            Some(DefinitionLocation {
                file: "/consumer/app/Query.cls".into(),
                offset: source.find("ASCENDING").unwrap() as u32,
            })
        );
    }

    #[test]
    fn nested_body_resolves_sibling_types_through_enclosing_types() {
        let mut index = WorkspaceIndex::new(layout());
        let source = "class Query { enum SortOrder { ASCENDING } class Ordering { String run() { return SortOrder.ASCENDING.name(); } } }";
        index.update_file("/consumer/app/Query.cls", source);

        let value_offset = source.rfind("ASCENDING").unwrap() as u32;
        assert_eq!(
            index.definition_at("/consumer/app/Query.cls", value_offset),
            Some(DefinitionLocation {
                file: "/consumer/app/Query.cls".into(),
                offset: source.find("ASCENDING").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_qualified_nested_type_and_static_member() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/QualifiedNested.cls";
        let source = "class Outer { public enum Mode { FAST, SAFE } } class Use { String run() { return Outer.Mode.FAST.name(); } }";
        index.update_file(file, source);

        let nested_type_offset = source.find("Mode.FAST").unwrap() as u32;
        let enum_value_offset = source.rfind("FAST").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, nested_type_offset),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Mode").unwrap() as u32,
            })
        );
        assert_eq!(
            index.definition_at(file, enum_value_offset),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("FAST").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_prefers_a_field_shadowing_a_nested_type() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/ShadowedType.cls";
        let source = "class Outer { public Configuration Configuration { get; private set; } public class Configuration { public Boolean Flag { get; private set; } } public void run() { Boolean value = Configuration.Flag; } }";
        index.update_file(file, source);

        let reference_offset = source.rfind("Flag").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, reference_offset),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Flag").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_leaves_a_shadowing_field_with_unknown_type_unanswered() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/ShadowUnknownType.cls";
        let source = "class Outer { public Mystery Configuration { get; private set; } public class Configuration { public Boolean Flag { get; private set; } } public void run() { Boolean value = Configuration.Flag; } }";
        index.update_file(file, source);

        let reference_offset = source.rfind("Flag").unwrap() as u32;
        assert_eq!(index.definition_at(file, reference_offset), None);
    }

    #[test]
    fn definition_query_lets_a_static_field_obscure_a_same_named_nested_type() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/StaticObscuresNested.cls";
        let source = "class Outer { public static String lastCallData; public class LastCallData {} } class Use { void run() { String value = Outer.LastCallData; } }";
        index.update_file(file, source);

        let reference_offset = source.rfind("LastCallData").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, reference_offset),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("lastCallData").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_keeps_nested_types_in_type_positions_beside_a_static_field() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/StaticKeepsNested.cls";
        let source = "class Outer { public static String lastCallData; public class LastCallData {} } class Use { void run() { Outer.LastCallData value; } }";
        index.update_file(file, source);

        let reference_offset = source.rfind("LastCallData").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, reference_offset),
            Some(DefinitionLocation {
                file: file.to_owned(),
                // The nested class declaration, not the field.
                offset: source.find("LastCallData").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_nested_types_in_declaration_signatures() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/SignatureNested.cls";
        let source = "class Outer { public interface Contract {} } class Use { void run(Outer.Contract value) {} }";
        index.update_file(file, source);

        let reference_offset = source.rfind("Contract").unwrap() as u32;

        assert_eq!(
            index.definition_at(file, reference_offset),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("Contract").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_matches_overloads_across_platform_namespace_spellings() {
        let mut index = WorkspaceIndex::new(layout());
        let consumer = "class QueryFactory { void run() { Schema.SObjectType lastSObjectType; Schema.SObjectField token; SecurityUtils.checkFieldIsReadable(lastSObjectType, token); } }";
        index.update_file("/consumer/app/QueryFactory.cls", consumer);
        let provider = "public class SecurityUtils { public static void checkFieldIsReadable(SObjectType objType, String fieldName) {} public static void checkFieldIsReadable(SObjectType objType, SObjectField fieldToken) {} public static void checkFieldIsReadable(SObjectType objType, DescribeFieldResult fieldDescribe) {} }";
        index.update_file("/consumer/app/SecurityUtils.cls", provider);

        let offset = consumer.find("checkFieldIsReadable").unwrap() as u32;
        let location = index
            .definition_at("/consumer/app/QueryFactory.cls", offset)
            .expect("namespaced platform arguments must select the matching overload");
        let provider_file = crate::semantic_db::normalize_path("/consumer/app/SecurityUtils.cls");
        assert_eq!(location.file, provider_file);
        // The (SObjectType, SObjectField) overload is the second declaration.
        let first = provider.find("checkFieldIsReadable").unwrap();
        let second = first + 1 + provider[first + 1..].find("checkFieldIsReadable").unwrap();
        assert_eq!(location.offset, second as u32);
        assert!(provider[second..].contains("SObjectField fieldToken"));
    }

    #[test]
    fn definition_query_resolves_this_receiver_members() {
        let mut index = WorkspaceIndex::new(layout());
        let path = "/consumer/app/ThisReceiver.cls";
        let source = "class ThisReceiver { String value; String read() { return this.value; } }";
        index.update_file(path, source);
        let usage = source.rfind("value").unwrap() as u32;

        assert_eq!(
            index.definition_at(path, usage),
            Some(DefinitionLocation {
                file: path.to_owned(),
                offset: source.find("value").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_private_this_members_in_nested_bodies() {
        let mut index = WorkspaceIndex::new(layout());
        let source = "class Query { private Integer offsetCount; class Clone { Integer run(Query value) { return value.offsetCount; } } Integer read() { return this.offsetCount; } }";
        index.update_file("/consumer/app/Query.cls", source);

        let this_offset = source.rfind("offsetCount").unwrap() as u32;
        assert_eq!(
            index.definition_at("/consumer/app/Query.cls", this_offset),
            Some(DefinitionLocation {
                file: "/consumer/app/Query.cls".into(),
                offset: source.find("offsetCount").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_methods_on_typed_for_each_locals() {
        let mut index = WorkspaceIndex::new(layout());
        let source = "class Query { List<Query> children; String toSOQL() { return ''; } String run() { for (Query child : children) { return child.toSOQL(); } return ''; } }";
        index.update_file("/consumer/app/Query.cls", source);

        let call_offset = source.rfind("toSOQL").unwrap() as u32;
        assert_eq!(
            index.definition_at("/consumer/app/Query.cls", call_offset),
            Some(DefinitionLocation {
                file: "/consumer/app/Query.cls".into(),
                offset: source.find("toSOQL").unwrap() as u32,
            })
        );
    }

    #[test]
    fn definition_query_resolves_super_receiver_members_on_the_parent_type() {
        let mut index = WorkspaceIndex::new(layout());
        let path = "/consumer/app/SuperReceiver.cls";
        let source = "class Parent { public String read() { return 'parent'; } } class Child extends Parent { String readAgain() { return super.read(); } }";
        index.update_file(path, source);
        let usage = source.rfind("read").unwrap() as u32;
        let declaration = source.find("read()").unwrap() as u32;

        assert_eq!(
            index.definition_at(path, usage),
            Some(DefinitionLocation {
                file: path.to_owned(),
                offset: declaration,
            })
        );
    }

    #[test]
    fn definition_query_resolves_constructor_types_and_dotted_static_receivers() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Use.cls";
        let source = "class Container { class Factory { public Factory() {} public static String make() { return ''; } } } class Use { Object run() { Container.Factory value = new Container.Factory(); return Container.Factory.make(); } }";
        index.update_file(file, source);
        let new_type = source.find("Factory();").unwrap() as u32;
        let dotted_call = source.find("make();").unwrap() as u32;
        let factory_type = source.find("class Factory").unwrap() as u32 + "class ".len() as u32;
        let make_method = source.find("String make").unwrap() as u32 + "String ".len() as u32;

        assert_eq!(index.resolve_type(file, None, "Container.Factory").len(), 1);
        assert_eq!(
            index.definition_at(file, dotted_call),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: make_method,
            })
        );
        assert_eq!(
            index.definition_at(file, new_type),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: factory_type,
            })
        );
    }

    #[test]
    fn definition_query_resolves_qualified_types_in_body_declarations() {
        let mut index = WorkspaceIndex::new(layout());
        let outer = "/consumer/app/Outer.cls";
        let use_file = "/consumer/app/Use.cls";
        index.update_file(outer, "public class Outer { public interface Inner {} }");
        let source = "class Use { void run() { Outer.Inner value; } }";
        index.update_file(use_file, source);

        assert_eq!(
            index.definition_at(use_file, source.find("Outer").unwrap() as u32),
            Some(DefinitionLocation {
                file: outer.to_owned(),
                offset: "public class ".len() as u32,
            })
        );
        assert_eq!(
            index.definition_at(use_file, source.find("Inner").unwrap() as u32),
            Some(DefinitionLocation {
                file: outer.to_owned(),
                offset: "public class Outer { public interface ".len() as u32,
            })
        );
    }

    #[test]
    fn expression_inference_recognizes_construction_of_a_unique_source_type() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Construction.cls";
        let source = "class Made {} class Use { Made create() { return new Made(); } }";
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "create")
            .unwrap();

        assert_eq!(
            index.infer_expression_type(&body, source.find("new Made").unwrap() as u32),
            Some(TypeRef {
                written: "Made".to_owned(),
            })
        );
    }

    #[test]
    fn expression_inference_uses_a_simple_explicit_cast_type() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Cast.cls";
        let source = "class Made {} class Use { Made cast(Object value) { return (Made) value; } }";
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "cast")
            .unwrap();

        assert_eq!(
            index.infer_expression_type(&body, source.find("(Made)").unwrap() as u32),
            Some(TypeRef {
                written: "Made".to_owned(),
            })
        );
    }

    #[test]
    fn body_queries_respect_private_public_and_protected_source_members() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/Access.cls";
        let source = "class Gate { private void secret() {} private Integer hidden; public Integer shown; public void open() {} protected void shield() {} } class Other { void call(Gate gate) { gate.secret(); gate.open(); gate.shield(); Integer value = gate.hidden; } } class Derived extends Gate { void call() { shield(); } }";
        index.update_file(file, source);

        assert_eq!(
            index.definition_at(file, source.find("gate.secret").unwrap() as u32 + 5),
            None
        );
        assert_eq!(
            index.definition_at(file, source.find("gate.open").unwrap() as u32 + 5),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("open()").unwrap() as u32,
            })
        );
        assert_eq!(
            index.definition_at(file, source.find("gate.shield").unwrap() as u32 + 5),
            None
        );
        let other = index
            .body_keys()
            .into_iter()
            .find(|body| {
                body.owner
                    .qualified_name
                    .last()
                    .is_some_and(|name| name == "other")
            })
            .unwrap();
        let hidden_field = source.find("gate.hidden").unwrap() as u32 + "gate.".len() as u32;
        assert_eq!(index.infer_expression_type(&other, hidden_field), None);
        assert_eq!(
            index.definition_at(file, source.rfind("shield();").unwrap() as u32),
            Some(DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("shield()").unwrap() as u32,
            })
        );
    }

    #[test]
    fn references_query_keeps_shadowed_locals_separate_and_finds_member_uses() {
        let mut index = WorkspaceIndex::new(layout());
        let file = "/consumer/app/References.cls";
        let source = "class References { void target() {} void consume(Integer value) {} void run(Integer item) { Integer local = item; { Integer item = 1; consume(item); } consume(item); target(); } }";
        index.update_file(file, source);

        let inner_use = source.find("consume(item").unwrap() as u32 + "consume(".len() as u32;
        let outer_use = source.rfind("consume(item").unwrap() as u32 + "consume(".len() as u32;
        let target_use = source.find("target(); }").unwrap() as u32;

        let inner = index.references_at(file, inner_use + 2, true).unwrap();
        assert_eq!(inner.len(), 2);
        assert!(inner.iter().any(|reference| {
            reference.offset
                == source.find("Integer item = 1").unwrap() as u32 + "Integer ".len() as u32
        }));
        assert!(inner.iter().any(|reference| reference.offset == inner_use));

        let outer = index.references_at(file, outer_use, true).unwrap();
        assert_eq!(outer.len(), 3);
        assert!(outer.iter().any(|reference| {
            reference.offset
                == source.find("Integer item) {").unwrap() as u32 + "Integer ".len() as u32
        }));
        assert!(outer.iter().any(|reference| reference.offset == outer_use));

        let member = index.references_at(file, target_use, true).unwrap();
        assert_eq!(member.len(), 2);
        assert!(
            member
                .iter()
                .any(|reference| reference.offset == target_use)
        );
        assert!(member.iter().any(|reference| {
            reference.offset == source.find("void target").unwrap() as u32 + "void ".len() as u32
        }));
    }

    #[test]
    fn managed_namespace_visibility_requires_global_or_namespace_accessible() {
        let mut managed_layout = layout();
        managed_layout.projects[1].namespace = "vendor".into();
        let mut outside = WorkspaceIndex::new(managed_layout.clone());
        outside.update_file("/provider/core/Hidden.cls", "class Hidden {}");
        outside.update_file("/provider/core/Open.cls", "global class Open {}");
        assert_eq!(
            outside.resolve_type("/consumer/app/Client.cls", None, "Hidden"),
            Vec::new()
        );
        assert_eq!(
            outside.resolve_type("/consumer/app/Client.cls", None, "vendor.Open")[0].visibility,
            Visibility::Declared
        );
        assert_eq!(
            outside.resolve_type("/consumer/app/Client.cls", None, "Open"),
            Vec::new()
        );

        managed_layout.projects[0].namespace = "VENDOR".into();
        let mut same_namespace = WorkspaceIndex::new(managed_layout);
        same_namespace.update_file(
            "/provider/core/Shared.cls",
            "@NamespaceAccessible class Shared {}",
        );
        assert_eq!(
            same_namespace.resolve_type("/consumer/app/Client.cls", None, "Shared")[0].visibility,
            Visibility::Declared
        );
    }
}
