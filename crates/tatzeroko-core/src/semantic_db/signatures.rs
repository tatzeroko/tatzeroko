//! Source signature help over the shared workspace index.

use crate::positions::{CallSyntax, position_syntax};
use crate::semantic::MemberKind;
use crate::semantic_db::{
    BodyNameResolution, DefinitionLocation, MemberResolution, TypeRef, WorkspaceIndex,
};
use crate::syntax::Document;
use crate::syntax::kinds::SyntaxKind::{CALL_EXPR, FIELD_EXPR};

/// One source overload formatted as editor signature help.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemanticSignature {
    /// Display label with original Apex declaration spelling.
    pub label: String,
    /// Parameter ranges in UTF-16 code units within `label`.
    pub parameters: Vec<(u32, u32)>,
    /// Source declaration location of the method or constructor name.
    pub declaration: DefinitionLocation,
}

/// Signatures available at a call and its active argument.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignatureHelp {
    /// Accessible overloads in declaration/nearest-ancestor order.
    pub signatures: Vec<SemanticSignature>,
    /// Best-supported overload; zero when evidence does not select another.
    pub active_signature: u32,
    /// Zero-based parameter containing the query offset.
    pub active_parameter: u32,
}

impl WorkspaceIndex {
    /// Resolves source signatures at a UTF-16 offset in `text`.
    ///
    /// The text is parsed only to recover call/argument position syntax; its
    /// declarations and body semantics come from the already indexed file.
    #[must_use]
    pub fn signature_help_at(&self, file: &str, text: &str, offset: u32) -> Option<SignatureHelp> {
        let file = super::normalize_path(file);
        let document = Document::open(text.to_owned());
        if offset > document.utf16.len_utf16() {
            return None;
        }
        let syntax = position_syntax(&document, document.utf16.to_byte(offset));
        let call = syntax.call?;
        let body = self.body_for_call(&file, &document, &call)?;

        let candidates = if call.is_new {
            self.constructor_candidates(&file, &document, &call, body)?
        } else {
            self.method_candidates(body, &document, &call)?
        };
        if candidates.is_empty() {
            return None;
        }

        let fallback_signature = candidates
            .iter()
            .position(|candidate| candidate.member.params.len() > call.active_parameter as usize)
            .unwrap_or(0);
        let active_signature = self
            .preferred_signature(body, &document, &call, &candidates)
            .unwrap_or(fallback_signature);
        let signatures: Vec<_> = candidates
            .iter()
            .filter_map(|candidate| self.format_signature(candidate))
            .collect();
        if signatures.is_empty() {
            return None;
        }
        Some(SignatureHelp {
            signatures,
            active_signature: u32::try_from(active_signature).unwrap_or(0),
            active_parameter: call.active_parameter,
        })
    }

