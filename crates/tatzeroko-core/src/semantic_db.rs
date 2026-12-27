//! The declarations of a workspace and the questions asked of them.
//!
//! [`WorkspaceIndex`] keeps what every Apex file declares and which names it
//! mentions, and nothing about what method bodies mean: a question reads the
//! one text it is about and resolves names as it goes. No answer is kept, so
//! an edit has nothing to invalidate beyond the file's own declarations, and
//! [`UpdateReport`] says whether those changed.

// Token positions are `isize`, so that a step before the first is a position
// too; texts of 4 GiB and more are refused, so every one fits.
#![allow(clippy::cast_possible_wrap, clippy::cast_sign_loss)]

use std::collections::btree_map;
use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::mem::size_of;

use serde::{Deserialize, Serialize};

use crate::documents::Documents;
use crate::semantic::{
    DeclarationPositions, ExposedMember, FileItems, LoweredDeclarations, MemberItem, MemberKey,
    MemberKind, MemberPlace, Span, TextFingerprint, TypeItem, TypeKey, TypeKind, TypeRef,
    lower_file, lower_text_facts,
};

mod assist;
mod callers;
mod calls;
mod declarations;
mod hierarchy;
mod items;
mod labels;
mod outline;
mod platform;
mod questions;
mod resolver;
mod schema;
mod source;
pub(crate) use source::Lexed;
mod symbols;
#[cfg(test)]
mod tests;
mod wire;

pub use assist::{
    Completion, CompletionContext, CompletionItem, CompletionKind, Signature, SignatureHelp,
};
pub use callers::{CallerClass, CallerSite, IncomingCalls, Unsettled, Via, Window};
pub use calls::{AmbiguousCall, CallClass, Callee, CallsFrom, UnresolvedCall};
use declarations::{Declarations, MemberRef, Owner, UnitId, has, has_annotation, reaching_units};
pub use hierarchy::{Ambiguous, Implementations, Subtypes, Supertypes};
pub use items::{Certainty, ClassifiedItem, Item, ItemsAt};
pub use labels::{LabelUse, LabelUses, label_uses};
pub use outline::{DocumentSymbol, DocumentSymbols, SymbolKind, document_symbols};
use questions::declared_member;
pub use questions::{
    ApexName, Declared, DeclaredMember, FilesPage, NamesAt, Occurrence, OccurrencesWindow,
    QuestionText, Related, Relation, Relations, Sought,
};
pub use schema::{NoSchema, Schema, SchemaField, SchemaObject};
pub use symbols::{MemberSymbolKey, SymbolKey, WorkspaceSymbol, WorkspaceSymbols};
pub use wire::{HostError, answer, answer_with_host};

/// Workspace-local interned name identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct NameId(usize);

/// Workspace-local declaration identity, stable while its database lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct TypeId(usize);

/// How an indexed source unit sees a candidate declaration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Visibility {
    /// Same package unit, or unpackaged code in its project.
    Own,
    /// Reachable through a declared dependency.
    Declared,
    /// Present in the workspace but not declared as a dependency: a sibling
    /// package directory of the same project, or, with
    /// [`WorkspaceLayout::cross_project_apex`], another project.
    Undeclared,
}

/// A dependency named by package name, package ID or version ID.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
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
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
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
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSpec {
    /// Project root.
    pub root: String,
    /// Project namespace, empty when absent.
    pub namespace: String,
    /// Package directories.
    pub units: Vec<PackageUnit>,
}

/// Project layout supplied by the host; the semantic core does not read files.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkspaceLayout {
    /// Projects in the host workspace.
    pub projects: Vec<ProjectSpec>,
    /// Whether Apex may resolve to types of projects the asking file's project
    /// neither owns nor declares, as `tatzeroko.experimental.crossProjectApex`
    /// allows. Off, such types do not resolve at all, so no answer and no
    /// step of an expression rests on them.
    pub cross_project_apex: bool,
}

/// A type as declared, for generated declarations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarationType {
    /// Normalized path of the declaring file.
    pub file: String,
    /// Name as written.
    pub name: String,
    /// The enclosing type's name as written, for an inner type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outer: Option<String>,
    /// Declaration category.
    pub kind: TypeKind,
    /// Lower-case modifiers.
    pub modifiers: Vec<String>,
    /// Supertypes as written.
    pub super_types: Vec<String>,
    /// Members in source order.
    pub members: Vec<DeclarationMember>,
}

