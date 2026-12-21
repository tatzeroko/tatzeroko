//! Conservative metadata-backed completion over inline SOQL.

use crate::positions::{CompletionSyntax, position_syntax};
use crate::semantic::{BodyHir, BodyKey, BodyLocal, BodyPositions, MemberKind};
use crate::semantic_db::WorkspaceIndex;
use crate::syntax::Document;
use crate::syntax::kinds::SyntaxKind;

/// One metadata completion candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionItem {
    /// API name to insert.
    pub label: String,
    /// `object`, `field` or `relationship`.
    pub kind: &'static str,
}

/// Completion candidates and the word range they replace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionResult {
    /// `soql-object` or `soql-field`.
    pub context: &'static str,
    /// UTF-16 start of the word being replaced.
    pub replace_offset: u32,
    /// UTF-16 width of the word being replaced.
    pub replace_length: u32,
    /// Deterministically ordered candidates.
    pub items: Vec<CompletionItem>,
    /// Metadata name whose facts were unavailable.
    pub unresolved: Option<String>,
}

impl WorkspaceIndex {
    // This dispatch keeps all SOQL completion contexts together; the
    // relationship-path branch is intentionally explicit to preserve
    // conservative unresolved behavior.
    #[allow(clippy::too_many_lines)]
    pub(super) fn metadata_completion_at(
        &self,
        file: &str,
        text: &str,
        offset: u32,
    ) -> Option<CompletionResult> {
        let document = Document::open(text.to_owned());
        if offset > document.utf16.len_utf16() {
            return None;
        }
        let syntax = position_syntax(&document, document.utf16.to_byte(offset));
        let replace = word_range(&document, offset);
        match syntax.completion {
            CompletionSyntax::SoqlObject {
                is_relationship: false,
                ..
            } => Some(CompletionResult {
                context: "soql-object",
                replace_offset: replace.0,
                replace_length: replace.1.saturating_sub(replace.0),
                items: self
                    .metadata_for_file(file)
                    .object_names()
                    .into_iter()
                    .map(|label| CompletionItem {
                        label,
                        kind: "object",
                    })
                    .collect(),
                unresolved: None,
            }),
            CompletionSyntax::SoqlObject {
                is_relationship: true,
                outer_object: Some(range),
            } => {
                let parent = text_at(&document, range)?;
                let names = self
                    .metadata_for_file(file)
                    .child_relationship_names(parent);
                Some(CompletionResult {
                    context: "soql-object",
                    replace_offset: replace.0,
                    replace_length: replace.1.saturating_sub(replace.0),
                    items: names
                        .into_iter()
                        .map(|label| CompletionItem {
                            label,
                            kind: "relationship",
                        })
                        .collect(),
                    unresolved: None,
                })
            }
            CompletionSyntax::SoqlField {
                object: Some(range),
                relationship_of,
                ..
            } => {
                let relationship = text_at(&document, range)?;
                let object = if let Some(parent_range) = relationship_of {
                    let parent = text_at(&document, parent_range)?;
                    let child = self
                        .metadata_for_file(file)
                        .child_relationship(parent, relationship);
                    let child_object = child
                        .as_ref()
                        .map(|relationship| relationship.child_object.as_str());
                    return Some(field_result(
                        replace,
                        child_object
                            .and_then(|object| self.metadata_for_file(file).field_names(object)),
                        child_object.unwrap_or(relationship),
                    ));
                } else {
                    let replace_start = document.utf16.to_byte(replace.0) as usize;
                    let replace_end = document.utf16.to_byte(replace.1) as usize;
                    let bytes = document.text.as_bytes();
                    let mut path_start = replace_start;
                    while path_start > 0
                        && (is_word(bytes[path_start - 1]) || bytes[path_start - 1] == b'.')
                    {
                        path_start -= 1;
                    }
                    let path = document.text.get(path_start..replace_end)?;
                    let trailing_dot = path.trim_end().ends_with('.');
                    let segments: Vec<_> = path
                        .trim_start_matches('.')
                        .split('.')
                        .filter(|segment| !segment.is_empty())
                        .collect();
                    if segments.is_empty() || (!trailing_dot && segments.len() < 2) {
                        relationship
                    } else {
                        let steps = if trailing_dot {
                            &segments[..]
                        } else {
                            &segments[..segments.len() - 1]
                        };
                        let candidate = if trailing_dot {
                            ""
                        } else {
                            segments.last().copied().unwrap_or(relationship)
                        };
                        let target = self
                            .metadata_for_file(file)
                            .relationship_path_object(relationship, steps);
                        return Some(field_result(
                            replace,
                            target.as_deref().and_then(|object| {
                                self.metadata_for_file(file).field_names(object)
                            }),
                            candidate,
                        ));
                    }
                };
                Some(field_result(
                    replace,
                    self.metadata_for_file(file).field_names(object),
                    object,
                ))
            }
            _ => None,
        }
    }

