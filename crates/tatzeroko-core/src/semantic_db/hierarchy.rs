//! Type hierarchy and the implementations of a type: what a type extends or
//! implements, what extends or implements it, and the classes that are one.
//!
//! Answers name types as [`Item`]s and say how far the files decide them.
//! Each supertype resolves from the file that writes it, as every name does,
//! so a supertype the declaring file's project cannot see is outside. A
//! subtype is a type whose own supertype resolves to the type asked about,
//! so no subtype lies beyond its own project's boundary. `complete` is false
//! wherever the files leave a supertype or subtype open: a list of
//! supertypes cut off, a supertype that is ambiguous or outside the
//! workspace (see [`Declarations::is_below_complete`]).

use std::collections::HashSet;

use serde::Serialize;

use super::declarations::{
    Declarations, MemberRef, has, is_overridable, is_private, superclass_names,
};
use super::items::{Certainty, ClassifiedItem, Item};
use super::questions::{QuestionText, query_place, with_resolver};
use super::resolver::Reference;
use super::schema::Schema;
use super::{SymbolKey, TypeId, TypeKind, WorkspaceIndex};

/// A supertype written as a name that more than one type may mean.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Ambiguous {
    /// The name as written.
    pub written: String,
    /// Every type it may mean, in key order.
    pub candidates: Vec<Item>,
}

/// The types a type directly extends or implements.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Supertypes {
    /// Each supertype that resolves to one workspace type, in the order
    /// written, `confirmed`.
    pub items: Vec<ClassifiedItem>,
    /// Supertypes that resolve to several.
    pub ambiguous: Vec<Ambiguous>,
    /// Supertypes that resolve to none, as written, type arguments kept:
    /// platform and managed types, and types the file cannot see.
    pub outside: Vec<String>,
    /// False when a supertype is ambiguous or outside, or a list of them was
    /// cut off, so that the files do not say every supertype.
    pub complete: bool,
}

/// The types that directly extend or implement a type.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Subtypes {
    /// In key order, `confirmed`.
    pub items: Vec<ClassifiedItem>,
    /// False when a type that may name this one among its supertypes is not
    /// listed: see [`Declarations::is_below_complete`].
    pub complete: bool,
}

/// The implementations of a type or member.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Implementations {
    /// A type's in key order, `confirmed`; a member's by file and offset,
    /// `confirmed` or `possible`.
    pub items: Vec<ClassifiedItem>,
    /// False when the files leave an implementation open.
    pub complete: bool,
    /// Names as written outside the workspace that may hold more.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outside: Vec<String>,
}

impl WorkspaceIndex {
    /// The types the type a key names directly extends or implements; `None`
    /// when the key names no type now. A trigger has none: the object it is
    /// on is not a supertype.
    #[must_use]
    pub fn supertypes(&self, key: &SymbolKey) -> Option<Supertypes> {
        let owner = self.type_of(key)?;
        let declarations = Declarations::new(self);
        let item = declarations.item(owner);
        if item.kind == TypeKind::Trigger {
            return Some(Supertypes {
                complete: true,
                ..Supertypes::default()
            });
        }
        let file = declarations.file(owner);
        let mut found = Supertypes::default();
        let mut listed = HashSet::new();
        let mut is_in_cycle = false;
        for super_type in &item.super_types {
            match declarations.resolve(&super_type.written, file).as_slice() {
                [] => found.outside.push(super_type.written.trim().to_owned()),
                // `class S extends S`, or a longer cycle: no item.
                &[(id, _)] if declarations.closes_cycle(owner, id) => is_in_cycle = true,
                &[(id, _)] => {
                    if listed.insert(id) {
                        found.items.extend(self.confirmed(id));
                    }
                }
                candidates => found.ambiguous.push(Ambiguous {
                    written: super_type.written.trim().to_owned(),
                    candidates: candidates
                        .iter()
                        .filter_map(|&(id, _)| self.type_item(id))
                        .collect(),
                }),
            }
        }
        found.complete = found.ambiguous.is_empty()
            && found.outside.is_empty()
            && !is_in_cycle
            && !item.incomplete_superclass
            && !item.incomplete_interfaces;
        Some(found)
    }