/// A member as declared, for generated declarations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarationMember {
    /// Declaration category.
    pub kind: MemberKind,
    /// Name as written.
    pub name: String,
    /// Declared type; empty for constructors and enum values.
    #[serde(rename = "type")]
    pub type_name: String,
    /// Parameters in declaration order.
    pub params: Vec<DeclarationParam>,
    /// Whether `params` were recovered from an unfinished list, so are not
    /// the member's signature.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    /// Lower-case modifiers.
    pub modifiers: Vec<String>,
    /// UTF-16 offset of the name.
    pub offset: u32,
    /// Where an `@AuraEnabled` member is, and its comment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exposed: Option<ExposedMember>,
}

/// A parameter as declared.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeclarationParam {
    /// Name as written.
    pub name: String,
    /// Declared type.
    #[serde(rename = "type")]
    pub type_name: String,
}

/// A method that the components of a project can import.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImportableMethod {
    /// Module name, `@salesforce/apex/Class.method`.
    pub module: String,
    /// The method, as questions name it.
    pub declared: Declared,
    /// The method, as declarations need it.
    pub method: DeclarationMember,
}

/// A type that a written name may mean, and how the asking file sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ResolvedDeclarationType {
    /// The declaration.
    #[serde(flatten)]
    pub declaration: DeclarationType,
    /// Visibility from the asking file.
    pub visibility: Visibility,
}

/// Kind of change made to one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateKind {
    /// The declarations are the same, at the same places.
    #[default]
    Unchanged,
    /// The declarations are the same, at other places.
    PositionsOnly,
    /// Declarations were added, removed or changed.
    SemanticChange,
    /// An indexed file was removed.
    Removed,
}

/// Effects of replacing or removing one file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReport {
    /// Whether declarations or only their places changed.
    pub kind: UpdateKind,
    /// Types whose declaration was added, removed or changed, in key order.
    pub changed_types: Vec<TypeKey>,
}

/// The method a module name stands for, while a project's are collected;
/// none when several declare it.
struct Module {
    is_own: bool,
    method: Option<ImportableMethod>,
}

/// Names in lower case, each counted by its holders: a file's mentions and
/// a type's name. A name no one holds is forgotten and its id given to the
/// next new name, so names typed and deleted do not accumulate.
#[derive(Debug, Default)]
struct NameInterner {
    ids: HashMap<String, NameId>,
    /// Empty for a forgotten id.
    names: Vec<String>,
    holders: Vec<u32>,
    forgotten: Vec<NameId>,
}

impl NameInterner {
    /// The id of a name, held once more.
    fn intern(&mut self, name: &str) -> NameId {
        let normalized = name.to_ascii_lowercase();
        if let Some(&id) = self.ids.get(&normalized) {
            self.holders[id.0] += 1;
            return id;
        }
        let id = if let Some(id) = self.forgotten.pop() {
            self.names[id.0].clone_from(&normalized);
            self.holders[id.0] = 1;
            id
        } else {
            self.names.push(normalized.clone());
            self.holders.push(1);
            NameId(self.names.len() - 1)
        };
        self.ids.insert(normalized, id);
        id
    }

    /// Lets go of a name held by [`Self::intern`]; the last holder forgets it.
    fn release(&mut self, id: NameId) {
        let holders = &mut self.holders[id.0];
        *holders -= 1;
        if *holders == 0 {
            let name = std::mem::take(&mut self.names[id.0]);
            self.ids.remove(&name);
            self.forgotten.push(id);
        }
    }

    fn lookup(&self, name: &str) -> Option<NameId> {
        self.ids.get(&name.to_ascii_lowercase()).copied()
    }
}

#[derive(Debug)]
struct IndexedType {
    file: String,
    name: NameId,
    owner: Owner,
    item: TypeItem,
}

#[derive(Debug, Default)]
struct FileState {
    /// Names the file mentions, sorted, for `files_mentioning`.
    mentions: Box<[NameId]>,
    types: Vec<TypeId>,
    positions: DeclarationPositions,
    /// The text last indexed, which questions about the file must be given.
    text: TextFingerprint,
}

