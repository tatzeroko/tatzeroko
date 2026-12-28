//! Items: the one shape in which hierarchy and implementation questions name
//! a declaration, and the questions that find one.
//!
//! An [`Item`] carries a [`SymbolKey`], which a later request gives back to
//! find the declaration again, and where the declaration is in the text last
//! indexed for its file: its name's offset and its range. It is read from
//! the index alone, so every build gives the same item for a declaration.
//! Offsets are UTF-16 code units.

use serde::Serialize;

use super::declarations::{MemberRef, has};
use super::outline::SymbolKind;
use super::questions::{QuestionText, query_place, with_resolver};
use super::resolver::Reference;
use super::schema::Schema;
use super::{MemberKind, SymbolKey, TypeId, TypeKind, WorkspaceIndex};

/// A type or member of the workspace, as hierarchy questions answer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// Its identity, to look it up again with [`WorkspaceIndex::item_of`].
    pub key: SymbolKey,
    /// What it declares.
    pub kind: SymbolKind,
    /// Its name as written.
    pub name: String,
    /// The names as written of the types around it, the outermost first,
    /// joined by `.`; absent for a top-level type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// The namespace of its file's project; empty for none and outside every
    /// project.
    pub namespace: String,
    /// The declaring file's normalized path.
    pub file: String,
    /// Offset of the name.
    pub name_offset: u32,
    /// Where the declaration starts: its first annotation, modifier or
    /// keyword, its doc comment left out.
    pub start: u32,
    /// End of the declaration's last token.
    pub end: u32,
    /// Parameter types as written, for methods and constructors; with
    /// `incomplete`, only those read from an unfinished list.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<String>>,
    /// Annotation names as written, without arguments.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub annotations: Vec<String>,
    /// Modifiers, lower case, in source order.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub modifiers: Vec<String>,
    /// For a member, whether its parameter list is unfinished; for a type,
    /// whether a list of its supertypes was cut off. Either way the files
    /// do not yet say all the declaration is.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    /// Whether it is declared `abstract`, or is a method of an interface.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_abstract: bool,
}

/// How far the files decide that an item is the one meant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Certainty {
    /// The files decide it.
    Confirmed,
    /// One of several candidates the files do not choose between.
    Ambiguous,
    /// The only candidate, whose declaration is unfinished.
    Incomplete,
    /// What the files read so far allow but do not establish: a member
    /// whose unfinished parameter list begins as another's.
    Possible,
}

/// An item and how far the files decide it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClassifiedItem {
    /// The declaration.
    pub item: Item,
    /// Its certainty.
    pub class: Certainty,
}

/// The declarations the name at a place stands for.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ItemsAt {
    /// One when the files decide it, several when the name is ambiguous,
    /// none when it stands for no declaration of the workspace.
    pub items: Vec<ClassifiedItem>,
    /// Written signature or field type for a sole complete member. A variable
    /// has no workspace item, but still has a declared type and name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl WorkspaceIndex {
    /// The declarations the name at an offset stands for: a declaration's own
    /// name stands for itself. Names in an inline query, outside its binds,
    /// and names of variables or SObject fields stand for none. A name that
    /// also stands for something that is not a declaration, such as a
    /// variable, makes its declarations ambiguous.
    #[must_use]
    pub fn items_at<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        offset: u32,
    ) -> ItemsAt {
        let text = text.into();
        if query_place(text, offset).is_some() {
            return ItemsAt::default();
        }
        with_resolver(self, schema, file, text, |resolver, _| {
            let references = resolver.at(offset).references;
            let class = match references.as_slice() {
                [Reference::Member(member)] if resolver.declarations.member(*member).incomplete => {
                    Certainty::Incomplete
                }
                [_] => Certainty::Confirmed,
                _ => Certainty::Ambiguous,
            };
            let items: Vec<_> = references
                .iter()
                .filter_map(|reference| match *reference {
                    Reference::Type(id) => self.type_item(id),
                    Reference::Member(member) => self.member_item(member),
                    Reference::Field { .. } | Reference::Variable => None,
                })
                .map(|item| ClassifiedItem { item, class })
                .collect();
            let detail = match references.as_slice() {
                [Reference::Member(member)]
                    if class == Certainty::Confirmed && !items.is_empty() =>
                {
                    Some(super::assist::describe(resolver.declarations.member(*member)).0)
                }
                [Reference::Variable] => resolver.source.identifier_at(offset).and_then(|token| {
                    let name = resolver.source.raw(token);
                    let variable = resolver.variable(name, token)?;
                    Some(format!("{} {name}", variable.written))
                }),
                _ => None,
            };
            ItemsAt { items, detail }
        })
    }

    /// The declaration a key names now, where it is now; `None` when no
    /// declaration has the key any more. A member's key whose ordinal now
    /// names a member of other parameter types is found as
    /// [`Self::workspace_symbol`] finds it.
    #[must_use]
    pub fn item_of(&self, key: &SymbolKey) -> Option<Item> {
        let (owner, member) = self.declaration_of(key)?;
        self.item(owner, member)
    }

    /// The item of a type.
    pub(super) fn type_item(&self, id: TypeId) -> Option<Item> {
        self.item(id, None)
    }

    /// The item of a member.
    pub(super) fn member_item(&self, member: MemberRef) -> Option<Item> {
        self.item(member.owner, Some(member.index))
    }

    /// The item of a type, or of one of its members. `None` only if the index
    /// lacks the declaration's place, which lowering always records.
    fn item(&self, owner: TypeId, member: Option<usize>) -> Option<Item> {
        let symbol = self.symbol(owner, member)?;
        let record = self.record(owner)?;
        let positions = &self.files.get(&record.file)?.positions;
        let declared = &record.item;
        let (span, parameters, annotations, modifiers, incomplete, is_abstract) = match member {
            None => (
                *positions.type_spans.get(&declared.key)?,
                None,
                &declared.annotations,
                &declared.modifiers,
                declared.incomplete_superclass || declared.incomplete_interfaces,
                has(&declared.modifiers, "abstract"),
            ),
            Some(index) => {
                let member = declared.members.get(index)?;
                let is_method = member.key.kind == MemberKind::Method;
                (
                    positions.members.get(&member.key)?.span,
                    symbol.key.member.as_ref()?.parameters.clone(),
                    &member.annotations,
                    &member.modifiers,
                    member.incomplete,
                    is_method
                        && (has(&member.modifiers, "abstract")
                            || declared.kind == TypeKind::Interface),
                )
            }
        };
        Some(Item {
            key: symbol.key,
            kind: symbol.kind,
            name: symbol.name,
            container: symbol.container,
            namespace: symbol.namespace,
            file: symbol.file,
            name_offset: symbol.name_offset,
            start: span.start,
            end: span.end,
            parameters,
            annotations: annotations.iter().map(|(name, _)| name.clone()).collect(),
            modifiers: modifiers.clone(),
            incomplete,
            is_abstract,
        })
    }
}

#[cfg(test)]
mod tests;