    /// The types that directly extend or implement the type a key names, one
    /// level as an editor asks; `None` when the key names no type now.
    #[must_use]
    pub fn subtypes(&self, key: &SymbolKey) -> Option<Subtypes> {
        let owner = self.type_of(key)?;
        let declarations = Declarations::new(self);
        let (children, was_left_out) = declarations.subtypes_outside_cycles(owner);
        let known: HashSet<TypeId> = children.iter().copied().collect();
        Some(Subtypes {
            items: self.confirmed_in_key_order(&declarations, children.iter().copied()),
            complete: !was_left_out && declarations.is_below_complete(&[owner], &known),
        })
    }

    /// The implementations of the type the name at an offset stands for: the
    /// classes that extend or implement it at any depth, abstract ones
    /// included, interfaces left out. Each edge is judged from the file that
    /// declares it, as `subtypes` judges it: a class is listed when the
    /// supertype it writes resolves, from its own file and within its
    /// project's boundary, to the type or to a type below it. So every class
    /// listed is reached along declared dependencies (or
    /// `cross_project_apex`), as references judge a use by its own project,
    /// and the classes listed are exactly the classes `subtypes` reaches
    /// level by level.
    ///
    /// For a method or property, see [`Self::member_implementations`]. `None`
    /// unless the name stands for exactly one type or member.
    #[must_use]
    pub fn implementations_at<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        offset: u32,
    ) -> Option<Implementations> {
        let text = text.into();
        if query_place(text, offset).is_some() {
            return None;
        }
        with_resolver(self, schema, file, text, |resolver, _| {
            let references = resolver.at(offset).references;
            let declarations = resolver.declarations;
            let owner = match *references.as_slice() {
                [Reference::Type(owner)] => owner,
                [Reference::Member(member)] => {
                    return Some(self.member_implementations(declarations, member));
                }
                _ => return None,
            };
            if declarations.item(owner).kind == TypeKind::Trigger {
                return None;
            }
            let (descendants, was_left_out) = declarations.descendants_outside_cycles(owner);
            let known: HashSet<TypeId> = descendants.iter().copied().collect();
            let mut targets = vec![owner];
            targets.extend(&descendants);
            let implementations = descendants
                .iter()
                .copied()
                .filter(|&id| declarations.item(id).kind == TypeKind::Class);
            Some(Implementations {
                items: self.confirmed_in_key_order(declarations, implementations),
                complete: !was_left_out && declarations.is_below_complete(&targets, &known),
                outside: Vec::new(),
            })
        })
    }

    /// The implementations of a method or property: the declarations with a
    /// body that a call to it runs on an object of its type or a type below.
    ///
    /// Confirmed: the member itself when it has a body, and what each class
    /// below its type runs for it: the nearest member of its signature in the
    /// class or its superclasses, which may be a base class's method that
    /// implements an interface's. A member without a body, abstract or of an
    /// interface, runs nowhere and is left out. Possible: a member of its
    /// name with a body and an unfinished parameter list, below its type or
    /// inherited by a class below it, when the types read so far begin its
    /// parameter types; it is never taken for an override. A static or
    /// private member (a class's member without an access modifier is
    /// private unless virtual, abstract or an override), a constructor, a
    /// field or an enum value has none: an empty answer.
    ///
    /// `complete` is false when a type not listed may still be below the
    /// type ([`Declarations::is_below_complete`]), when a member of its name
    /// with an unfinished parameter list is below it or inherited by a class
    /// below it, or when a class below that is not abstract finds no body
    /// among the superclasses the files decide. The superclasses named above
    /// such a class that resolve to no workspace type are `outside`. What lies
    /// above the type itself does not matter: the member overrides any
    /// implementation there.
    fn member_implementations(
        &self,
        declarations: &Declarations,
        member: MemberRef,
    ) -> Implementations {
        let item = declarations.member(member);
        let none = |complete| Implementations {
            items: Vec::new(),
            complete,
            outside: Vec::new(),
        };
        if !is_overridable(item) || is_private(declarations.item(member.owner).kind, item) {
            return none(true);
        }
        // An unfinished list of its own: the signature is not known.
        let Some(wanted) = declarations.signature(member) else {
            return none(false);
        };

        let owner = member.owner;
        let (descendants, was_left_out) = declarations.descendants_outside_cycles(owner);
        let below: HashSet<TypeId> = descendants.iter().copied().collect();
        // Each member of its override family below runs in a class below,
        // which finds it as the nearest of its signature.
        let mut confirmed = vec![member];
        let mut superclasses_open = false;
        let mut outside = Vec::new();
        for &class in &descendants {
            if declarations.item(class).kind != TypeKind::Class {
                continue;
            }
            match runs_for(declarations, class, &wanted) {
                Some(runs) => confirmed.push(runs),
                None if !has(&declarations.item(class).modifiers, "abstract") => {
                    let ancestors = declarations.ancestors(class);
                    if !ancestors.are_superclasses_complete() {
                        superclasses_open = true;
                        outside.extend(unresolved_superclasses(declarations, class));
                    }
                }
                None => {}
            }
        }
        outside.sort_unstable();
        outside.dedup();

        // Where a member of its name with an unfinished parameter list may
        // be one a call runs: in a type below, or in one a class below
        // inherits from. Above the type, any is overridden by the member.
        let above = declarations.ancestors(owner);
        let mut unfinished_in: Vec<TypeId> = descendants.clone();
        for &class in &descendants {
            if declarations.item(class).kind == TypeKind::Class {
                unfinished_in.extend(&declarations.ancestors(class).types);
            }
        }
        unfinished_in.sort_unstable();
        unfinished_in.dedup();
        let mut has_unfinished = false;
        let mut possible = Vec::new();
        let wanted_types = parameter_types(declarations, member);
        for &in_type in &unfinished_in {
            if in_type == owner || above.types.contains(&in_type) {
                continue;
            }
            for candidate in declarations.members(in_type) {
                let found = declarations.member(candidate);
                if !found.incomplete
                    || !is_overridable(found)
                    || !found.name.eq_ignore_ascii_case(&item.name)
                {
                    continue;
                }
                has_unfinished = true;
                if has_body(declarations, candidate)
                    && wanted_types.starts_with(&parameter_types(declarations, candidate))
                {
                    possible.push(candidate);
                }
            }
        }

        let mut targets = vec![owner];
        targets.extend(&descendants);
        let mut items: Vec<ClassifiedItem> = confirmed
            .into_iter()
            .filter(|&found| has_body(declarations, found))
            .map(|found| (found, Certainty::Confirmed))
            .chain(
                possible
                    .into_iter()
                    .map(|found| (found, Certainty::Possible)),
            )
            .filter_map(|(found, class)| {
                Some(ClassifiedItem {
                    item: self.member_item(found)?,
                    class,
                })
            })
            .collect();
        items.sort_by(|left, right| {
            (&left.item.file, left.item.name_offset)
                .cmp(&(&right.item.file, right.item.name_offset))
        });
        items.dedup_by(|left, right| left.item.key == right.item.key);
        Implementations {
            items,
            complete: !has_unfinished
                && !superclasses_open
                && !was_left_out
                && declarations.is_below_complete(&targets, &below),
            outside,
        }
    }

    /// The type a key names; `None` for a member's key or a key that names
    /// nothing now.
    fn type_of(&self, key: &SymbolKey) -> Option<TypeId> {
        match self.declaration_of(key)? {
            (owner, None) => Some(owner),
            (_, Some(_)) => None,
        }
    }

    fn confirmed(&self, id: TypeId) -> Option<ClassifiedItem> {
        Some(ClassifiedItem {
            item: self.type_item(id)?,
            class: Certainty::Confirmed,
        })
    }

    /// Types as confirmed items, in key order, each once.
    fn confirmed_in_key_order(
        &self,
        declarations: &Declarations,
        types: impl Iterator<Item = TypeId>,
    ) -> Vec<ClassifiedItem> {
        let mut types: Vec<TypeId> = types.collect();
        types.sort_by(|&left, &right| {
            declarations
                .item(left)
                .key
                .cmp(&declarations.item(right).key)
        });
        types.dedup();
        types
            .into_iter()
            .filter_map(|id| self.confirmed(id))
            .collect()
    }
}

