//! Questions about declared types by identity: which type a name means from a
//! file, what a type inherits, who may use a member, and which declarations a
//! call may reach.
//!
//! [`Declarations`] borrows the index for one request and keeps what it works
//! out about inheritance until the request ends, so nothing it remembers can
//! outlive an edit. Every answer that the files do not decide is left open:
//! ambiguous names return every candidate, and incomplete hierarchies say so.

use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;

use crate::semantic::TypeRef;

use super::{
    IndexedType, MemberItem, MemberKind, MemberPlace, PackageUnit, Span, TypeId, TypeItem,
    TypeKind, Visibility, WorkspaceIndex, WorkspaceLayout, dependency_matches, is_inside,
};

/// A package directory: its project's index in the layout, then its own.
pub(super) type UnitId = (usize, usize);

/// The project and package directory a file belongs to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Owner {
    pub project: Option<usize>,
    /// Absent outside every package directory of the project.
    pub unit: Option<UnitId>,
}

/// A member of an indexed type: its position in the type's members.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct MemberRef {
    pub owner: TypeId,
    pub index: usize,
}

/// Supertypes of a type, nearest first and classes before interfaces at each
/// level.
#[derive(Debug, Default)]
pub(super) struct Ancestors {
    pub types: Vec<TypeId>,
    /// Supertypes that did not resolve to one workspace type, ambiguous ones
    /// included, as [`platform_name`] spells them.
    pub outside: HashSet<String>,
    /// Whether one of those may be a superclass: a class's `extends` clause
    /// named it. An interface cannot add a superclass.
    pub outside_superclass: bool,
    /// Whether the type or one of `types` has an `extends` clause of a class
    /// that was cut off, so that a superclass not yet written may follow.
    pub truncated_superclass: bool,
    /// Whether the type or one of `types` has a list of interfaces that was
    /// cut off, so that an interface not yet written may follow.
    pub truncated_interfaces: bool,
}

impl Ancestors {
    /// Whether every supertype is a known workspace type and every list of
    /// them is finished.
    pub fn is_complete(&self) -> bool {
        self.outside.is_empty() && !self.truncated_superclass && !self.truncated_interfaces
    }

    /// Whether the known classes are all the type's superclasses: no class
    /// named one that did not resolve, or has a list cut where one may
    /// follow. An interface, written or still to be, adds none.
    pub fn are_superclasses_complete(&self) -> bool {
        !self.outside_superclass && !self.truncated_superclass
    }
}

/// The supertypes of a type that may be its superclass: what a class's
/// `extends` clause names.
pub(super) fn superclass_names(item: &TypeItem) -> &[TypeRef] {
    if item.kind == TypeKind::Class {
        &item.super_types[..item.extends_count as usize]
    } else {
        &[]
    }
}

/// Whether code may use a member, as the compiler judges it. `Unknown` where
/// the rule is not established or the files do not decide it; callers treat it
/// as accessible, so no valid member is rejected for want of evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Access {
    Accessible,
    Inaccessible,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Modifier {
    Private,
    Protected,
    Public,
    Global,
}

/// The declarations a call may reach.
#[derive(Debug, Default)]
pub(super) struct OverrideFamily {
    pub members: Vec<MemberRef>,
    /// False when a platform type may declare the method too, or a method
    /// whose parameter list is unfinished may belong.
    pub complete: bool,
}

/// Platform types that projects replace with test doubles. An unrelated
/// package's double must not hide the real one. Sorted for binary search.
const PLATFORM_NAMES: &[&str] = &[
    "apexclass",
    "apexpages",
    "approval",
    "assert",
    "auth",
    "blob",
    "boolean",
    "cache",
    "callable",
    "comparable",
    "connectapi",
    "continuation",
    "crypto",
    "database",
    "date",
    "datetime",
    "decimal",
    "dom",
    "double",
    "encodingutil",
    "event",
    "eventbus",
    "exception",
    "flow",
    "http",
    "httpcalloutmock",
    "httprequest",
    "httpresponse",
    "id",
    "integer",
    "iterable",
    "iterator",
    "json",
    "label",
    "limits",
    "list",
    "logginglevel",
    "long",
    "map",
    "matcher",
    "math",
    "messaging",
    "metadata",
    "network",
    "object",
    "organization",
    "page",
    "pagereference",
    "pattern",
    "process",
    "profile",
    "queryexception",
    "queueable",
    "queueablecontext",
    "quiddity",
    "reports",
    "request",
    "restcontext",
    "schedulable",
    "schema",
    "search",
    "security",
    "set",
    "site",
    "sobject",
    "sobjecttype",
    "string",
    "system",
    "test",
    "time",
    "timezone",
    "trigger",
    "triggeroperation",
    "type",
    "url",
    "user",
    "userinfo",
    "uuid",
    "version",
];