    pub(super) fn source_completion_at(
        &self,
        file: &str,
        text: &str,
        offset: u32,
    ) -> Option<CompletionResult> {
        let file = super::normalize_path(file);
        let state = self.files.get(&file)?;
        let document = Document::open(text.to_owned());
        if offset > document.utf16.len_utf16() {
            return None;
        }
        let replace = word_range(&document, offset);
        let syntax = position_syntax(&document, document.utf16.to_byte(offset));
        if let Some(result) = self.apex_type_completion(&file, &document, offset, replace, &syntax)
        {
            return Some(result);
        }
        if let Some(result) = self.constructor_field_completion(&file, &document, replace, &syntax)
        {
            return Some(result);
        }
        let before = document
            .text
            .get(..document.utf16.to_byte(replace.0) as usize)?
            .trim_end();
        if before.ends_with('(') || before.ends_with(',') {
            if let Some(new_at) = before.rfind("new") {
                let type_name = before[new_at + 3..].trim();
                let type_name = type_name
                    .strip_suffix('(')
                    .unwrap_or(type_name)
                    .trim();
                if !type_name.is_empty()
                    && type_name
                        .chars()
                        .all(|character| character.is_ascii_alphanumeric() || character == '_')
                {
                    return Some(CompletionResult {
                        context: "constructor-field",
                        replace_offset: replace.0,
                        replace_length: replace.1.saturating_sub(replace.0),
                        items: Vec::new(),
                        unresolved: None,
                    });
                }
            }
        }
        if syntax.call.as_ref().is_some_and(|call| call.is_new) {
            return Some(CompletionResult {
                context: "constructor-field",
                replace_offset: replace.0,
                replace_length: replace.1.saturating_sub(replace.0),
                items: Vec::new(),
                unresolved: None,
            });
        }
        if matches!(
            syntax.completion,
            CompletionSyntax::Statement | CompletionSyntax::Argument
        ) && let Some(result) =
            self.apex_name_completion(&file, &document, offset, replace, &syntax)
        {
            return Some(result);
        }
        for (body, hir) in &state.bodies.bodies {
            let positions = state.bodies.positions.get(body)?;
            let Some(question) = super::body_name_question_at(hir, positions, offset) else {
                continue;
            };
            if hir.names.get(question)?.kind != super::BodyNameUseKind::Member {
                continue;
            }
            let (owner, type_receiver) = match self.receiver_owner_for_question(body, question) {
                Some(receiver) => receiver,
                None => {
                    let Some(object) = self.metadata_receiver_for_question(body, question) else {
                        continue;
                    };
                    let prefix = text_at_utf16(&document, replace)
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    let items = self
                        .metadata_for_file(&file)
                        .field_names(&object)?
                        .into_iter()
                        .filter(|label| label.to_ascii_lowercase().starts_with(&prefix))
                        .map(|label| CompletionItem {
                            label,
                            kind: "field",
                        })
                        .collect();
                    return Some(CompletionResult {
                        context: "source-member",
                        replace_offset: replace.0,
                        replace_length: replace.1.saturating_sub(replace.0),
                        items,
                        unresolved: None,
                    });
                }
            };
            let prefix = text_at_utf16(&document, replace)
                .unwrap_or_default()
                .to_ascii_lowercase();
            let mut seen = std::collections::HashSet::new();
            let mut items = Vec::new();
            for current in std::iter::once(owner.clone()).chain(self.ancestors(&owner).types) {
                let Some(id) = self.type_id(&current) else {
                    continue;
                };
                let Some(item) = self.type_item(id) else {
                    continue;
                };
                for member_item in &item.members {
                    if !member_item.name.to_ascii_lowercase().starts_with(&prefix) {
                        continue;
                    }
                    let member = super::MemberResolution {
                        owner: current.clone(),
                        member: member_item.clone(),
                    };
                    let is_static = member
                        .member
                        .modifiers
                        .iter()
                        .any(|modifier| modifier == "static")
                        || member.member.key.kind == super::MemberKind::EnumValue;
                    if is_static != type_receiver
                        || !self.member_accessible_from(&body.owner, &member)
                        || !seen.insert(member.member.name.to_ascii_lowercase())
                    {
                        continue;
                    }
                    let kind = match member.member.key.kind {
                        super::MemberKind::Field => "field",
                        super::MemberKind::Property => "property",
                        super::MemberKind::EnumValue => "enum",
                        super::MemberKind::Constructor => "constructor",
                        super::MemberKind::Method => "method",
                    };
                    items.push(CompletionItem {
                        label: member.member.name,
                        kind,
                    });
                }
            }
            items.sort_by(|left, right| left.label.cmp(&right.label));
            return (!items.is_empty()).then_some(CompletionResult {
                context: "source-member",
                replace_offset: replace.0,
                replace_length: replace.1.saturating_sub(replace.0),
                items,
                unresolved: None,
            });
        }
        let before = document
            .text
            .get(..document.utf16.to_byte(offset) as usize)?
            .trim_end();
        if before.ends_with('.') {
            let receiver = before[..before.len() - 1]
                .rsplit(|character: char| !character.is_ascii_alphanumeric() && character != '_')
                .next()
                .filter(|name| !name.is_empty())?;
            if let Some(owner) = self
                .resolve_type(&file, None, receiver)
                .first()
                .map(|resolved| resolved.key.clone())
            {
                let prefix = text_at_utf16(&document, replace)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let mut items = Vec::new();
                let Some(id) = self.type_id(&owner) else {
                    return None;
                };
                let Some(item) = self.type_item(id) else {
                    return None;
                };
                for member in &item.members {
                    if !member.name.to_ascii_lowercase().starts_with(&prefix) {
                        continue;
                    }
                    let is_static = member
                        .modifiers
                        .iter()
                        .any(|modifier| modifier == "static")
                        || member.key.kind == super::MemberKind::EnumValue;
                    if !is_static {
                        continue;
                    }
                    items.push(CompletionItem {
                        label: member.name.clone(),
                        kind: match member.key.kind {
                            super::MemberKind::Field => "field",
                            super::MemberKind::Property => "property",
                            super::MemberKind::EnumValue => "enum",
                            super::MemberKind::Constructor => "constructor",
                            super::MemberKind::Method => "method",
                        },
                    });
                }
                items.sort_by(|left, right| left.label.cmp(&right.label));
                if !items.is_empty() {
                    return Some(CompletionResult {
                        context: "source-member",
                        replace_offset: replace.0,
                        replace_length: replace.1.saturating_sub(replace.0),
                        items,
                        unresolved: None,
                    });
                }
            }
            let words: Vec<&str> = before[..before.len() - 1]
                .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
                .filter(|word| !word.is_empty())
                .collect();
            if let Some((receiver_at, _)) = words
                .iter()
                .enumerate()
                .rev()
                .find(|(_, word)| **word == receiver)
            {
                if let Some(type_name) = words[..receiver_at]
                    .windows(2)
                    .rev()
                    .find(|pair| pair[1] == receiver)
                    .map(|pair| pair[0])
                {
                    if let Some(fields) = self.metadata_for_file(&file).field_names(type_name) {
                        return Some(CompletionResult {
                            context: "source-member",
                            replace_offset: replace.0,
                            replace_length: replace.1.saturating_sub(replace.0),
                            items: fields
                                .into_iter()
                                .map(|label| CompletionItem {
                                    label,
                                    kind: "field",
                                })
                                .collect(),
                            unresolved: None,
                        });
                    }
                }
            }
        }
        None
    }