    fn preferred_signature(
        &self,
        body: &super::BodyKey,
        document: &Document,
        call: &CallSyntax,
        candidates: &[MemberResolution],
    ) -> Option<usize> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let open = document.utf16.to_utf16(call.open);
        let (call_index, _) = hir
            .expressions
            .iter()
            .enumerate()
            .filter(|(index, expression)| {
                expression.kind == CALL_EXPR
                    && positions.expression_ranges[*index].0 <= open
                    && open < positions.expression_ranges[*index].1
            })
            .min_by_key(|(index, _)| {
                let (start, end) = positions.expression_ranges[*index];
                end - start
            })?;
        let argument_types: Vec<Option<TypeRef>> = hir
            .expressions
            .iter()
            .enumerate()
            .filter(|(_, expression)| expression.parent == Some(call_index as u32))
            .skip(1)
            .map(|(index, _)| self.infer_expression_node(body, index, 0))
            .collect();
        self.preferred_candidate_index(candidates, &argument_types, &body.owner)
    }

    fn body_for_call<'a>(
        &'a self,
        file: &str,
        document: &Document,
        call: &CallSyntax,
    ) -> Option<&'a super::BodyKey> {
        let name_offset = document.utf16.to_utf16(call.name.0);
        let state = self.files.get(file)?;
        state
            .bodies
            .bodies
            .keys()
            .filter_map(|body| {
                let positions = state.bodies.positions.get(body)?;
                let start = *positions.token_offsets.first()?;
                let end = positions.token_offsets.last()?.saturating_add(1);
                (start <= name_offset && name_offset < end).then_some((body, end - start))
            })
            .min_by_key(|(_, span)| *span)
            .map(|(body, _)| body)
    }

    fn method_candidates(
        &self,
        body: &super::BodyKey,
        document: &Document,
        call: &CallSyntax,
    ) -> Option<Vec<MemberResolution>> {
        let name_offset = document.utf16.to_utf16(call.name.0);
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let question = super::body_name_question_at(hir, positions, name_offset)?;
        let field = hir
            .expressions
            .iter()
            .enumerate()
            .filter(|(index, expression)| {
                expression.kind == FIELD_EXPR
                    && positions.expression_ranges[*index].0 <= name_offset
                    && name_offset < positions.expression_ranges[*index].1
            })
            .min_by_key(|(index, _)| {
                let (start, end) = positions.expression_ranges[*index];
                end - start
            })
            .map(|(index, _)| index);
        if let Some(field) = field
            && hir.expressions[field].parent.is_some_and(|parent| {
                hir.expressions
                    .get(parent as usize)
                    .is_some_and(|expression| expression.kind == CALL_EXPR)
            })
        {
            let receiver = hir
                .expressions
                .iter()
                .enumerate()
                .find(|(_, expression)| expression.parent == Some(field as u32))
                .map(|(index, _)| index)?;
            let (owner, is_type_receiver) = self.resolve_receiver_owner(body, receiver)?;
            let name = hir.symbol_text(hir.names.get(question)?.name)?;
            return Some(
                self.resolve_members(&owner, name)
                    .into_iter()
                    .filter(|member| {
                        member.member.key.kind == MemberKind::Method
                            && self.member_accessible_from(&body.owner, member)
                            && member
                                .member
                                .modifiers
                                .iter()
                                .any(|modifier| modifier == "static")
                                == is_type_receiver
                    })
                    .collect(),
            );
        }

        let BodyNameResolution::Members(members) = self.resolve_body_name(body, question) else {
            return None;
        };
        Some(
            members
                .into_iter()
                .filter(|member| {
                    member.member.key.kind == MemberKind::Method
                        && (!self.body_is_static(body)
                            || member
                                .member
                                .modifiers
                                .iter()
                                .any(|modifier| modifier == "static"))
                })
                .collect(),
        )
    }

    fn body_is_static(&self, body: &super::BodyKey) -> bool {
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

    fn constructor_candidates(
        &self,
        file: &str,
        document: &Document,
        call: &CallSyntax,
        body: &super::BodyKey,
    ) -> Option<Vec<MemberResolution>> {
        let (start, end) = call.type_range?;
        let written = document.text.get(start as usize..end as usize)?;
        let owners = self.resolve_type(file, Some(&body.owner), written);
        let [owner] = owners.as_slice() else {
            return None;
        };
        let type_name = owner.key.qualified_name.last()?;
        let constructors: Vec<_> = self
            .resolve_members(&owner.key, type_name)
            .into_iter()
            .filter(|member| {
                member.member.key.kind == MemberKind::Constructor
                    && self.member_accessible_from(&body.owner, member)
            })
            .collect();
        (!constructors.is_empty()).then_some(constructors)
    }

    fn format_signature(&self, candidate: &MemberResolution) -> Option<SemanticSignature> {
        let positions = &self.files.get(&candidate.owner.file)?.declaration_positions;
        let offset = *positions.members.get(&candidate.member.key)?;
        let owner = self.type_item(self.type_id(&candidate.owner)?)?;
        let member = &candidate.member;
        let constructor = member.key.kind == MemberKind::Constructor;
        let mut label = if constructor {
            format!("{}(", owner.name)
        } else {
            format!("{} {}(", member.value_type.as_ref()?.written, member.name)
        };
        let mut parameters = Vec::with_capacity(member.params.len());
        for (index, (name, value_type)) in member.params.iter().enumerate() {
            if index > 0 {
                label.push_str(", ");
            }
            let start = utf16_len(&label);
            label.push_str(&value_type.written);
            label.push(' ');
            label.push_str(name);
            parameters.push((start, utf16_len(&label)));
        }
        label.push(')');
        Some(SemanticSignature {
            label,
            parameters,
            declaration: DefinitionLocation {
                file: candidate.owner.file.clone(),
                offset,
            },
        })
    }
}

fn utf16_len(text: &str) -> u32 {
    u32::try_from(text.encode_utf16().count()).unwrap_or(u32::MAX)
}