impl WorkspaceIndex {
    /// The innermost project and package directory holding a normalized path.
    pub(super) fn owner_of(&self, file: &str) -> Owner {
        let deepest = |roots: &mut dyn Iterator<Item = (usize, &str)>| {
            roots
                .filter(|(_, root)| is_inside(file, root))
                .max_by_key(|(_, root)| root.len())
                .map(|(index, _)| index)
        };
        let project = deepest(
            &mut self
                .layout
                .projects
                .iter()
                .enumerate()
                .map(|(index, project)| (index, project.root.as_str())),
        );
        let unit = project.and_then(|project| {
            deepest(
                &mut self.layout.projects[project]
                    .units
                    .iter()
                    .enumerate()
                    .map(|(index, unit)| (index, unit.root.as_str())),
            )
            .map(|unit| (project, unit))
        });
        Owner { project, unit }
    }

    fn unit(&self, id: UnitId) -> &PackageUnit {
        &self.layout.projects[id.0].units[id.1]
    }

    /// A project's namespace; empty for none and outside every project.
    fn namespace(&self, project: Option<usize>) -> &str {
        project.map_or("", |project| {
            self.layout.projects[project].namespace.as_str()
        })
    }
}

/// Every pair of units where the first reaches the second along declared
/// dependencies: direct ones, or transitively where the unit asks for it.
pub(super) fn reaching_units(layout: &WorkspaceLayout) -> HashSet<(UnitId, UnitId)> {
    let units: Vec<(UnitId, &PackageUnit)> = layout
        .projects
        .iter()
        .enumerate()
        .flat_map(|(project, spec)| {
            spec.units
                .iter()
                .enumerate()
                .map(move |(unit, package)| ((project, unit), package))
        })
        .collect();
    let mut reaches = HashSet::new();
    for &(from, source) in &units {
        let mut pending: VecDeque<_> = source.dependencies.iter().collect();
        while let Some(dependency) = pending.pop_front() {
            for &(to, candidate) in &units {
                if to != from
                    && dependency_matches(dependency, candidate)
                    && reaches.insert((from, to))
                    && source.transitive_dependencies
                {
                    pending.extend(&candidate.dependencies);
                }
            }
        }
    }
    reaches
}

/// Answers about declarations for one request.
pub(super) struct Declarations<'a> {
    pub index: &'a WorkspaceIndex,
    ancestors: RefCell<HashMap<TypeId, Rc<Ancestors>>>,
    /// Who extends or implements whom, built once per request.
    below: OnceCell<Below>,
}

/// Every type's place below others, as the supertypes the files write
/// resolve: what a downward question reads.
#[derive(Debug, Default)]
struct Below {
    /// Types each supertype is directly extended or implemented by, in key
    /// order, each once.
    children: HashMap<TypeId, Vec<TypeId>>,
    /// Types that write a supertype which may mean each of several types,
    /// by each of those types, in key order: they may be its children, and
    /// the files do not say.
    maybe_children: HashMap<TypeId, Vec<TypeId>>,
    /// Types with a list of supertypes cut off, in key order.
    cut: Vec<TypeId>,
}

impl<'a> Declarations<'a> {
    pub fn new(index: &'a WorkspaceIndex) -> Self {
        Self {
            index,
            ancestors: RefCell::default(),
            below: OnceCell::new(),
        }
    }