    #[allow(clippy::too_many_lines)]
    fn apex_name_completion(
        &self,
        file: &str,
        document: &Document,
        offset: u32,
        replace: (u32, u32),
        syntax: &crate::positions::PositionSyntax,
    ) -> Option<CompletionResult> {
        let state = self.files.get(file)?;
        let before = document
            .text
            .get(..document.utf16.to_byte(offset) as usize)?;
        let previous = before
            .as_bytes()
            .iter()
            .enumerate()
            .rev()
            .find(|(_, byte)| !byte.is_ascii_whitespace())
            .map(|(_, byte)| *byte);
        if previous == Some(b'.') {
            return None;
        }

        let body = state.bodies.bodies.iter().find_map(|(body, hir)| {
            let positions = state.bodies.positions.get(body)?;
            (positions.range.0 <= offset && offset <= positions.range.1)
                .then_some((body, hir, positions))
        })?;
        let (body, hir, positions) = body;
        if before.trim_end().ends_with("new") {
            let word = text_at_utf16(document, replace)?.to_ascii_lowercase();
            return self.apex_type_result(file, replace, &word);
        }
        if !starts_expression(hir, positions, replace.0) {
            return None;
        }

        let question = completion_name_question_at(hir, positions, offset);
        let order = question
            .and_then(|question| hir.names.get(question).map(|name| name.order))
            .unwrap_or(u32::MAX);
        let scope = question.and_then(|question| hir.names.get(question).map(|name| name.scope));
        let mut seen = std::collections::HashSet::new();
        let mut items = Vec::new();

        if let Some(scope) = scope {
            let mut current = Some(scope);
            while let Some(scope_id) = current {
                let Some(scope_data) = hir.scopes.get(scope_id as usize) else {
                    break;
                };
                for local in &scope_data.locals {
                    if !is_completion_local(hir, local) || local.order >= order {
                        continue;
                    }
                    let Some(label) = hir.symbol_text(local.name) else {
                        continue;
                    };
                    if seen.insert(label.to_ascii_lowercase()) {
                        items.push(CompletionItem {
                            label: label.to_owned(),
                            kind: "variable",
                        });
                    }
                }
                current = scope_data.parent;
            }
        } else {
            for scope_data in &hir.scopes {
                for local in &scope_data.locals {
                    if !is_completion_local(hir, local) || local.order >= order {
                        continue;
                    }
                    let Some(label) = hir.symbol_text(local.name) else {
                        continue;
                    };
                    if seen.insert(label.to_ascii_lowercase()) {
                        items.push(CompletionItem {
                            label: label.to_owned(),
                            kind: "variable",
                        });
                    }
                }
            }
        }

        let is_static = self.completion_body_is_static(body);
        for current in std::iter::once(body.owner.clone()).chain(self.ancestors(&body.owner).types)
        {
            let Some(id) = self.type_id(&current) else {
                continue;
            };
            let Some(item) = self.type_item(id) else {
                continue;
            };
            for member in &item.members {
                let member_is_static = member.modifiers.iter().any(|modifier| modifier == "static")
                    || member.key.kind == MemberKind::EnumValue;
                if member.key.kind == MemberKind::Constructor
                    || (is_static && !member_is_static)
                    || !self.member_accessible_from(
                        &body.owner,
                        &super::MemberResolution {
                            owner: current.clone(),
                            member: member.clone(),
                        },
                    )
                    || !seen.insert(member.name.to_ascii_lowercase())
                {
                    continue;
                }
                items.push(CompletionItem {
                    label: member.name.clone(),
                    kind: completion_kind(member.key.kind),
                });
            }
        }

        for indexed in self.types.iter().flatten() {
            if syntax.is_in_bind {
                continue;
            }
            if self
                .resolve_type(
                    file,
                    Some(&body.owner),
                    &indexed.item.key.qualified_name.join("."),
                )
                .is_empty()
                || !seen.insert(indexed.item.name.to_ascii_lowercase())
            {
                continue;
            }
            items.push(CompletionItem {
                label: indexed.item.name.clone(),
                kind: "type",
            });
        }
        items.sort_by(|left, right| left.label.cmp(&right.label));
        (!items.is_empty()).then_some(CompletionResult {
            context: if syntax.is_in_bind {
                "bind"
            } else {
                "apex-name"
            },
            replace_offset: replace.0,
            replace_length: replace.1.saturating_sub(replace.0),
            items,
            unresolved: None,
        })
    }