/// Estimated retained container and string capacities, by kind of data.
///
/// This excludes allocator metadata, hash-table control bytes and process
/// memory.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMemory {
    /// Interned names and the names each file mentions.
    pub name_bytes: usize,
    /// Types and members as declared, with their identities.
    pub declaration_bytes: usize,
    /// Where declarations are, and the comments of exposed members.
    pub position_bytes: usize,
    /// Lookup tables by name and by file.
    pub index_bytes: usize,
}

impl WorkspaceMemory {
    /// Everything retained.
    #[must_use]
    pub fn total_bytes(self) -> usize {
        self.name_bytes + self.declaration_bytes + self.position_bytes + self.index_bytes
    }
}

/// The declarations of a workspace's Apex files, kept up to date file by file.
#[derive(Debug, Default)]
pub struct WorkspaceIndex {
    layout: WorkspaceLayout,
    /// Pairs of units of which the first reaches the second along declared
    /// dependencies; derived from `layout`.
    reaches: HashSet<(UnitId, UnitId)>,
    names: NameInterner,
    /// Types declared now, in key order. Questions that go through every type
    /// use this order, so neither a type's slot nor earlier edits change the
    /// order of their answers.
    type_ids: BTreeMap<TypeKey, TypeId>,
    /// Empty slots are given to the next new types.
    types: Vec<Option<IndexedType>>,
    vacant_types: Vec<TypeId>,
    /// Types by their simple name, each list in key order.
    by_name: HashMap<NameId, Vec<TypeId>>,
    files: HashMap<String, FileState>,
}

impl WorkspaceIndex {
    fn declaration_member(&self, member: &MemberItem) -> DeclarationMember {
        let positions = self
            .files
            .get(&member.key.owner.file)
            .map(|file| &file.positions);
        let written = |ty: &TypeRef| ty.written.clone();
        DeclarationMember {
            kind: member.key.kind,
            name: member.name.clone(),
            type_name: member.value_type.as_ref().map_or_default(written),
            params: member
                .params
                .iter()
                .map(|(name, ty)| DeclarationParam {
                    name: name.clone(),
                    type_name: written(ty),
                })
                .collect(),
            incomplete: member.incomplete,
            modifiers: member.modifiers.clone(),
            offset: positions
                .and_then(|positions| positions.members.get(&member.key))
                .map_or_default(|place| place.offset),
            exposed: positions
                .and_then(|positions| positions.exposed_members.get(&member.key))
                .cloned(),
        }
    }

    /// Creates an empty index over an explicit project layout.
    #[must_use]
    pub fn new(layout: WorkspaceLayout) -> Self {
        let mut index = Self::default();
        index.set_layout(layout);
        index
    }

    /// Builds an index from a set of `(path, text)` pairs.
    #[must_use]
    pub fn from_files<'a>(
        layout: WorkspaceLayout,
        files: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Self {
        let mut index = Self::new(layout);
        index.index_files(files);
        index
    }

    /// Adds or replaces many files, parsing them in parallel where the build
    /// has threads.
    pub fn index_files<'a>(&mut self, files: impl IntoIterator<Item = (&'a str, &'a str)>) {
        let files: Vec<_> = files.into_iter().collect();
        let lower = |&(path, text): &(&str, &str)| {
            let path = normalize_path(path);
            let lowered = lower_file(&path, text);
            (path, lowered)
        };

        #[cfg(feature = "parallel")]
        let lowered: Vec<_> = {
            use rayon::prelude::*;

            files.par_iter().map(lower).collect()
        };
        #[cfg(not(feature = "parallel"))]
        let lowered: Vec<_> = files.iter().map(lower).collect();