    /// The record of a type this request got from the index, which holds it
    /// for as long as the request borrows the index.
    fn record(&self, id: TypeId) -> &'a IndexedType {
        self.index
            .record(id)
            .expect("a resolved type stays indexed while the index is borrowed")
    }

    pub fn item(&self, id: TypeId) -> &'a TypeItem {
        &self.record(id).item
    }

    pub fn file(&self, id: TypeId) -> &'a str {
        &self.record(id).file
    }

    pub fn member(&self, member: MemberRef) -> &'a MemberItem {
        &self.item(member.owner).members[member.index]
    }

    pub fn members(&self, owner: TypeId) -> impl Iterator<Item = MemberRef> + use<'a> {
        (0..self.item(owner).members.len()).map(move |index| MemberRef { owner, index })
    }

    /// Offset of a type's name.
    pub fn type_offset(&self, id: TypeId) -> u32 {
        let item = self.item(id);
        self.index.files[self.file(id)].positions.types[&item.key]
    }

    /// End of a type's declaration.
    pub fn type_end(&self, id: TypeId) -> u32 {
        self.type_span(id).end
    }

    /// Where a type's declaration starts and ends.
    pub fn type_span(&self, id: TypeId) -> Span {
        let item = self.item(id);
        self.index.files[self.file(id)].positions.type_spans[&item.key]
    }

    /// Offset of a member's name.
    pub fn member_offset(&self, member: MemberRef) -> u32 {
        self.member_place(member).offset
    }

    /// Where a member's name and declaration are.
    pub fn member_place(&self, member: MemberRef) -> MemberPlace {
        self.index.files[self.file(member.owner)].positions.members[&self.member(member).key]
    }

    /// Types declared in a normalized path, inner types included.
    pub fn types_in(&self, file: &str) -> &'a [TypeId] {
        self.index
            .files
            .get(file)
            .map_or(&[], |state| state.types.as_slice())
    }

    /// The name of the type that encloses a type, as written.
    pub fn outer_name(&self, id: TypeId) -> Option<&'a str> {
        self.enclosing(id)
            .map(|outer| self.item(outer).name.as_str())
    }

    /// The type directly around an inner type.
    pub fn enclosing(&self, id: TypeId) -> Option<TypeId> {
        let key = &self.item(id).key;
        let (_, outer) = key.qualified_name.split_last()?;
        self.types_in(&key.file)
            .iter()
            .copied()
            .find(|&candidate| self.item(candidate).key.qualified_name == outer)
    }

    /// Resolves `Name`, `Outer.Inner`, `ns.Name` or `ns.Outer.Inner` as seen
    /// from a file, to the best-ranked candidates only: more than one means the
    /// reference is ambiguous, and callers must not pick silently.
    ///
    /// Type arguments and a trailing `[]` are ignored. A simple name first
    /// means an inner type of the referring file. Of the other declarations the
    /// file may see, its own beat declared dependencies', which beat undeclared
    /// ones. Candidates come in key order.
    pub fn resolve(&self, reference: &str, from_file: &str) -> Vec<(TypeId, Visibility)> {
        let name = reference.split('<').next().unwrap_or_default();
        let name = name.strip_suffix("[]").unwrap_or(name);
        let parts: Vec<String> = name
            .split('.')
            .map(|part| part.trim().to_ascii_lowercase())
            .collect();
        if let [simple] = parts.as_slice()
            && let Some(inner) = self.types_in(from_file).iter().copied().find(|&id| {
                let path = &self.item(id).key.qualified_name;
                path.len() > 1 && path.last() == Some(simple)
            })
        {
            return vec![(inner, Visibility::Own)];
        }

        let from = self.index.owner_of(from_file);
        let wanted = parts.last().and_then(|name| self.index.names.lookup(name));
        let declared = wanted.and_then(|name| self.index.by_name.get(&name));
        let mut candidates: Vec<(TypeId, Visibility)> = Vec::new();
        for &id in declared.into_iter().flatten() {
            if !self.is_named(id, &parts, self.index.namespace(from.project)) {
                continue;
            }
            let Some(visibility) = self.visibility(from, id) else {
                continue;
            };
            if self.is_beyond_boundary(from_file, from, id, visibility) {
                continue;
            }
            // A class named like a platform type shadows it only where it is
            // surely deployed: not from undeclared packages, nor into code
            // outside package directories, which is deployed on its own.
            let is_unsure = visibility == Visibility::Undeclared
                || (from.unit.is_none() && self.record(id).owner.unit.is_some());
            if is_unsure && PLATFORM_NAMES.binary_search(&parts[0].as_str()).is_ok() {
                continue;
            }
            candidates.push((id, visibility));
        }
        if let Some(best) = candidates.iter().map(|&(_, visibility)| visibility).min() {
            candidates.retain(|&(_, visibility)| visibility == best);
        }
        candidates
    }

    /// Whether the project boundary keeps a type from an Apex file, as the
    /// host's: an undeclared type of another project, or of none, unless the
    /// layout allows [`WorkspaceLayout::cross_project_apex`]. Sibling package
    /// directories of one project stay within it.
    ///
    /// Every step of an expression, supertype and member type resolves from
    /// the Apex file that writes it, so none can rest on a type its project
    /// cannot compile against (#292). Metadata and markup that name a class,
    /// such as a page's controller, are not kept to it, as the host's routing
    /// does not keep them.
    fn is_beyond_boundary(
        &self,
        from_file: &str,
        from: Owner,
        id: TypeId,
        visibility: Visibility,
    ) -> bool {
        visibility == Visibility::Undeclared
            && !self.index.layout.cross_project_apex
            && is_apex_file(from_file)
            && self.record(id).owner.project != from.project
    }

    /// The one type a reference means, or `None` when there is none or several.
    pub fn resolve_one(&self, reference: &str, from_file: &str) -> Option<TypeId> {
        match self.resolve(reference, from_file).as_slice() {
            &[(id, _)] => Some(id),
            _ => None,
        }
    }

    /// Whether lower-case reference parts name a type: `Outer.Inner` exactly,
    /// or prefixed with the type's namespace. Triggers are never types.
    fn is_named(&self, id: TypeId, parts: &[String], from_namespace: &str) -> bool {
        let record = self.record(id);
        if record.item.kind == TypeKind::Trigger {
            return false;
        }
        let path = record.item.key.qualified_name.as_slice();
        let namespace = self.index.namespace(record.owner.unit.map(|unit| unit.0));
        if !namespace.is_empty()
            && let Some((first, rest)) = parts.split_first()
            && first.eq_ignore_ascii_case(namespace)
            && rest == path
        {
            return true;
        }
        // Unqualified names never cross into a foreign namespace.
        parts == path && (namespace.is_empty() || namespace.eq_ignore_ascii_case(from_namespace))
    }

    /// How code owned by `from` sees a type, or `None` when it cannot.
    ///
    /// An inner type is never more visible than the types that enclose it, and
    /// managed code exposes only what is `global`, or `@NamespaceAccessible`
    /// within its namespace. The project boundary is [`Self::resolve`]'s.
    pub fn visibility(&self, from: Owner, id: TypeId) -> Option<Visibility> {
        let owner = self.record(id).owner;
        let Some(from_unit) = from.unit else {
            // Code outside package directories belongs to its project as a
            // whole, as unpackaged source does.
            if owner.project == from.project {
                return Some(Visibility::Own);
            }
            return match owner.unit {
                None => Some(Visibility::Undeclared),
                Some(unit) => self
                    .is_exposed(from, id, unit)
                    .then_some(Visibility::Undeclared),
            };
        };
        let Some(unit) = owner.unit else {
            return Some(Visibility::Undeclared);
        };
        let from_package = &self.index.unit(from_unit).package_name;
        if from_unit == unit || (from_unit.0 == unit.0 && from_package.is_none()) {
            return Some(Visibility::Own);
        }
        // A package never contains or depends on unpackaged source.
        if from_package.is_some() && self.index.unit(unit).package_name.is_none() {
            return None;
        }
        if !self.is_exposed(from, id, unit) {
            return None;
        }
        Some(if self.index.reaches.contains(&(from_unit, unit)) {
            Visibility::Declared
        } else {
            Visibility::Undeclared
        })
    }

    /// Whether a type of another package is exposed to code owned by `from`.
    fn is_exposed(&self, from: Owner, id: TypeId, unit: UnitId) -> bool {
        let namespace = self.index.namespace(Some(unit.0));
        if namespace.is_empty() {
            return true;
        }
        let chain: Vec<&TypeItem> = std::iter::successors(Some(id), |&inner| self.enclosing(inner))
            .map(|id| self.item(id))
            .collect();
        chain.iter().all(|item| has(&item.modifiers, "global"))
            || (namespace.eq_ignore_ascii_case(self.index.namespace(from.project))
                && chain
                    .iter()
                    .all(|item| has_annotation(&item.annotations, "namespaceaccessible")))
    }

    /// Supertypes breadth first, one inheritance level at a time, each resolved
    /// from the file that declares it. A supertype that is not exactly one
    /// workspace type ends its branch and is recorded as outside; a list cut
    /// off anywhere on the walk marks the whole answer truncated.
    pub fn ancestors(&self, owner: TypeId) -> Rc<Ancestors> {
        if let Some(known) = self.ancestors.borrow().get(&owner) {
            return Rc::clone(known);
        }
        let mut seen = HashSet::from([owner]);
        let mut found = Ancestors::default();
        let mut level = vec![owner];
        while !level.is_empty() {
            let mut next = Vec::new();
            for current in level {
                let item = self.item(current);
                found.truncated_superclass |= item.incomplete_superclass;
                found.truncated_interfaces |= item.incomplete_interfaces;
                let superclasses = superclass_names(item).len();
                for (index, super_type) in item.super_types.iter().enumerate() {
                    if let Some(id) = self.resolve_one(&super_type.written, self.file(current)) {
                        if seen.insert(id) {
                            next.push(id);
                        }
                    } else {
                        found.outside_superclass |= index < superclasses;
                        found.outside.insert(platform_name(&super_type.written));
                    }
                }
            }
            // Stable, so declaration order holds within classes and interfaces.
            next.sort_by_key(|&id| self.item(id).kind == TypeKind::Interface);
            found.types.extend(&next);
            level = next;
        }
        let found = Rc::new(found);
        self.ancestors.borrow_mut().insert(owner, Rc::clone(&found));
        found
    }

    /// A type, then its supertypes.
    fn lineage(&self, owner: TypeId) -> Vec<TypeId> {
        let mut types = vec![owner];
        types.extend(&self.ancestors(owner).types);
        types
    }

    fn below(&self) -> &Below {
        self.below.get_or_init(|| {
            let mut below = Below::default();
            for &id in self.index.type_ids.values() {
                let record = self.record(id);
                // A trigger's supertype is its object, which it does not
                // extend.
                if record.item.kind == TypeKind::Trigger {
                    continue;
                }
                if record.item.incomplete_superclass || record.item.incomplete_interfaces {
                    below.cut.push(id);
                }
                for super_type in &record.item.super_types {
                    let (edges, parents) =
                        match self.resolve(&super_type.written, &record.file).as_slice() {
                            &[(parent, _)] => (&mut below.children, vec![parent]),
                            [] => continue,
                            candidates => (
                                &mut below.maybe_children,
                                candidates.iter().map(|&(parent, _)| parent).collect(),
                            ),
                        };
                    // `class S extends S`, which Apex refuses: no edge.
                    for parent in parents.into_iter().filter(|&parent| parent != id) {
                        let listed = edges.entry(parent).or_default();
                        // One type writes the same supertype twice at most
                        // in a row: its supertypes are read together.
                        if listed.last() != Some(&id) {
                            listed.push(id);
                        }
                    }
                }
            }
            below
        })
    }

    /// The types that directly extend or implement a type, in key order.
    pub fn subtypes(&self, owner: TypeId) -> &[TypeId] {
        self.below().children.get(&owner).map_or(&[], Vec::as_slice)
    }

    /// Whether the files say every type below some `targets` is among
    /// `known`: no other type may still name one of them as its supertype.
    ///
    /// One may when a supertype it writes may mean several types, a target
    /// among them; or when it has a list of supertypes cut off and can see a
    /// target that the cut list could name: a class for a cut `extends`
    /// clause, an interface for a cut list of interfaces. A supertype
    /// outside the workspace cannot lead to a workspace type, and a target
    /// itself is never below the others. `targets` are a type, for its
    /// direct subtypes, or a type and its descendants, for every type below
    /// it.
    pub fn is_below_complete(&self, targets: &[TypeId], known: &HashSet<TypeId>) -> bool {
        let below = self.below();
        let target_set: HashSet<TypeId> = targets.iter().copied().collect();
        let is_open = |id: &TypeId| !known.contains(id) && !target_set.contains(id);
        let maybe_named = targets
            .iter()
            .flat_map(|target| below.maybe_children.get(target).into_iter().flatten())
            .any(is_open);
        if maybe_named {
            return false;
        }
        !below.cut.iter().filter(|id| is_open(id)).any(|&cut| {
            let item = self.item(cut);
            targets.iter().any(|&target| {
                let may_name = match self.item(target).kind {
                    TypeKind::Class => item.incomplete_superclass,
                    TypeKind::Interface => item.incomplete_interfaces,
                    TypeKind::Enum | TypeKind::Trigger => false,
                };
                may_name && self.can_resolve_to(self.file(cut), target)
            })
        })
    }

    /// Whether a name written in a file may resolve to a type: the file sees
    /// it, within the project boundary. A better candidate of the same name
    /// may still win.
    fn can_resolve_to(&self, from_file: &str, id: TypeId) -> bool {
        let from = self.index.owner_of(from_file);
        self.visibility(from, id)
            .is_some_and(|visibility| !self.is_beyond_boundary(from_file, from, id, visibility))
    }

    /// Every workspace type that extends or implements a type, at any depth.
    pub fn descendants(&self, owner: TypeId) -> Vec<TypeId> {
        self.descendants_along(owner, |_, _| true)
    }

    /// Whether the supertype `parent` that `child` writes closes an
    /// inheritance cycle: `parent` is `child` or inherits from it. Apex
    /// refuses one, and the files do not say what either type extends.
    pub fn closes_cycle(&self, child: TypeId, parent: TypeId) -> bool {
        child == parent || self.ancestors(parent).types.contains(&child)
    }

    /// The direct subtypes whose edge closes no inheritance cycle, and
    /// whether one that does was left out.
    pub fn subtypes_outside_cycles(&self, owner: TypeId) -> (Vec<TypeId>, bool) {
        let all = self.subtypes(owner);
        let outside: Vec<TypeId> = all
            .iter()
            .copied()
            .filter(|&child| !self.closes_cycle(child, owner))
            .collect();
        let was_left_out = outside.len() < all.len();
        (outside, was_left_out)
    }

    /// `descendants` reached without an edge that closes an inheritance
    /// cycle, and whether such an edge was left out.
    pub fn descendants_outside_cycles(&self, owner: TypeId) -> (Vec<TypeId>, bool) {
        let mut was_left_out = false;
        let found = self.descendants_along(owner, |child, parent| {
            let is_cycle = self.closes_cycle(child, parent);
            was_left_out |= is_cycle;
            !is_cycle
        });
        (found, was_left_out)
    }

    /// The types below a type along the edges, child then parent, that
    /// `follows` accepts.
    fn descendants_along(
        &self,
        owner: TypeId,
        mut follows: impl FnMut(TypeId, TypeId) -> bool,
    ) -> Vec<TypeId> {
        let mut seen = HashSet::from([owner]);
        let mut found = Vec::new();
        let mut pending = vec![owner];
        while let Some(current) = pending.pop() {
            for &child in self.subtypes(current) {
                if follows(child, current) && seen.insert(child) {
                    found.push(child);
                    pending.push(child);
                }
            }
        }
        found
    }

    /// Whether `subtype` is `supertype` or inherits from it; `None` when an
    /// unresolved or unwritten supertype might still lead there. Only a
    /// superclass can lead to a class.
    pub fn is_subtype(&self, subtype: TypeId, supertype: TypeId) -> Option<bool> {
        if subtype == supertype {
            return Some(true);
        }
        let ancestors = self.ancestors(subtype);
        if ancestors.types.contains(&supertype) {
            return Some(true);
        }
        let is_decided = if self.item(supertype).kind == TypeKind::Interface {
            ancestors.is_complete()
        } else {
            ancestors.are_superclasses_complete()
        };
        is_decided.then_some(false)
    }

    /// Members of a name on a type and its known supertypes. Of members with
    /// one signature only the nearest is returned, so all overloads are; a
    /// member whose parameter list is unfinished neither hides nor is hidden.
    pub fn resolve_member(&self, owner: TypeId, name: &str) -> Vec<MemberRef> {
        self.nearest_members(owner, |member| member.name.eq_ignore_ascii_case(name))
    }

    /// Every member of a type and its known supertypes, the nearest of each
    /// signature, and every member whose parameter list is unfinished.
    pub fn members_of(&self, owner: TypeId) -> Vec<MemberRef> {
        self.nearest_members(owner, |_| true)
    }

    fn nearest_members(
        &self,
        owner: TypeId,
        is_wanted: impl Fn(&MemberItem) -> bool,
    ) -> Vec<MemberRef> {
        let mut signatures = HashSet::new();
        let mut found = Vec::new();
        for current in self.lineage(owner) {
            for member in self.members(current) {
                if is_wanted(self.member(member))
                    && self
                        .signature(member)
                        .is_none_or(|signature| signatures.insert(signature))
                {
                    found.push(member);
                }
            }
        }
        found
    }

    /// Lower-case name, plus canonical parameter types for methods and
    /// constructors, so equal signatures compare equal across files. `None`
    /// when the parameter list is unfinished: the signature is not known.
    pub fn signature(&self, member: MemberRef) -> Option<String> {
        let item = self.member(member);
        let name = item.name.to_ascii_lowercase();
        if !matches!(item.key.kind, MemberKind::Method | MemberKind::Constructor) {
            return Some(name);
        }
        if item.incomplete {
            return None;
        }
        let file = self.file(member.owner);
        let types: Vec<_> = item
            .params
            .iter()
            .map(|(_, ty)| self.canonical_type(&ty.written, file))
            .collect();
        Some(format!("{name}({})", types.join(",")))
    }

    /// One spelling per type, in lower case: `List<X>` for `X[]`, a workspace
    /// type as its unit and path, any other without `System.` or `Schema.`.
    pub fn canonical_type(&self, written: &str, file: &str) -> String {
        let lists = arrays_as_lists(written);
        let mut canonical = String::with_capacity(lists.len());
        let mut rest = lists.as_str();
        while let Some(start) = rest.find(|c: char| c.is_ascii_alphabetic() || c == '_') {
            let name = &rest[start..];
            let end = name
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.'))
                .unwrap_or(name.len());
            canonical.push_str(&rest[..start]);
            let name = &name[..end];
            if let Some(id) = self.resolve_one(name, file) {
                let record = self.record(id);
                let unit = record.owner.unit.map(|unit| &self.index.unit(unit).root);
                canonical.push_str(unit.map_or("", String::as_str));
                canonical.push(':');
                canonical.push_str(&record.item.key.qualified_name.join("."));
            } else {
                canonical.push_str(strip_namespace(name, &["system.", "schema."]));
            }
            rest = &rest[start + end..];
        }
        canonical.push_str(rest);
        canonical.make_ascii_lowercase();
        canonical
    }

    /// Declarations a call to this member may reach, itself included: what it
    /// overrides or implements, and what overrides or implements any of those.
    ///
    /// Only instance methods and properties that are not private take part;
    /// anything else is its own family. A method whose parameter list is
    /// unfinished may belong to the family of any method of its name, so where
    /// one is declared in the family's types the family is not complete.
    pub fn override_family(&self, member: MemberRef) -> OverrideFamily {
        let item = self.member(member);
        if !is_overridable(item) {
            return OverrideFamily {
                members: vec![member],
                complete: true,
            };
        }
        let Some(wanted) = self.signature(member) else {
            return OverrideFamily {
                members: vec![member],
                complete: false,
            };
        };
        let declares = |owner: TypeId| {
            self.members(owner)
                .filter(|&candidate| {
                    is_overridable(self.member(candidate))
                        && self.signature(candidate).as_ref() == Some(&wanted)
                })
                .collect::<Vec<_>>()
        };
        let declares_unfinished = |owner: TypeId| {
            self.members(owner).any(|candidate| {
                let candidate = self.member(candidate);
                candidate.incomplete
                    && is_overridable(candidate)
                    && candidate.name.eq_ignore_ascii_case(&item.name)
            })
        };
        let declaring_ancestors = |owner: TypeId| {
            let ancestors = self.ancestors(owner);
            ancestors
                .types
                .iter()
                .copied()
                .filter(|&ancestor| !declares(ancestor).is_empty())
                .collect::<Vec<_>>()
        };

        let mut family = OverrideFamily {
            members: Vec::new(),
            complete: true,
        };
        let mut visited = HashSet::new();
        let mut pending = vec![member.owner];
        while let Some(current) = pending.pop() {
            if !visited.insert(current) {
                continue;
            }
            // A type in the family, or one it inherits from, may declare the
            // method with a parameter list that is unfinished.
            let ancestors = self.ancestors(current);
            family.complete &= !declares_unfinished(current)
                && !ancestors
                    .types
                    .iter()
                    .any(|&ancestor| declares_unfinished(ancestor));
            let own_members = declares(current);
            pending.extend(declaring_ancestors(current));
            if own_members.is_empty() {
                continue;
            }
            family.members.extend(own_members);
            // An unresolved supertype may declare it too.
            family.complete &= ancestors.is_complete();
            for below in self.descendants(current) {
                pending.push(below);
                // A class may inherit the method for an interface it implements.
                pending.extend(declaring_ancestors(below));
            }
        }
        family
    }

    /// Whether code in `from_file`, inside `from` (its enclosing types,
    /// innermost first; empty outside any type), may use a member.
    ///
    /// Within the top-level type that declares it, everything is accessible.
    /// `private`, the default, is accessible nowhere else and `protected` only
    /// in subclasses, except to test classes when `@TestVisible`. Across a
    /// managed package's boundary only `global` members are, or
    /// `@NamespaceAccessible` ones within the namespace.
    pub fn access(&self, from_file: &str, from: &[TypeId], member: MemberRef) -> Access {
        let item = self.member(member);
        let owner = self.record(member.owner);
        let modifier = modifier_of(owner.item.kind, item);
        if modifier == Some(Modifier::Global) {
            return Access::Accessible;
        }
        let outermost = from.last().map(|&id| self.record(id));
        if outermost.is_some_and(|outermost| {
            outermost.file == owner.file
                && outermost.item.key.qualified_name.first()
                    == owner.item.key.qualified_name.first()
        }) {
            return Access::Accessible;
        }
        let Some(modifier) = modifier else {
            return Access::Unknown;
        };

        let from_owner = self.index.owner_of(from_file);
        let namespace = self.index.namespace(owner.owner.unit.map(|unit| unit.0));
        let crosses_package = !namespace.is_empty()
            && self.visibility(from_owner, member.owner) != Some(Visibility::Own);
        if modifier == Modifier::Public {
            let is_shared = namespace
                .eq_ignore_ascii_case(self.index.namespace(from_owner.project))
                && has_annotation(&item.annotations, "namespaceaccessible");
            return if !crosses_package || is_shared {
                Access::Accessible
            } else {
                Access::Inaccessible
            };
        }
        let is_test_visible = has_annotation(&item.annotations, "testvisible")
            && outermost
                .is_some_and(|outermost| has_annotation(&outermost.item.annotations, "istest"));
        if is_test_visible {
            return if crosses_package {
                Access::Unknown
            } else {
                Access::Accessible
            };
        }
        if modifier == Modifier::Private {
            return Access::Inaccessible;
        }
        match self.is_subclass(from, member.owner) {
            Some(false) => Access::Inaccessible,
            Some(true) if !crosses_package => Access::Accessible,
            _ => Access::Unknown,
        }
    }

    /// Whether any of the types extends `owner`; `None` when no known supertype
    /// does but one did not resolve.
    fn is_subclass(&self, types: &[TypeId], owner: TypeId) -> Option<bool> {
        let mut is_complete = true;
        for &id in types {
            let ancestors = self.ancestors(id);
            if ancestors.types.contains(&owner) {
                return Some(true);
            }
            is_complete &= ancestors.are_superclasses_complete();
        }
        is_complete.then_some(false)
    }

    /// Types code in a file can name, each spelled as it would: its own inner
    /// types and its namespace's top-level types by name, others' as
    /// `ns.Name`. Ambiguous types and those of projects the file does not
    /// depend on are left out. Inner types come first, in declaration order,
    /// then the others in key order.
    pub fn types_named_from(&self, from_file: &str) -> Vec<(String, TypeId)> {
        let from = self.index.owner_of(from_file);
        let own_namespace = self.index.namespace(from.project);
        let mut named: Vec<(String, TypeId)> = self
            .types_in(from_file)
            .iter()
            .filter(|&&id| self.item(id).key.qualified_name.len() > 1)
            .map(|&id| (self.item(id).name.clone(), id))
            .collect();
        for &candidate in self.index.type_ids.values() {
            let record = self.record(candidate);
            if record.item.key.qualified_name.len() > 1 {
                continue;
            }
            let namespace = self.index.namespace(record.owner.unit.map(|unit| unit.0));
            let label = if namespace.is_empty() || namespace.eq_ignore_ascii_case(own_namespace) {
                record.item.name.clone()
            } else {
                format!("{namespace}.{}", record.item.name)
            };
            if let [(id, visibility)] = self.resolve(&label, from_file).as_slice()
                && *id == candidate
                && *visibility != Visibility::Undeclared
            {
                named.push((label, *id));
            }
        }
        named
    }

    /// Files mentioning an identifier, in path order.
    pub fn files_mentioning(&self, identifier: &str) -> Vec<&'a str> {
        self.files_mentioning_after(identifier, None, usize::MAX).0
    }

    /// The first `limit` files in path order that mention an identifier and
    /// whose paths sort after `after`, and whether more follow; a `limit` of
    /// 0 lists one, so that a host asking after each page advances. The work
    /// that grows with the answer, copying and encoding paths, is bounded
    /// by `limit`; finding them reads every file's sorted names once.
    pub fn files_mentioning_after(
        &self,
        identifier: &str,
        after: Option<&str>,
        limit: usize,
    ) -> (Vec<&'a str>, bool) {
        let Some(name) = self.index.names.lookup(identifier) else {
            return (Vec::new(), false);
        };
        let limit = limit.max(1);
        let mut files: Vec<&str> = self
            .index
            .files
            .iter()
            .filter(|(file, _)| after.is_none_or(|after| file.as_str() > after))
            .filter(|(_, state)| state.mentions.binary_search(&name).is_ok())
            .map(|(file, _)| file.as_str())
            .collect();
        let has_more = files.len() > limit;
        if has_more {
            files.select_nth_unstable(limit);
            files.truncate(limit);
        }
        files.sort_unstable();
        (files, has_more)
    }
}