    fn apex_type_result(
        &self,
        file: &str,
        replace: (u32, u32),
        prefix: &str,
    ) -> Option<CompletionResult> {
        let mut seen = std::collections::HashSet::new();
        let mut items = Vec::new();
        for indexed in self.types.iter().flatten() {
            if !indexed.item.name.to_ascii_lowercase().starts_with(prefix)
                || self
                    .resolve_type(file, None, &indexed.item.key.qualified_name.join("."))
                    .is_empty()
                || !seen.insert(indexed.item.name.to_ascii_lowercase())
            {
                continue;
            }
            items.push(CompletionItem {
                label: indexed.item.name.clone(),
                kind: "type",
            });
        }
        items.sort_by(|left, right| left.label.cmp(&right.label));
        (!items.is_empty()).then_some(CompletionResult {
            context: "apex-type",
            replace_offset: replace.0,
            replace_length: replace.1.saturating_sub(replace.0),
            items,
            unresolved: None,
        })
    }

    fn completion_body_is_static(&self, body: &BodyKey) -> bool {
        self.type_id(&body.owner)
            .and_then(|id| self.type_item(id))
            .and_then(|owner| {
                owner
                    .members
                    .iter()
                    .filter(|member| {
                        member.key.kind == MemberKind::Method
                            && member.name.eq_ignore_ascii_case(&body.name)
                    })
                    .nth(body.ordinal as usize)
            })
            .is_some_and(|member| member.modifiers.iter().any(|modifier| modifier == "static"))
    }

