//! The outline of one Apex file: its declarations as nested symbols, read
//! from its facts.
//!
//! An outline claims only syntax. What the facts read is listed, recovered
//! declarations included; a declaration without a name is not, as the facts
//! skip it rather than name it by a guess. Parameter types and a trigger's
//! object are given as written, never resolved. Offsets are UTF-16 code
//! units.

use serde::Serialize;

use super::questions::QuestionText;
use crate::facts::{Facts, Member, MemberKind, Type, TypeKind};

/// What a symbol declares.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SymbolKind {
    /// `class`.
    Class,
    /// `interface`.
    Interface,
    /// `enum`.
    Enum,
    /// `trigger … on …`.
    Trigger,
    /// A constructor.
    Constructor,
    /// A method.
    Method,
    /// A property.
    Property,
    /// One declarator of a field declaration.
    Field,
    /// An enum value.
    EnumValue,
}

/// One declaration of the file, with those it holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSymbol {
    /// What it declares.
    pub kind: SymbolKind,
    /// Its name as written.
    pub name: String,
    /// Offset of the name.
    pub name_offset: u32,
    /// Length of the name.
    pub name_length: u32,
    /// Where the declaration starts: its first annotation, modifier or
    /// keyword. Its doc comment is outside.
    pub start: u32,
    /// Where its last token ends. Several declarators of one field
    /// declaration do not overlap.
    pub end: u32,
    /// Annotation names as written, without their arguments.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub annotations: Vec<String>,
    /// Parameter types as written, for methods and constructors: those
    /// parsed, when `incomplete`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<String>>,
    /// Whether the parameter list was recovered from unfinished text.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    /// A trigger's object as written, when it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub object: Option<String>,
    /// Members and inner types, in source order.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<DocumentSymbol>,
}

/// The outline of a file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct DocumentSymbols {
    /// The top-level types, in source order.
    pub items: Vec<DocumentSymbol>,
    /// False when the parser reported syntax errors: it may then have read
    /// declarations into others, or not at all. It says nothing more: true
    /// does not make every declaration certain, and false does not say which
    /// ones are affected.
    pub complete: bool,
}

/// The outline of a file's text: an open document's kept facts, or those
/// of a text read now.
#[must_use]
pub fn document_symbols<'t>(text: impl Into<QuestionText<'t>>) -> DocumentSymbols {
    text.into().with_facts(|facts, tree| DocumentSymbols {
        items: outline(facts),
        complete: tree.errors.is_empty(),
    })
}

/// The types of the facts, each inner type inside the type that holds it.
///
/// Facts list types in source order, each before its inner ones, with
/// inner types' ranges inside their outer type's: the open types form a
/// stack, and an inner type belongs to the innermost one around it.
fn outline(facts: &Facts) -> Vec<DocumentSymbol> {
    let mut parents: Vec<Option<usize>> = Vec::with_capacity(facts.types.len());
    let mut open: Vec<usize> = Vec::new();
    for (index, declared) in facts.types.iter().enumerate() {
        while let Some(&top) = open.last() {
            let around = &facts.types[top];
            if around.start <= declared.start && declared.end <= around.end {
                break;
            }
            open.pop();
        }
        if declared.outer.is_none() {
            open.clear();
        }
        parents.push(open.last().copied());
        open.push(index);
    }

    // From the last type back, so that each type has all its inner types
    // when it moves into its own outer type.
    let mut symbols: Vec<Option<DocumentSymbol>> =
        facts.types.iter().map(|t| Some(type_symbol(t))).collect();
    let mut items = Vec::new();
    for index in (0..symbols.len()).rev() {
        let Some(mut symbol) = symbols[index].take() else {
            continue;
        };
        symbol.children.sort_by_key(|child| child.start);
        match parents[index] {
            Some(parent) => symbols[parent]
                .as_mut()
                .expect("an outer type precedes its inner types")
                .children
                .push(symbol),
            None => items.push(symbol),
        }
    }
    items.reverse();
    items
}

fn type_symbol(declared: &Type) -> DocumentSymbol {
    DocumentSymbol {
        kind: match declared.kind {
            TypeKind::Class => SymbolKind::Class,
            TypeKind::Interface => SymbolKind::Interface,
            TypeKind::Enum => SymbolKind::Enum,
            TypeKind::Trigger => SymbolKind::Trigger,
        },
        name: declared.name.clone(),
        name_offset: declared.offset,
        name_length: utf16_length(&declared.name),
        start: declared.start,
        end: declared.end,
        annotations: declared
            .annotations
            .iter()
            .map(|annotation| annotation.name.clone())
            .collect(),
        parameters: None,
        incomplete: false,
        object: match declared.kind {
            TypeKind::Trigger => declared.super_types.first().cloned(),
            _ => None,
        },
        children: declared.members.iter().map(member_symbol).collect(),
    }
}

fn member_symbol(member: &Member) -> DocumentSymbol {
    let has_parameters = matches!(member.kind, MemberKind::Method | MemberKind::Constructor);
    DocumentSymbol {
        kind: match member.kind {
            MemberKind::Method => SymbolKind::Method,
            MemberKind::Constructor => SymbolKind::Constructor,
            MemberKind::Field => SymbolKind::Field,
            MemberKind::Property => SymbolKind::Property,
            MemberKind::EnumValue => SymbolKind::EnumValue,
        },
        name: member.name.clone(),
        name_offset: member.offset,
        name_length: utf16_length(&member.name),
        start: member.start,
        end: member.end,
        annotations: member
            .annotations
            .iter()
            .map(|annotation| annotation.name.clone())
            .collect(),
        parameters: has_parameters.then(|| {
            member
                .params
                .iter()
                .map(|param| param.type_name.clone())
                .collect()
        }),
        incomplete: member.incomplete,
        object: None,
        children: Vec::new(),
    }
}

fn utf16_length(name: &str) -> u32 {
    name.encode_utf16().count() as u32
}

#[cfg(test)]
mod tests;