/// A platform type without qualifier, type arguments or letter case.
pub(super) fn platform_name(written: &str) -> String {
    let name = written.split('<').next().unwrap_or_default();
    strip_namespace(name, &["system.", "database.", "schema."])
        .trim()
        .to_ascii_lowercase()
}

pub(super) fn strip_namespace<'n>(name: &'n str, namespaces: &[&str]) -> &'n str {
    namespaces
        .iter()
        .find_map(|namespace| {
            let head = name.get(..namespace.len())?;
            head.eq_ignore_ascii_case(namespace)
                .then(|| &name[namespace.len()..])
        })
        .unwrap_or(name)
}

/// A type without whitespace and with every `X[]` written `List<X>`, so
/// `X[][]` is `List<List<X>>`.
fn arrays_as_lists(written: &str) -> String {
    let mut lists: String = written.chars().filter(|c| !c.is_whitespace()).collect();
    let mut from = 0;
    while let Some(brackets) = lists[from..].find("[]").map(|found| from + found) {
        if let Some(start) = element_start(&lists[..brackets]) {
            let element = &lists[start..brackets];
            let list = format!("List<{element}>");
            lists.replace_range(start..brackets + 2, &list);
            from = start;
        } else {
            from = brackets + 2;
        }
    }
    lists
}

