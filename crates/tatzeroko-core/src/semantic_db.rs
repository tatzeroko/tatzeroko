//! Incremental workspace declarations, visibility and initial type resolution.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::semantic::{
    BodyHir, BodyKey, DeclarationPositions, FileItems, LoweredBodies, LoweredFile, TypeItem,
    TypeKey, changed_bodies, lower_file,
};
use crate::syntax::kinds::SyntaxKind::IDENT;

/// Workspace-local interned name identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct NameId(usize);

/// Workspace-local declaration identity, stable while its database lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TypeId(usize);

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
    body_names: HashMap<BodyKey, Vec<NameId>>,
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
    types: Vec<Option<IndexedType>>,
    by_name: HashMap<NameId, Vec<TypeId>>,
    files: HashMap<String, FileState>,
    body_dependents: HashMap<NameId, HashSet<BodyKey>>,
}

impl WorkspaceIndex {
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
        for (path, text) in files {
            index.update_file(path, text);
        }
        index
    }

    /// Replaces or adds a source file and reports semantic invalidation.
    pub fn update_file(&mut self, path: &str, text: &str) -> UpdateReport {
        let path = normalize_path(path);
        let lowered = lower_file(&path, text);
        self.replace_file(path, Some(lowered))
    }

    /// Removes a source file and invalidates bodies that depended on its names.
    pub fn remove_file(&mut self, path: &str) -> UpdateReport {
        self.replace_file(normalize_path(path), None)
    }

    /// Replaces project configuration; all body answers must be reconsidered.
    pub fn set_layout(&mut self, layout: WorkspaceLayout) -> Vec<BodyKey> {
        self.layout = normalize_layout(layout);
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
            .get(&key.member.owner.file)
            .and_then(|state| state.bodies.bodies.get(key))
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
            let mut nested_path = scope.qualified_name.clone();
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

        let (from_project, from_unit) = self.ownership(&from_file);
        let mut found = Vec::new();
        for &id in self.by_name.get(&wanted).into_iter().flatten() {
            let Some(candidate) = self.type_record(id) else {
                continue;
            };
            if !matches_qualifier(
                &candidate.item.key,
                &parts,
                from_project.map(|p| p.namespace.as_str()),
            ) {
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

    fn replace_file(&mut self, path: String, lowered: Option<LoweredFile>) -> UpdateReport {
        if let Some(lowered) = lowered.as_ref()
            && self.file_semantics_match(&path, lowered)
        {
            let Some(state) = self.files.get_mut(&path) else {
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
                ..UpdateReport::default()
            };
        }

        let old = self.files.remove(&path);
        if old.is_none() && lowered.is_none() {
            return UpdateReport::default();
        }

        let new_declarations = lowered
            .as_ref()
            .map_or_else(FileItems::default, |file| file.declarations.items.clone());
        let (changed_types, changed_names) =
            self.changed_declarations(old.as_ref(), &new_declarations);
        let next_bodies = lowered
            .as_ref()
            .map_or_else(LoweredBodies::default, |file| file.bodies.clone());
        let body_changes = old.as_ref().map_or_else(Vec::new, |state| {
            changed_bodies(&state.bodies, &next_bodies)
        });
        let has_body_changes = !body_changes.is_empty();
        let had_new_file = lowered.is_some();
        let file_was_removed = lowered.is_none();
        let position_changes = positions_changed(old.as_ref(), lowered.as_ref());
        let mut invalidated: HashSet<_> = body_changes.into_iter().collect();
        self.invalidate_name_dependents(changed_names, &mut invalidated);

        if let Some(old) = &old {
            self.remove_file_state(old);
        }

        if let Some(lowered) = lowered {
            self.store_file(path, lowered);
        }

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
                declaration_names(old_item, &mut names);
                if let Some(new_item) = new_items.get(key) {
                    declaration_names(new_item, &mut names);
                }
            }
        }
        for (key, new_item) in &new_items {
            if old_items.get(key) != Some(new_item) {
                if !old_items.contains_key(key) {
                    keys.push((*key).clone());
                }
                declaration_names(new_item, &mut names);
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
                invalidated.extend(
                    self.body_dependents
                        .get(&name_id)
                        .into_iter()
                        .flatten()
                        .cloned(),
                );
            }
        }
    }

    fn remove_file_state(&mut self, state: &FileState) {
        for id in &state.types {
            self.remove_type(*id);
        }
        for (body, names) in &state.body_names {
            for name in names {
                let remove_entry = if let Some(dependents) = self.body_dependents.get_mut(name) {
                    dependents.remove(body);
                    dependents.is_empty()
                } else {
                    false
                };
                if remove_entry {
                    self.body_dependents.remove(name);
                }
            }
        }
    }

    fn store_file(&mut self, path: String, lowered: LoweredFile) {
        let mut type_ids = Vec::with_capacity(lowered.declarations.items.types.len());
        for item in lowered.declarations.items.types {
            let name = item.key.qualified_name.last().cloned().unwrap_or_default();
            let name_id = self.names.intern(&name);
            for member in &item.members {
                self.names.intern(&member.key.name);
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
                file: path.clone(),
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
            path,
            FileState {
                types: type_ids,
                declaration_positions: lowered.declarations.positions,
                bodies: lowered.bodies,
                body_names,
            },
        );
    }

    fn register_body_names(&mut self, bodies: &LoweredBodies) -> HashMap<BodyKey, Vec<NameId>> {
        let mut body_names = HashMap::new();
        for (body, hir) in &bodies.bodies {
            let mut mentions = Vec::new();
            for token in &hir.tokens {
                if token.kind == IDENT {
                    let name_id = self.names.intern(&token.text);
                    if !mentions.contains(&name_id) {
                        mentions.push(name_id);
                    }
                }
            }
            for name_id in &mentions {
                self.body_dependents
                    .entry(*name_id)
                    .or_default()
                    .insert(body.clone());
            }
            body_names.insert(body.clone(), mentions);
        }
        body_names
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
    if let Some(name) = item.key.qualified_name.last() {
        names.insert(name.clone());
    }
    for member in &item.members {
        names.insert(member.key.name.clone());
    }
    for super_type in &item.super_types {
        if let Some(name) = super_type.written.rsplit('.').next() {
            names.insert(name.to_ascii_lowercase());
        }
    }
}

fn positions_changed(old: Option<&FileState>, new: Option<&LoweredFile>) -> bool {
    old.zip(new).is_some_and(|(old, new)| {
        old.declaration_positions != new.declarations.positions
            || old.bodies.positions != new.bodies.positions
    })
}

fn sort_body_keys(bodies: &mut [BodyKey]) {
    bodies.sort_by(|left, right| {
        left.member
            .owner
            .file
            .cmp(&right.member.owner.file)
            .then_with(|| {
                left.member
                    .owner
                    .qualified_name
                    .cmp(&right.member.owner.qualified_name)
            })
            .then_with(|| left.member.name.cmp(&right.member.name))
            .then_with(|| left.member.kind.cmp(&right.member.kind))
            .then_with(|| left.member.ordinal.cmp(&right.member.ordinal))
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
    use super::{
        DependencySpec, PackageUnit, ProjectSpec, UpdateKind, Visibility, WorkspaceIndex,
        WorkspaceLayout,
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
        assert_eq!(added.invalidated_bodies[0].member.owner.file, client);
        assert_eq!(index.resolve_type(client, None, "FutureType").len(), 1);

        let removed = index.remove_file(shared);
        assert_eq!(removed.invalidated_bodies.len(), 1);
        assert_eq!(index.resolve_type(client, None, "FutureType"), Vec::new());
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
        assert_eq!(invalidated[0].member.name, "run");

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
                .any(|body| body.member.owner.file == client)
        );
        assert!(
            update
                .invalidated_bodies
                .iter()
                .any(|body| body.member.owner.file == shared)
        );
        assert!(
            update
                .invalidated_bodies
                .iter()
                .all(|body| body.member.owner.file != unrelated)
        );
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
            outside.resolve_type("/consumer/app/Client.cls", None, "Open")[0].visibility,
            Visibility::Declared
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