        for (path, lowered) in lowered {
            self.replace_file(
                &path,
                lowered.declarations,
                &lowered.identifiers,
                lowered.text,
            );
        }
    }

    /// Replaces or adds a file, and reports what changed in its declarations.
    pub fn update_file(&mut self, path: &str, text: &str) -> UpdateReport {
        let path = normalize_path(path);
        let lowered = lower_file(&path, text);
        self.replace_file(
            &path,
            lowered.declarations,
            &lowered.identifiers,
            lowered.text,
        )
    }

    /// Like [`Self::update_file`], from the document of the same name open in
    /// `documents`, whose facts the store already read: the file is neither
    /// parsed nor read again. `None` when it is not open.
    pub fn update_file_from_document(
        &mut self,
        path: &str,
        documents: &Documents,
    ) -> Option<UpdateReport> {
        let document = documents.document(path)?;
        let facts = documents.facts(path)?;
        let path = normalize_path(path);
        let (declarations, text) = lower_text_facts(&path, &document.text, &document.utf16, facts);
        Some(self.replace_file(&path, declarations, &facts.identifiers, text))
    }

    /// Whether `text` is the text last indexed for a file. Questions read
    /// declaration offsets from the index and names from the text they are
    /// given, so they answer only for that text.
    #[must_use]
    pub fn holds_text(&self, path: &str, text: &str) -> bool {
        self.files
            .get(&normalize_path(path))
            .is_some_and(|file| file.text == TextFingerprint::of(text))
    }

    /// Removes a file and its declarations.
    pub fn remove_file(&mut self, path: &str) -> UpdateReport {
        let Some(old) = self.files.remove(&normalize_path(path)) else {
            return UpdateReport::default();
        };
        let mut changed_types: Vec<_> = old
            .types
            .iter()
            .filter_map(|&id| self.record(id))
            .map(|record| record.item.key.clone())
            .collect();
        changed_types.sort_unstable();
        self.remove_types(&old.types);
        self.release_mentions(&old.mentions);
        UpdateReport {
            kind: UpdateKind::Removed,
            changed_types,
        }
    }

    /// Replaces the project layout, and with it what each file can see.
    pub fn set_layout(&mut self, layout: WorkspaceLayout) {
        self.layout = normalize_layout(layout);
        self.reaches = reaching_units(&self.layout);
        let owners: Vec<_> = self
            .types
            .iter()
            .map(|record| record.as_ref().map(|record| self.owner_of(&record.file)))
            .collect();
        for (record, owner) in self.types.iter_mut().zip(owners) {
            if let (Some(record), Some(owner)) = (record, owner) {
                record.owner = owner;
            }
        }
    }

    /// The methods that components of a project can import, in module order.
    ///
    /// They are the static `@AuraEnabled` methods of the project's own classes
    /// and of those it reaches through a declared dependency, under their bare
    /// name in the same namespace, and otherwise under their namespace when
    /// they are global. Its own win over another's of the same module name; a
    /// module that two others share, or that has overloads, is left out.
    #[must_use]
    pub fn importable_methods(&self, project_root: &str) -> Vec<ImportableMethod> {
        let root = normalize_path(project_root);
        let projects = &self.layout.projects;
        let Some(target) = projects.iter().position(|project| project.root == root) else {
            return Vec::new();
        };

        let mut modules: HashMap<String, Module> = HashMap::new();
        let declarations = Declarations::new(self);
        for (id, record) in self.types.iter().enumerate() {
            let Some(record) = record else { continue };
            let item = &record.item;
            let (Some(project), Some(unit)) = (record.owner.project, record.owner.unit) else {
                continue;
            };
            if item.kind != TypeKind::Class || item.key.qualified_name.len() != 1 {
                continue;
            }
            let is_own = project == target;
            let namespace = &projects[project].namespace;
            let shares_namespace = is_own
                || (namespace.eq_ignore_ascii_case(&projects[target].namespace)
                    && (0..projects[target].units.len())
                        .any(|from| self.reaches.contains(&((target, from), unit))));
            let prefix = if shares_namespace {
                String::new()
            } else if !namespace.is_empty() && has(&item.modifiers, "global") {
                format!("{namespace}.")
            } else {
                continue;
            };

            for (index, member) in item.members.iter().enumerate() {
                let modifiers = &member.modifiers;
                let is_importable = member.key.kind == MemberKind::Method
                    && has(modifiers, "static")
                    && !has(modifiers, "private")
                    && !has(modifiers, "protected")
                    && (shares_namespace || has(modifiers, "global"))
                    && has_annotation(&member.annotations, "auraenabled");
                if !is_importable {
                    continue;
                }
                let name = format!("@salesforce/apex/{prefix}{}.{}", item.name, member.name);
                let method = ImportableMethod {
                    module: name.clone(),
                    declared: declared_member(
                        &declarations,
                        MemberRef {
                            owner: TypeId(id),
                            index,
                        },
                    ),
                    method: self.declaration_member(member),
                };
                match modules.entry(name) {
                    Entry::Occupied(mut known) => {
                        let known = known.get_mut();
                        if is_own && !known.is_own {
                            *known = Module {
                                is_own,
                                method: Some(method),
                            };
                        } else if is_own == known.is_own {
                            known.method = None;
                        }
                    }
                    Entry::Vacant(new) => {
                        new.insert(Module {
                            is_own,
                            method: Some(method),
                        });
                    }
                }
            }
        }

        let mut methods: Vec<_> = modules
            .into_values()
            .filter_map(|module| module.method)
            .collect();
        methods.sort_unstable_by(|left, right| left.module.cmp(&right.module));
        methods
    }

    /// The types a name written in a file may mean, as declared: several when
    /// it is ambiguous. Type arguments and `[]` are ignored.
    #[must_use]
    pub fn resolve_declaration_types(
        &self,
        from_file: &str,
        reference: &str,
    ) -> Vec<ResolvedDeclarationType> {
        let declarations = Declarations::new(self);
        declarations
            .resolve(reference, &normalize_path(from_file))
            .into_iter()
            .map(|(id, visibility)| {
                let item = declarations.item(id);
                ResolvedDeclarationType {
                    declaration: DeclarationType {
                        file: declarations.file(id).to_owned(),
                        name: item.name.clone(),
                        outer: declarations.outer_name(id).map(str::to_owned),
                        kind: item.kind,
                        modifiers: item.modifiers.clone(),
                        super_types: item
                            .super_types
                            .iter()
                            .map(|super_type| super_type.written.clone())
                            .collect(),
                        members: item
                            .members
                            .iter()
                            .map(|member| self.declaration_member(member))
                            .collect(),
                    },
                    visibility,
                }
            })
            .collect()
    }

    /// Estimates what the index retains.
    #[must_use]
    pub fn memory(&self) -> WorkspaceMemory {
        let names = &self.names;
        let positions = |positions: &DeclarationPositions| {
            positions.types.capacity() * size_of::<(TypeKey, u32)>()
                + positions.type_spans.capacity() * size_of::<(TypeKey, Span)>()
                + positions.members.capacity() * size_of::<(MemberKey, MemberPlace)>()
                + positions.unreadable.capacity() * size_of::<TypeKey>()
                + positions
                    .unreadable
                    .iter()
                    .map(type_key_capacity_bytes)
                    .sum::<usize>()
                + 2 * positions
                    .types
                    .keys()
                    .map(type_key_capacity_bytes)
                    .sum::<usize>()
                + positions
                    .members
                    .keys()
                    .chain(positions.exposed_members.keys())
                    .map(member_key_capacity_bytes)
                    .sum::<usize>()
                + positions
                    .exposed_members
                    .values()
                    .filter_map(|exposed| exposed.doc_text.as_ref())
                    .map(String::capacity)
                    .sum::<usize>()
        };
        WorkspaceMemory {
            name_bytes: names.names.capacity() * size_of::<String>()
                + names.holders.capacity() * size_of::<u32>()
                + names.forgotten.capacity() * size_of::<NameId>()
                + names.ids.capacity() * size_of::<(String, NameId)>()
                + 2 * names.names.iter().map(String::capacity).sum::<usize>()
                + self
                    .files
                    .values()
                    .map(|file| size_of_val(&*file.mentions))
                    .sum::<usize>(),
            declaration_bytes: self.types.capacity() * size_of::<Option<IndexedType>>()
                + self.vacant_types.capacity() * size_of::<TypeId>()
                + self
                    .types
                    .iter()
                    .flatten()
                    .map(|record| record.file.capacity() + type_item_capacity_bytes(&record.item))
                    .sum::<usize>(),
            position_bytes: self
                .files
                .values()
                .map(|file| positions(&file.positions))
                .sum(),
            index_bytes: self.type_ids.len() * size_of::<(TypeKey, TypeId)>()
                + self
                    .type_ids
                    .keys()
                    .map(type_key_capacity_bytes)
                    .sum::<usize>()
                + self.by_name.capacity() * size_of::<(NameId, Vec<TypeId>)>()
                + self
                    .by_name
                    .values()
                    .map(|ids| ids.capacity() * size_of::<TypeId>())
                    .sum::<usize>()
                + self.files.capacity() * size_of::<(String, FileState)>()
                + self.files.keys().map(String::capacity).sum::<usize>(),
        }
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

    fn replace_file(
        &mut self,
        path: &str,
        declarations: LoweredDeclarations,
        identifiers: &[String],
        text: TextFingerprint,
    ) -> UpdateReport {
        let mentions = self.intern_mentions(identifiers);
        let positions = declarations.positions;
        let old_types = self
            .files
            .get(path)
            .map_or_default(|state| state.types.clone());
        let is_new = !self.files.contains_key(path);
        let changed_types = self.changed_types(&old_types, &declarations.items);
        // Also when only their order did.
        let is_same = !is_new
            && changed_types.is_empty()
            && old_types
                .iter()
                .filter_map(|&id| self.record(id))
                .map(|record| &record.item.key)
                .eq(declarations.items.types.iter().map(|item| &item.key));
        if is_same {
            let state = self.files.entry(path.to_owned()).or_default();
            let kind = if state.positions == positions {
                UpdateKind::Unchanged
            } else {
                UpdateKind::PositionsOnly
            };
            let old_mentions = std::mem::replace(&mut state.mentions, mentions);
            state.positions = positions;
            state.text = text;
            self.release_mentions(&old_mentions);
            return UpdateReport {
                kind,
                changed_types,
            };
        }

        self.remove_types(&old_types);
        let types = self.store_types(path, declarations.items);
        let old = self.files.insert(
            path.to_owned(),
            FileState {
                mentions,
                types,
                positions,
                text,
            },
        );
        if let Some(old) = old {
            self.release_mentions(&old.mentions);
        }
        UpdateReport {
            kind: UpdateKind::SemanticChange,
            changed_types,
        }
    }

    /// Types declared before or after, but not the same in both, in key order.
    fn changed_types(&self, old: &[TypeId], new: &FileItems) -> Vec<TypeKey> {
        let old: HashMap<_, _> = old
            .iter()
            .filter_map(|&id| self.record(id))
            .map(|record| (&record.item.key, &record.item))
            .collect();
        let new: HashMap<_, _> = new.types.iter().map(|item| (&item.key, item)).collect();
        let mut changed: Vec<_> = old
            .iter()
            .filter(|&(key, item)| new.get(key) != Some(item))
            .map(|(key, _)| *key)
            .chain(new.keys().filter(|key| !old.contains_key(*key)).copied())
            .cloned()
            .collect();
        changed.sort_unstable();
        changed
    }

    fn store_types(&mut self, path: &str, items: FileItems) -> Vec<TypeId> {
        let owner = self.owner_of(path);
        let mut stored = Vec::with_capacity(items.types.len());
        for item in items.types {
            let name = self
                .names
                .intern(item.key.qualified_name.last().map_or("", String::as_str));
            // One search of the ordered map: nearly every type is new while
            // indexing, so the key is cloned for the map either way.
            let id = match self.type_ids.entry(item.key.clone()) {
                btree_map::Entry::Occupied(entry) => *entry.get(),
                btree_map::Entry::Vacant(entry) => {
                    let id = self.vacant_types.pop().unwrap_or_else(|| {
                        self.types.push(None);
                        TypeId(self.types.len() - 1)
                    });
                    *entry.insert(id)
                }
            };
            let replaced = self.types[id.0].replace(IndexedType {
                file: path.to_owned(),
                name,
                owner,
                item,
            });
            if let Some(replaced) = replaced {
                self.names.release(replaced.name);
            }
            // A file being edited may declare one type twice; the last counts.
            if stored.contains(&id) {
                continue;
            }
            stored.push(id);
            let types = &self.types;
            let key = |id: TypeId| &types[id.0].as_ref().expect("a stored type").item.key;
            let named = self.by_name.entry(name).or_default();
            let at = named.partition_point(|&candidate| key(candidate) < key(id));
            named.insert(at, id);
        }
        stored
    }

    fn remove_types(&mut self, types: &[TypeId]) {
        for &id in types {
            self.remove_type(id);
        }
    }

    fn intern_mentions(&mut self, identifiers: &[String]) -> Box<[NameId]> {
        let mut mentions: Vec<_> = identifiers
            .iter()
            .map(|identifier| self.names.intern(identifier))
            .collect();
        mentions.sort_unstable();
        mentions.into_boxed_slice()
    }

    fn release_mentions(&mut self, mentions: &[NameId]) {
        for &name in mentions {
            self.names.release(name);
        }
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
        self.type_ids.remove(&record.item.key);
        self.vacant_types.push(id);
        self.names.release(record.name);
    }

    fn record(&self, id: TypeId) -> Option<&IndexedType> {
        self.types.get(id.0).and_then(Option::as_ref)
    }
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