/// Where the type that ends a text starts: a dotted name with balanced type
/// arguments, or `None` when the text ends in something else.
fn element_start(text: &str) -> Option<usize> {
    let mut name_end = text.len();
    if text.ends_with('>') {
        let mut depth = 0i32;
        name_end = text
            .char_indices()
            .rev()
            .find(|&(_, c)| {
                depth += match c {
                    '>' => 1,
                    '<' => -1,
                    _ => 0,
                };
                depth == 0
            })?
            .0;
    }
    let start = text[..name_end]
        .rfind(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.'))
        .map_or(0, |before| {
            before + text[before..].chars().next().map_or(1, char::len_utf8)
        });
    (start < name_end).then_some(start)
}

/// Whether modifiers, which are lower case, include one.
pub(super) fn has(modifiers: &[String], wanted: &str) -> bool {
    modifiers.iter().any(|modifier| modifier == wanted)
}

pub(super) fn has_annotation(annotations: &[(String, String)], wanted: &str) -> bool {
    annotations
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case(wanted))
}

/// Whether a member is private, as written or by default: a class's member
/// without an access modifier that is not virtual, abstract or an override.
pub(super) fn is_private(owner: TypeKind, member: &MemberItem) -> bool {
    matches!(modifier_of(owner, member), Some(Modifier::Private))
}

