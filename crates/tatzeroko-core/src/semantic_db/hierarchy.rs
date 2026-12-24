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

use super::declarations::Declarations;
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

/// The implementations of a type.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Implementations {
    /// In key order.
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
        let mut names_itself = false;
        for super_type in &item.super_types {
            match declarations.resolve(&super_type.written, file).as_slice() {
                [] => found.outside.push(super_type.written.trim().to_owned()),
                // `class S extends S`, which Apex refuses: no item, and the
                // files do not say what S extends.
                &[(id, _)] if id == owner => names_itself = true,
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
            && !names_itself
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
        let children = declarations.subtypes(owner);
        let known: HashSet<TypeId> = children.iter().copied().collect();
        Some(Subtypes {
            items: self.confirmed_in_key_order(&declarations, children.iter().copied()),
            complete: declarations.is_below_complete(&[owner], &known),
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
    /// level by level. `None` unless the name stands for exactly one type;
    /// the implementations of members are not answered yet.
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
            let &[Reference::Type(owner)] = references.as_slice() else {
                return None;
            };
            let declarations = resolver.declarations;
            if declarations.item(owner).kind == TypeKind::Trigger {
                return None;
            }
            let descendants = declarations.descendants(owner);
            let known: HashSet<TypeId> = descendants.iter().copied().collect();
            let mut targets = vec![owner];
            targets.extend(&descendants);
            let implementations = descendants
                .iter()
                .copied()
                .filter(|&id| declarations.item(id).kind == TypeKind::Class);
            Some(Implementations {
                items: self.confirmed_in_key_order(declarations, implementations),
                complete: declarations.is_below_complete(&targets, &known),
                outside: Vec::new(),
            })
        })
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

#[cfg(test)]
mod tests;