/// Whether a class below `above`'s type runs `runner` for `above`'s
/// signature, so that a call of `above` may reach `runner` though neither
/// type inherits from the other: a class that inherits a method from its
/// superclass for an interface it implements.
pub(super) fn runs_below(declarations: &Declarations, above: MemberRef, runner: MemberRef) -> bool {
    let Some(wanted) = declarations.signature(above) else {
        return false;
    };
    declarations
        .descendants(above.owner)
        .into_iter()
        .filter(|&class| declarations.item(class).kind == TypeKind::Class)
        .any(|class| runs_for(declarations, class, &wanted) == Some(runner))
}

/// Whether an instance of `receiver` may run `member`: `member`'s own type
/// may be below `receiver`, or a class below `member`'s type that inherits
/// `member` is, as for an interface that class implements.
pub(super) fn may_run_on(declarations: &Declarations, member: MemberRef, receiver: TypeId) -> bool {
    if declarations.is_subtype(member.owner, receiver) != Some(false) {
        return true;
    }
    let Some(wanted) = declarations.signature(member) else {
        return false;
    };
    declarations
        .descendants(member.owner)
        .into_iter()
        .filter(|&class| declarations.item(class).kind == TypeKind::Class)
        .filter(|&class| declarations.is_subtype(class, receiver) != Some(false))
        .any(|class| runs_for(declarations, class, &wanted) == Some(member))
}