/// A member's access, or `None` where its default is not established. Enum
/// values share their enum's, which type resolution has judged.
fn modifier_of(owner: TypeKind, member: &MemberItem) -> Option<Modifier> {
    let modifiers = &member.modifiers;
    if member.key.kind == MemberKind::EnumValue
        || has(modifiers, "global")
        || has(modifiers, "webservice")
    {
        return Some(Modifier::Global);
    }
    for (name, modifier) in [
        ("public", Modifier::Public),
        ("protected", Modifier::Protected),
        ("private", Modifier::Private),
    ] {
        if has(modifiers, name) {
            return Some(modifier);
        }
    }
    let may_dispatch = ["override", "virtual", "abstract"]
        .iter()
        .any(|modifier| has(modifiers, modifier));
    (owner != TypeKind::Interface && !may_dispatch).then_some(Modifier::Private)
}

/// Instance methods and properties that are not private.
pub(super) fn is_overridable(member: &MemberItem) -> bool {
    matches!(member.key.kind, MemberKind::Method | MemberKind::Property)
        && !has(&member.modifiers, "static")
        && !has(&member.modifiers, "private")
}

/// Whether a normalized path is an Apex class or trigger, as the host's
/// `isApexFile` judges it.
fn is_apex_file(file: &str) -> bool {
    file.rsplit_once('.').is_some_and(|(_, extension)| {
        extension.eq_ignore_ascii_case("cls") || extension.eq_ignore_ascii_case("trigger")
    })
}

#[cfg(test)]
mod tests {
    use super::{PLATFORM_NAMES, arrays_as_lists};

    #[test]
    fn platform_names_are_sorted_for_binary_search() {
        assert!(PLATFORM_NAMES.is_sorted());
    }

    #[test]
    fn arrays_are_written_as_lists() {
        assert_eq!(arrays_as_lists("X [] []"), "List<List<X>>");
        assert_eq!(
            arrays_as_lists("Map<Id, a.B[]>[]"),
            "List<Map<Id,List<a.B>>>"
        );
        assert_eq!(arrays_as_lists("[]"), "[]");
    }
}