    fn apex_type_completion(
        &self,
        file: &str,
        document: &Document,
        offset: u32,
        replace: (u32, u32),
        syntax: &crate::positions::PositionSyntax,
    ) -> Option<CompletionResult> {
        let before = document
            .text
            .get(..document.utf16.to_byte(offset) as usize)?;
        let after_new = before.rfind("new").is_some_and(|start| {
            let word_start = document.utf16.to_byte(replace.0) as usize;
            start + 3 <= word_start
                && (start == 0
                    || !before.as_bytes()[start - 1].is_ascii_alphanumeric()
                        && before.as_bytes()[start - 1] != b'_')
                && before[start + 3..word_start]
                    .chars()
                    .all(char::is_whitespace)
        });
        if !after_new || syntax.completion.kind() != "statement" {
            return None;
        }
        let prefix = text_at_utf16(document, replace)?.to_ascii_lowercase();
        let mut seen = std::collections::HashSet::new();
        let mut items = Vec::new();
        for indexed in self.types.iter().flatten() {
            if !indexed.item.name.to_ascii_lowercase().starts_with(&prefix)
                || self
                    .resolve_type(file, None, &indexed.item.key.qualified_name.join("."))
                    .is_empty()
                || !seen.insert(indexed.item.name.to_ascii_lowercase())
            {
                continue;
            }
            items.push(CompletionItem {
                label: indexed.item.name.clone(),
                kind: "type",
            });
        }
        items.sort_by(|left, right| left.label.cmp(&right.label));
        (!items.is_empty()).then_some(CompletionResult {
            context: "apex-type",
            replace_offset: replace.0,
            replace_length: replace.1.saturating_sub(replace.0),
            items,
            unresolved: None,
        })
    }