/// The member a class runs for a signature: the nearest one in the class or
/// its superclasses that a subclass inherits, when it has a body. Interfaces
/// are passed over, as they hold no body; `None` when the nearest is
/// abstract or none is known.
fn runs_for(declarations: &Declarations, class: TypeId, wanted: &str) -> Option<MemberRef> {
    let ancestors = declarations.ancestors(class);
    let superclasses = std::iter::once(class).chain(
        ancestors
            .types
            .iter()
            .copied()
            .filter(|&id| declarations.item(id).kind == TypeKind::Class),
    );
    superclasses
        .flat_map(|id| declarations.members(id))
        .find(|&candidate| {
            let found = declarations.member(candidate);
            is_overridable(found)
                && !is_private(declarations.item(candidate.owner).kind, found)
                && declarations.signature(candidate).as_deref() == Some(wanted)
        })
        .filter(|&runs| has_body(declarations, runs))
}

/// The superclasses a class or its superclasses name that resolve to no
/// workspace type, as written.
fn unresolved_superclasses(declarations: &Declarations, class: TypeId) -> Vec<String> {
    let ancestors = declarations.ancestors(class);
    std::iter::once(class)
        .chain(ancestors.types.iter().copied())
        .flat_map(|id| {
            let file = declarations.file(id);
            superclass_names(declarations.item(id))
                .iter()
                .filter(move |written| declarations.resolve(&written.written, file).is_empty())
                .map(|written| written.written.clone())
        })
        .collect()
}

/// Whether a member runs code of its own: not abstract, not an
/// interface's method.
fn has_body(declarations: &Declarations, member: MemberRef) -> bool {
    let item = declarations.member(member);
    !(has(&item.modifiers, "abstract")
        || declarations.item(member.owner).kind == TypeKind::Interface)
}

/// A member's parameter types as read, canonical, so that equal types
/// compare equal across files; for an unfinished list, those read so far.
fn parameter_types(declarations: &Declarations, member: MemberRef) -> Vec<String> {
    let file = declarations.file(member.owner);
    declarations
        .member(member)
        .params
        .iter()
        .map(|(_, written)| declarations.canonical_type(&written.written, file))
        .collect()
}

#[cfg(test)]
mod member_tests;
#[cfg(test)]
mod tests;