    fn constructor_field_completion(
        &self,
        file: &str,
        document: &Document,
        replace: (u32, u32),
        syntax: &crate::positions::PositionSyntax,
    ) -> Option<CompletionResult> {
        let call = syntax.call.as_ref()?;
        if !call.is_new {
            return None;
        }
        let type_name = text_at(document, call.type_range?)?;
        if type_name.is_empty() {
            return None;
        }
        let before = document
            .text
            .get(..document.utf16.to_byte(replace.0) as usize)?
            .trim_end();
        if !matches!(before.as_bytes().last(), Some(b'(' | b',')) {
            return None;
        }
        let fields = self.metadata_for_file(file).field_names(type_name);
        Some(CompletionResult {
            context: "constructor-field",
            replace_offset: replace.0,
            replace_length: replace.1.saturating_sub(replace.0),
            items: fields
                .unwrap_or_default()
                .into_iter()
                .map(|label| CompletionItem {
                    label,
                    kind: "field",
                })
                .collect(),
            unresolved: None,
        })
    }
}

fn field_result(
    replace: (u32, u32),
    fields: Option<Vec<String>>,
    object: &str,
) -> CompletionResult {
    let unresolved = fields.is_none().then(|| object.to_owned());
    CompletionResult {
        context: "soql-field",
        replace_offset: replace.0,
        replace_length: replace.1.saturating_sub(replace.0),
        items: fields
            .unwrap_or_default()
            .into_iter()
            .map(|label| CompletionItem {
                label,
                kind: "field",
            })
            .collect(),
        unresolved,
    }
}

fn word_range(document: &Document, offset: u32) -> (u32, u32) {
    let end = document.utf16.to_byte(offset);
    let bytes = document.text.as_bytes();
    let mut start = end as usize;
    while start > 0 && is_word(bytes[start - 1]) {
        start -= 1;
    }
    (
        document.utf16.to_utf16(start as u32),
        document.utf16.to_utf16(end),
    )
}

fn text_at(document: &Document, range: (u32, u32)) -> Option<&str> {
    let start = document.utf16.to_byte(range.0) as usize;
    let end = document.utf16.to_byte(range.1) as usize;
    document.text.get(start..end)
}

fn text_at_utf16(document: &Document, range: (u32, u32)) -> Option<&str> {
    text_at(document, range)
}

fn completion_name_question_at(
    hir: &BodyHir,
    positions: &BodyPositions,
    offset: u32,
) -> Option<usize> {
    hir.names
        .iter()
        .zip(&positions.name_offsets)
        .enumerate()
        .find_map(|(question, (name_use, &start))| {
            let spelling = hir.symbol_text(name_use.name)?;
            let end = start.checked_add(u32::try_from(spelling.len()).ok()?)?;
            (start <= offset && offset <= end).then_some(question)
        })
}

fn is_completion_local(hir: &BodyHir, local: &BodyLocal) -> bool {
    let Some(value_type) = local
        .value_type
        .and_then(|value_type| hir.symbol_text(value_type))
    else {
        return true;
    };
    let value_type = value_type.to_ascii_lowercase();
    !value_type.starts_with("list")
        && !value_type.starts_with("set")
        && !value_type.starts_with("map")
}

fn starts_expression(hir: &BodyHir, positions: &BodyPositions, offset: u32) -> bool {
    let Some(index) = positions
        .token_offsets
        .iter()
        .rposition(|start| *start < offset)
    else {
        return true;
    };
    let Some(token) = hir.tokens.get(index) else {
        return true;
    };
    if token.kind == SyntaxKind::IDENT {
        return hir.symbol_text(token.text).is_some_and(|word| {
            matches!(
                word.to_ascii_lowercase().as_str(),
                "return" | "throw" | "else" | "do"
            )
        });
    }
    !matches!(
        token.kind,
        SyntaxKind::NUMBER | SyntaxKind::STRING | SyntaxKind::R_PAREN | SyntaxKind::R_BRACK
    )
}

fn completion_kind(kind: MemberKind) -> &'static str {
    match kind {
        MemberKind::Field | MemberKind::Property => "field",
        MemberKind::EnumValue => "enum",
        MemberKind::Constructor => "constructor",
        MemberKind::Method => "method",
    }
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}
