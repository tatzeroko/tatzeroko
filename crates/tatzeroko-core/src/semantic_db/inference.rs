//! Conservative body expression typing over the workspace index.

use super::platform::call_type as platform_call_type;
use super::{
    BodyKey, BodyNameResolution, BodyNameUseKind, MemberKind, MemberResolution, TypeRef,
    WorkspaceIndex, normalize_path, position_kind, position_word, split_type_arguments, type_end,
};
use crate::semantic::BodyHir;
use crate::syntax::kinds::SyntaxKind::{
    self, ASSIGN_EXPR, BIN_EXPR, CALL_EXPR, CAST_EXPR, DOT, FIELD_EXPR, GT, IDENT, INDEX_EXPR,
    L_BRACE, L_BRACK, L_PAREN, LITERAL, LT, NAME_REF, NEW_EXPR, PAREN_EXPR, PLUS, QUESTION,
    R_BRACE, R_BRACK, R_PAREN, TERNARY_EXPR,
};

const MAX_INFERENCE_DEPTH: usize = 128;

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArgumentFit {
    Exact,
    Maybe,
    No,
}

/// An inferred type together with the type that declared the reference.
///
/// TypeScript resolves the next member hop from the declaring type's file
/// and scope — `memberType` in infer.ts builds `{ type, file: owner.file }`
/// — which reaches types findable only from their declaration, such as a
/// nested interface behind a static factory's return type. An origin of
/// None means the spelling was produced at the use-site and the owner is
/// looked up from there, as before.
#[derive(Clone, PartialEq, Eq)]
struct InferredType {
    reference: TypeRef,
    origin: Option<crate::semantic::TypeKey>,
}

impl WorkspaceIndex {
    pub(super) fn resolve_receiver_owner(
        &self,
        body: &BodyKey,
        receiver: usize,
    ) -> Option<(crate::semantic::TypeKey, bool)> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let (receiver_start, receiver_end) = *positions.expression_ranges.get(receiver)?;
        let token_indices: Vec<_> = positions
            .token_offsets
            .iter()
            .enumerate()
            .filter(|(_, offset)| receiver_start <= **offset && **offset < receiver_end)
            .map(|(index, _)| index)
            .collect();
        let type_name = token_indices
            .iter()
            .enumerate()
            .try_fold(String::new(), |mut name, (part, &token_index)| {
                let token = hir.tokens.get(token_index)?;
                let spelling = hir.symbol_text(token.text)?;
                match (part % 2, token.kind) {
                    (0, IDENT) if !spelling.is_empty() => name.push_str(spelling),
                    (1, DOT) if spelling == "." => name.push('.'),
                    _ => return None,
                }
                Some(name)
            })
            .filter(|_| token_indices.len() % 2 == 1);
        if let Some(name) = type_name {
            let first_offset = *positions.token_offsets.get(*token_indices.first()?)?;
            if name.eq_ignore_ascii_case("this") {
                return Some((body.owner.clone(), false));
            }
            if name.eq_ignore_ascii_case("super") {
                let parent = self.ancestors(&body.owner).types.into_iter().next()?;
                return Some((parent, false));
            }
            let local_question = positions
                .name_offsets
                .iter()
                .position(|offset| *offset == first_offset);
            if local_question.is_none_or(|question| self.resolve_local(body, question).is_none()) {
                // In value position a field or property member of the
                // enclosing owner shadows a same-named type: a bare
                // `Configuration` receiver reads the property's declared
                // type, not a nested `Configuration` class. Methods and
                // constructors are not receivers. A shadowing member whose
                // declared type does not resolve to exactly one type leaves
                // the question unanswered rather than falling back to the
                // type reading.
                if !name.contains('.') {
                    let shadowing =
                        self.resolve_members(&body.owner, &name)
                            .into_iter()
                            .find(|resolution| {
                                matches!(
                                    resolution.member.key.kind,
                                    MemberKind::Field | MemberKind::Property
                                )
                            });
                    if let Some(resolution) = shadowing {
                        let owner = resolution
                            .member
                            .value_type
                            .as_ref()
                            .and_then(|value_type| {
                                let types = self.resolve_type(
                                    &resolution.owner.file,
                                    Some(&resolution.owner),
                                    &value_type.written,
                                );
                                let [owner] = types.as_slice() else {
                                    return None;
                                };
                                Some(owner.key.clone())
                            });
                        return owner.map(|owner| (owner, false));
                    }
                }
                let types = self.resolve_type(&body.owner.file, Some(&body.owner), &name);
                if let [owner] = types.as_slice() {
                    return Some((owner.key.clone(), true));
                }
                // The full dotted path is not a type, so its parts are types
                // and members: `Outer.Errors` reads a static property's type,
                // not a nested class.
                if name.contains('.')
                    && let Some(owner) = self.resolve_member_chain(body, &name)
                {
                    return Some(owner);
                }
            }
        }

        let receiver_type = self.infer_expression_with_origin(body, receiver, 0)?;
        let types = match &receiver_type.origin {
            Some(origin) => {
                self.resolve_type(&origin.file, Some(origin), &receiver_type.reference.written)
            }
            None => self.resolve_type(
                &body.owner.file,
                Some(&body.owner),
                &receiver_type.reference.written,
            ),
        };
        let [owner] = types.as_slice() else {
            return None;
        };
        Some((owner.key.clone(), false))
    }

    /// Resolves a dotted receiver chain part by part, the way TypeScript's
    /// `evaluateName` does: a type receiver continues through an inner type
    /// when exactly one matches, otherwise through a member whose declared
    /// type becomes the next receiver; a value receiver continues through a
    /// member's declared type. An enum value reads as its enum's type. A part
    /// that does not resolve, or a declared type that is not exactly one
    /// type, leaves the chain unanswered. Chains longer than the TypeScript
    /// inference depth cap are not walked.
    fn resolve_member_chain(
        &self,
        body: &BodyKey,
        name: &str,
    ) -> Option<(crate::semantic::TypeKey, bool)> {
        let mut parts = name.split('.');
        let first = parts.next()?;
        let mut path = vec![first.to_ascii_lowercase()];
        let mut current = if first.eq_ignore_ascii_case("this") {
            (body.owner.clone(), false)
        } else if first.eq_ignore_ascii_case("super") {
            let parent = self.ancestors(&body.owner).types.into_iter().next()?;
            (parent, false)
        } else {
            let types = self.resolve_type(&body.owner.file, Some(&body.owner), first);
            let [owner] = types.as_slice() else {
                return None;
            };
            (owner.key.clone(), true)
        };
        for part in parts {
            if path.len() >= 24 {
                return None;
            }
            let (owner, is_type) = current;
            let mut resolved: Option<(crate::semantic::TypeKey, bool)> = None;
            if is_type {
                path.push(part.to_ascii_lowercase());
                let reference = path.join(".");
                let types = self.resolve_type(&body.owner.file, Some(&body.owner), &reference);
                if let [inner] = types.as_slice() {
                    resolved = Some((inner.key.clone(), true));
                }
            }
            if resolved.is_none() {
                let members = self.resolve_members(&owner, part);
                if let Some(resolution) = members
                    .iter()
                    .find(|resolution| resolution.member.key.kind == MemberKind::EnumValue)
                {
                    resolved = Some((resolution.owner.clone(), false));
                } else if let Some(resolution) = members.iter().find(|resolution| {
                    matches!(
                        resolution.member.key.kind,
                        MemberKind::Field | MemberKind::Property
                    )
                }) {
                    let value_type = resolution.member.value_type.as_ref()?;
                    let types = self.resolve_type(
                        &resolution.owner.file,
                        Some(&resolution.owner),
                        &value_type.written,
                    );
                    let [next] = types.as_slice() else {
                        return None;
                    };
                    resolved = Some((next.key.clone(), false));
                }
            }
            current = resolved?;
        }
        Some(current)
    }

    pub(super) fn constructed_definition_at(
        &self,
        body: &BodyKey,
        offset: u32,
    ) -> Option<super::DefinitionLocation> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let (_, &(start, end)) = hir
            .expressions
            .iter()
            .enumerate()
            .filter(|(_, expression)| expression.kind == NEW_EXPR)
            .filter_map(|(index, _)| {
                let range = positions.expression_ranges.get(index)?;
                (range.0 <= offset && offset < range.1).then_some((index, range))
            })
            .min_by_key(|(_, (start, end))| end - start)?;
        let tokens: Vec<_> = positions
            .token_offsets
            .iter()
            .enumerate()
            .filter(|(_, token_offset)| start <= **token_offset && **token_offset < end)
            .map(|(index, _)| index)
            .collect();
        let new_index = tokens.iter().position(|&index| {
            hir.tokens
                .get(index)
                .and_then(|token| hir.symbol_text(token.text))
                .is_some_and(|text| text.eq_ignore_ascii_case("new"))
        })?;
        let mut type_tokens = Vec::new();
        for &token_index in tokens.iter().skip(new_index + 1) {
            let token = hir.tokens.get(token_index)?;
            if !matches!(token.kind, IDENT | DOT) {
                break;
            }
            type_tokens.push(token_index);
        }
        if type_tokens.is_empty() || type_tokens.len() % 2 == 0 {
            return None;
        }
        let target_name_offset = *positions.token_offsets.get(*type_tokens.last()?)?;
        let target_name = hir.symbol_text(hir.tokens.get(*type_tokens.last()?)?.text)?;
        if offset < *positions.token_offsets.get(*type_tokens.first()?)?
            || offset >= target_name_offset + u32::try_from(target_name.len()).ok()?
        {
            return None;
        }
        let type_name = type_tokens.iter().enumerate().try_fold(
            String::new(),
            |mut name, (part, &token_index)| {
                let token = hir.tokens.get(token_index)?;
                let spelling = hir.symbol_text(token.text)?;
                match (part % 2, token.kind) {
                    (0, IDENT) => name.push_str(spelling),
                    (1, DOT) => name.push('.'),
                    _ => return None,
                }
                Some(name)
            },
        )?;
        let resolved_types = self.resolve_type(&body.owner.file, Some(&body.owner), &type_name);
        if resolved_types.is_empty() {
            let object = self
                .metadata_for_file(&body.owner.file)
                .object(&type_name)?;
            return Some(super::DefinitionLocation {
                file: object.file.clone()?,
                offset: object.offset?,
            });
        }
        let [type_resolution] = resolved_types.as_slice() else {
            return None;
        };
        let type_key = type_resolution.key.clone();
        let declaration_offset = self
            .files
            .get(&type_key.file)?
            .declaration_positions
            .types
            .get(&type_key)?;
        Some(super::DefinitionLocation {
            file: type_key.file,
            offset: *declaration_offset,
        })
    }

    fn resolve_method_candidates(
        &self,
        owner: &crate::semantic::TypeKey,
        name: &str,
        argument_types: &[Option<TypeRef>],
        from: &crate::semantic::TypeKey,
    ) -> Vec<MemberResolution> {
        let candidates: Vec<_> = self
            .resolve_members(owner, name)
            .into_iter()
            .filter(|member| {
                member.member.key.kind == MemberKind::Method
                    && member.member.params.len() == argument_types.len()
            })
            .collect();
        let compatible: Vec<_> =
            candidates
                .into_iter()
                .filter(|candidate| {
                    candidate.member.params.iter().zip(argument_types).all(
                        |((_, expected), actual)| {
                            actual.as_ref().is_none_or(|actual| {
                                self.argument_fit(from, actual, expected) != ArgumentFit::No
                            })
                        },
                    )
                })
                .collect();
        let exact: Vec<_> =
            compatible
                .iter()
                .filter(|candidate| {
                    candidate.member.params.iter().zip(argument_types).all(
                        |((_, expected), actual)| {
                            actual.as_ref().is_some_and(|actual| {
                                self.argument_fit(from, actual, expected) == ArgumentFit::Exact
                            })
                        },
                    )
                })
                .cloned()
                .collect();
        if exact.len() == 1 { exact } else { compatible }
    }

    fn argument_fit(
        &self,
        from: &crate::semantic::TypeKey,
        actual: &TypeRef,
        expected: &TypeRef,
    ) -> ArgumentFit {
        if actual.written.eq_ignore_ascii_case(&expected.written) {
            return ArgumentFit::Exact;
        }
        if self
            .canonical_overload_type(from, &actual.written)
            .eq_ignore_ascii_case(&self.canonical_overload_type(from, &expected.written))
        {
            return ArgumentFit::Exact;
        }

        let actual_types = self.resolve_type(&from.file, Some(from), &actual.written);
        let expected_types = self.resolve_type(&from.file, Some(from), &expected.written);
        match (actual_types.as_slice(), expected_types.as_slice()) {
            ([actual_type], [expected_type]) => {
                if actual_type.key == expected_type.key {
                    return ArgumentFit::Exact;
                }
                let ancestors = self.ancestors(&actual_type.key);
                return if ancestors.types.contains(&expected_type.key) || !ancestors.complete {
                    ArgumentFit::Maybe
                } else {
                    ArgumentFit::No
                };
            }
            ([], [_]) if overload_type_group(&actual.written).is_some() => {
                return ArgumentFit::No;
            }
            ([_], []) if overload_type_group(&expected.written).is_some() => {
                return ArgumentFit::No;
            }
            ([], []) => {}
            _ => return ArgumentFit::Maybe,
        }

        // A platform type written with its namespace (`Schema.SObjectField`) is the
        // same type as the unqualified spelling (`SObjectField`) Apex resolves it
        // through. Only fire when one side carries the prefix and neither spelling
        // resolved in the workspace, so workspace types never get aliased.
        let (actual_base, actual_qualified) = platform_unqualified(&actual.written);
        let (expected_base, expected_qualified) = platform_unqualified(&expected.written);
        if actual_qualified != expected_qualified
            && actual_base.eq_ignore_ascii_case(&expected_base)
        {
            return ArgumentFit::Exact;
        }

        match (
            self.classify_overload_type(from, &actual.written),
            self.classify_overload_type(from, &expected.written),
        ) {
            (
                Some(TypeCategory::Primitive(actual_group)),
                Some(TypeCategory::Primitive(expected_group)),
            )
            | (
                Some(TypeCategory::Collection(actual_group)),
                Some(TypeCategory::Collection(expected_group)),
            ) => {
                if actual_group == expected_group {
                    ArgumentFit::Maybe
                } else {
                    ArgumentFit::No
                }
            }
            (Some(actual), Some(expected)) if actual.kind() != expected.kind() => ArgumentFit::No,
            _ => ArgumentFit::Maybe,
        }
    }

    fn classify_overload_type(
        &self,
        from: &crate::semantic::TypeKey,
        written: &str,
    ) -> Option<TypeCategory> {
        let name = written.trim().to_ascii_lowercase();
        let unqualified = name.strip_prefix("system.").unwrap_or(&name);
        let collection = ["list", "set", "map"]
            .iter()
            .find(|kind| unqualified.starts_with(&format!("{kind}<")))
            .copied()
            .or_else(|| unqualified.ends_with("[]").then_some("list"));
        if let Some(collection) = collection {
            return Some(TypeCategory::Collection(collection));
        }

        let primitive = match unqualified {
            "string" | "id" => Some("text"),
            "integer" | "long" | "double" | "decimal" => Some("number"),
            "boolean" => Some("boolean"),
            "date" | "datetime" => Some("time"),
            "time" => Some("clock"),
            "blob" => Some("blob"),
            _ => None,
        };
        let resolved = self.resolve_type(&from.file, Some(from), written);
        if resolved.len() == 1 {
            return Some(TypeCategory::Workspace);
        }
        if resolved.len() > 1 {
            return None;
        }
        if let Some(primitive) = primitive {
            return Some(TypeCategory::Primitive(primitive));
        }
        if unqualified == "object" || unqualified.contains('<') {
            return None;
        }
        Some(TypeCategory::Platform)
    }

    fn canonical_overload_type(&self, from: &crate::semantic::TypeKey, written: &str) -> String {
        let (base, arguments) = split_generic_type(written);
        let canonical = |name: &str| {
            let normalized = name.trim().to_ascii_lowercase();
            let resolved = self.resolve_type(&from.file, Some(from), name);
            if resolved.is_empty() {
                platform_unqualified(&normalized).0
            } else {
                normalized
            }
        };
        if arguments.is_empty() {
            return canonical(base);
        }
        format!(
            "{}<{}>",
            canonical(base),
            arguments
                .into_iter()
                .map(canonical)
                .collect::<Vec<_>>()
                .join(",")
        )
    }

    pub(super) fn preferred_candidate_index(
        &self,
        candidates: &[MemberResolution],
        argument_types: &[Option<TypeRef>],
        from: &crate::semantic::TypeKey,
    ) -> Option<usize> {
        let compatible: Vec<_> =
            candidates
                .iter()
                .enumerate()
                .filter(|(_, candidate)| candidate.member.params.len() >= argument_types.len())
                .filter(|(_, candidate)| {
                    candidate.member.params.iter().zip(argument_types).all(
                        |((_, expected), actual)| {
                            actual.as_ref().is_none_or(|actual| {
                                self.argument_fit(from, actual, expected) != ArgumentFit::No
                            })
                        },
                    )
                })
                .map(|(index, _)| index)
                .collect();
        let exact: Vec<_> = compatible
            .iter()
            .copied()
            .filter(|index| {
                candidates[*index]
                    .member
                    .params
                    .iter()
                    .zip(argument_types)
                    .all(|((_, expected), actual)| {
                        actual.as_ref().is_none_or(|actual| {
                            self.argument_fit(from, actual, expected) == ArgumentFit::Exact
                        })
                    })
            })
            .collect();
        (exact.len() == 1)
            .then(|| exact[0])
            .or_else(|| compatible.first().copied())
    }

    pub(super) fn resolve_receiver_members(
        &self,
        body: &BodyKey,
        question: usize,
    ) -> Option<Vec<MemberResolution>> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let name_offset = *positions.name_offsets.get(question)?;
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
            .map(|(index, _)| index)?;
        let (owner, is_type_receiver) = self.receiver_owner_for_field(body, field)?;
        let name = hir.symbol_text(hir.names.get(question)?.name)?;
        let call = hir
            .expressions
            .get(field)?
            .parent
            .map(|parent| parent as usize);
        // A field expression that is a call argument rather than the callee
        // still reads as a member use: `DataAccess.LEGACY` passed to a method
        // resolves the enum value even though the call is not on it.
        let call = call.filter(|&parent| {
            hir.expressions
                .get(parent)
                .is_some_and(|expression| expression.kind == CALL_EXPR)
                && hir
                    .expressions
                    .iter()
                    .enumerate()
                    .filter(|(_, expression)| expression.parent == Some(parent as u32))
                    .map(|(index, _)| index)
                    .next()
                    .is_some_and(|first| first == field)
        });
        let Some(call) = call else {
            let members = self.resolve_members(&owner, name);
            let fields: Vec<_> = members
                .into_iter()
                .filter(|member| {
                    let is_static = member
                        .member
                        .modifiers
                        .iter()
                        .any(|modifier| modifier == "static")
                        || member.member.key.kind == MemberKind::EnumValue;
                    self.member_accessible_from(&body.owner, member)
                        && is_static == is_type_receiver
                        && matches!(
                            member.member.key.kind,
                            MemberKind::Field | MemberKind::Property | MemberKind::EnumValue
                        )
                })
                .collect();
            return (!fields.is_empty()).then_some(fields);
        };

        let children: Vec<_> = hir
            .expressions
            .iter()
            .enumerate()
            .filter(|(_, expression)| expression.parent == Some(call as u32))
            .map(|(index, _)| index)
            .collect();
        let arguments = children.get(1..)?;
        let argument_types: Vec<_> = arguments
            .iter()
            .map(|&argument| self.infer_argument_type(body, argument, 1))
            .collect();
        let methods: Vec<_> = self
            .resolve_method_candidates(&owner, name, &argument_types, &body.owner)
            .into_iter()
            .filter(|member| {
                self.member_accessible_from(&body.owner, member)
                    && member
                        .member
                        .modifiers
                        .iter()
                        .any(|modifier| modifier == "static")
                        == is_type_receiver
            })
            .collect();
        (!methods.is_empty()).then_some(methods)
    }

    pub(super) fn receiver_owner_for_question(
        &self,
        body: &BodyKey,
        question: usize,
    ) -> Option<(crate::semantic::TypeKey, bool)> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let name_offset = *positions.name_offsets.get(question)?;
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
            .map(|(index, _)| index)?;
        self.receiver_owner_for_field(body, field)
    }

    pub(super) fn metadata_receiver_for_question(
        &self,
        body: &BodyKey,
        question: usize,
    ) -> Option<String> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let name_offset = *positions.name_offsets.get(question)?;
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
            .map(|(index, _)| index)?;
        let receiver = hir
            .expressions
            .iter()
            .enumerate()
            .find(|(_, expression)| expression.parent == Some(field as u32))
            .map(|(index, _)| index)?;
        let inferred = self.infer_expression_with_origin(body, receiver, 0)?;
        let object = self
            .metadata_for_file(&body.owner.file)
            .object(&inferred.reference.written)?;
        Some(object.name.clone())
    }

    fn receiver_owner_for_field(
        &self,
        body: &BodyKey,
        field: usize,
    ) -> Option<(crate::semantic::TypeKey, bool)> {
        let hir = self.body_hir(body)?;
        let receiver = hir
            .expressions
            .iter()
            .enumerate()
            .find(|(_, expression)| expression.parent == Some(field as u32))
            .map(|(index, _)| index)?;
        self.resolve_receiver_owner(body, receiver)
    }

    /// Infers an expression type at a UTF-16 token start when source syntax and
    /// the workspace index establish one; unsupported or ambiguous cases are unknown.
    #[must_use]
    pub fn infer_expression_type(&self, body: &BodyKey, offset: u32) -> Option<TypeRef> {
        self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let expression_index = positions
            .expression_ranges
            .iter()
            .enumerate()
            .filter(|entry| entry.1.0 <= offset && offset < entry.1.1)
            .min_by_key(|entry| entry.1.1 - entry.1.0)
            .map(|(index, _)| index)?;
        let hir = self.body_hir(body)?;
        let expression_index = std::iter::successors(Some(expression_index), |&index| {
            hir.expressions
                .get(index)
                .and_then(|expression| expression.parent)
                .map(|parent| parent as usize)
        })
        .find(|&index| {
            matches!(hir.expressions[index].kind, CALL_EXPR | INDEX_EXPR)
                && positions.expression_ranges[index].0 <= offset
                && offset < positions.expression_ranges[index].1
        })
        .unwrap_or(expression_index);
        self.infer_expression_node(body, expression_index, 0)
    }

    /// Infers the smallest expression containing a UTF-16 offset in one file.
    #[must_use]
    pub fn infer_expression_type_at(&self, file: &str, offset: u32) -> Option<TypeRef> {
        let file = normalize_path(file);
        let state = self.files.get(&file)?;
        let body = state
            .bodies
            .positions
            .iter()
            .filter_map(|(body, positions)| {
                let width = positions
                    .expression_ranges
                    .iter()
                    .filter(|&&(start, end)| start <= offset && offset < end)
                    .map(|&(start, end)| end - start)
                    .min()?;
                Some((body, width))
            })
            .min_by_key(|(_, width)| *width)?
            .0;
        self.infer_expression_type(body, offset)
    }

    pub(super) fn infer_expression_node(
        &self,
        body: &BodyKey,
        expression: usize,
        depth: usize,
    ) -> Option<TypeRef> {
        self.infer_expression_with_origin(body, expression, depth)
            .map(|inferred| inferred.reference)
    }

    fn infer_expression_with_origin(
        &self,
        body: &BodyKey,
        expression: usize,
        depth: usize,
    ) -> Option<InferredType> {
        if depth >= MAX_INFERENCE_DEPTH {
            return None;
        }
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let &(start, end) = positions.expression_ranges.get(expression)?;
        let kind = hir.expressions.get(expression)?.kind;
        let children: Vec<_> = hir
            .expressions
            .iter()
            .enumerate()
            .filter(|(_, child)| child.parent == Some(expression as u32))
            .map(|(index, _)| index)
            .collect();
        let child_origin = |index: usize| self.infer_expression_with_origin(body, index, depth + 1);

        match kind {
            LITERAL | NAME_REF => {
                self.infer_leaf_type(body, start, end)
                    .map(|reference| InferredType {
                        reference,
                        origin: None,
                    })
            }
            PAREN_EXPR => children.into_iter().find_map(child_origin),
            FIELD_EXPR => self.infer_field_type(body, &children, start, end, depth),
            CALL_EXPR => self.infer_call_type(body, &children, start, end, depth),
            NEW_EXPR => self
                .infer_constructed_source_type(body, start, end)
                .map(|reference| InferredType {
                    reference,
                    origin: None,
                }),
            CAST_EXPR => self
                .infer_simple_cast_type(body, start, end)
                .map(|reference| InferredType {
                    reference,
                    origin: None,
                }),
            INDEX_EXPR => self.infer_index_type(body, &children, depth),
            ASSIGN_EXPR => children.last().copied().and_then(child_origin),
            TERNARY_EXPR => {
                let then_type = child_origin(*children.get(1)?)?;
                let else_type = child_origin(*children.get(2)?)?;
                (then_type == else_type).then_some(then_type)
            }
            BIN_EXPR => self
                .infer_binary_type(body, &children, start, end, depth)
                .map(|reference| InferredType {
                    reference,
                    origin: None,
                }),
            _ => None,
        }
    }

    fn infer_simple_cast_type(&self, body: &BodyKey, start: u32, end: u32) -> Option<TypeRef> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let tokens: Vec<_> = positions
            .token_offsets
            .iter()
            .enumerate()
            .filter(|(_, offset)| start <= **offset && **offset < end)
            .map(|(index, _)| index)
            .collect();
        let first_ident = tokens.iter().position(|&index| {
            hir.tokens
                .get(index)
                .is_some_and(|token| token.kind == IDENT)
        })?;
        let mut name = String::new();
        for (part, token_index) in tokens.iter().skip(first_ident).enumerate() {
            let token = hir.tokens.get(*token_index)?;
            if token.kind == R_PAREN {
                break;
            }
            let text = hir.symbol_text(token.text)?;
            match (part % 2, token.kind) {
                (0, IDENT) => name.push_str(text),
                (1, DOT) if text == "." => name.push('.'),
                _ => return None,
            }
        }
        (!name.is_empty()).then_some(TypeRef { written: name })
    }

    #[allow(clippy::too_many_lines)]
    fn infer_constructed_source_type(
        &self,
        body: &BodyKey,
        start: u32,
        end: u32,
    ) -> Option<TypeRef> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let new_token = positions
            .token_offsets
            .iter()
            .enumerate()
            .filter(|(_, offset)| start <= **offset && **offset < end)
            .map(|(index, _)| index)
            .find(|&index| {
                hir.tokens
                    .get(index)
                    .and_then(|token| hir.symbol_text(token.text))
                    .is_some_and(|text| text.eq_ignore_ascii_case("new"))
            })?
            .checked_add(1)?;
        let open = (new_token..hir.tokens.len())
            .take_while(|&index| {
                positions
                    .token_offsets
                    .get(index)
                    .is_some_and(|offset| *offset < end)
            })
            .find(|&index| {
                hir.tokens
                    .get(index)
                    .is_some_and(|token| matches!(token.kind, L_PAREN | L_BRACE | L_BRACK))
            })?;
        let mut cursor = open.checked_sub(1)?;
        let mut suffix = String::new();
        while cursor > new_token
            && hir
                .tokens
                .get(cursor)
                .is_some_and(|token| token.kind == R_BRACK)
            && hir
                .tokens
                .get(cursor - 1)
                .is_some_and(|token| token.kind == L_BRACK)
        {
            suffix.push_str("[]");
            cursor -= 2;
        }
        let last_type_token = cursor;
        if hir.tokens.get(cursor).is_some_and(|token| token.kind == GT) {
            let mut angle_depth = 0;
            loop {
                let token = hir.tokens.get(cursor)?;
                if token.kind == GT {
                    angle_depth += 1;
                } else if token.kind == LT {
                    angle_depth -= 1;
                    if angle_depth == 0 {
                        break;
                    }
                }
                cursor = cursor.checked_sub(1)?;
            }
            cursor = cursor.checked_sub(1)?;
        }
        while cursor > new_token
            && hir
                .tokens
                .get(cursor)
                .is_some_and(|token| token.kind == IDENT)
            && hir
                .tokens
                .get(cursor - 1)
                .is_some_and(|token| token.kind == DOT)
        {
            cursor -= 2;
        }
        if hir
            .tokens
            .get(cursor)
            .is_none_or(|token| token.kind != IDENT)
            || !hir
                .tokens
                .get(cursor - 1)
                .and_then(|token| hir.symbol_text(token.text))
                .is_some_and(|text| text.eq_ignore_ascii_case("new"))
        {
            return None;
        }
        let mut name = String::new();
        for index in cursor..=last_type_token {
            name.push_str(hir.symbol_text(hir.tokens.get(index)?.text)?);
        }
        let resolved = self.resolve_type(&body.owner.file, Some(&body.owner), &name);
        let is_collection =
            overload_type_group(&name).is_some_and(|(kind, _)| kind == "collection");
        if resolved.len() != 1 && !is_collection {
            return None;
        }
        Some(TypeRef {
            written: format!("{name}{suffix}"),
        })
    }

    fn infer_leaf_type(&self, body: &BodyKey, start: u32, end: u32) -> Option<TypeRef> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let token_index = positions
            .token_offsets
            .iter()
            .enumerate()
            .find(|entry| start <= *entry.1 && *entry.1 < end)
            .map(|(index, _)| index)?;
        let token = hir.tokens.get(token_index)?;
        let spelling = hir.symbol_text(token.text)?;
        let written = match token.kind {
            SyntaxKind::NUMBER => infer_numeric_literal(spelling)?.to_owned(),
            SyntaxKind::STRING => "String".to_owned(),
            IDENT if spelling == "true" || spelling == "false" => "Boolean".to_owned(),
            IDENT if spelling == "null" => return None,
            IDENT if spelling.eq_ignore_ascii_case("this") => {
                // `this` reads as the enclosing type so argument inference
                // can disambiguate overloads by receiver type. The qualified
                // name's last part matches `resolve_type`, which lowercases
                // both sides.
                body.owner.qualified_name.last().cloned()?
            }
            IDENT => {
                let offset = positions.token_offsets[token_index];
                let question = positions
                    .name_offsets
                    .iter()
                    .position(|&name_offset| name_offset == offset)?;
                if let Some(local) = self.resolve_local(body, question) {
                    let binding = hir
                        .scopes
                        .get(local.scope as usize)?
                        .locals
                        .get(local.index as usize)?;
                    hir.symbol_text(binding.value_type?)?.to_owned()
                } else {
                    let BodyNameResolution::Members(members) =
                        self.resolve_body_name(body, question)
                    else {
                        return None;
                    };
                    let [member] = members.as_slice() else {
                        return None;
                    };
                    member.member.value_type.as_ref()?.written.clone()
                }
            }
            _ => return None,
        };
        Some(TypeRef { written })
    }

    /// The type of one call argument, gated the way TypeScript's
    /// `argumentType` gates: only whole postfix-shaped expressions have one
    /// type; operators (`a + b`, ternaries, assignments) change the type, so
    /// they stay unanswered. Parenthesised expressions go through the
    /// token-level mirror of TypeScript's `parenthesized`.
    fn infer_argument_type(
        &self,
        body: &BodyKey,
        expression: usize,
        depth: usize,
    ) -> Option<TypeRef> {
        let hir = self.body_hir(body)?;
        let kind = hir.expressions.get(expression)?.kind;
        match kind {
            LITERAL | NAME_REF | FIELD_EXPR | CALL_EXPR | INDEX_EXPR | NEW_EXPR | CAST_EXPR => {
                self.infer_expression_node(body, expression, depth)
            }
            PAREN_EXPR => self.infer_parenthesized_argument(body, expression, depth),
            _ => None,
        }
    }

    /// Mirrors TypeScript's `parenthesized` over the tokens inside an
    /// argument's outer parentheses: a full type filling a pair makes it a
    /// cast, a string-plus sum is a string, and anything else must be a lone
    /// postfix expression whose last inner token evaluates as a bare name.
    fn infer_parenthesized_argument(
        &self,
        body: &BodyKey,
        expression: usize,
        depth: usize,
    ) -> Option<TypeRef> {
        if depth >= MAX_INFERENCE_DEPTH {
            return None;
        }
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let &(start, end) = positions.expression_ranges.get(expression)?;
        let tokens: Vec<_> = positions
            .token_offsets
            .iter()
            .enumerate()
            .filter(|(_, offset)| start <= **offset && **offset < end)
            .map(|(index, _)| index)
            .collect();
        let open = isize::try_from(*tokens.first()?).ok()?;
        let close = isize::try_from(*tokens.last()?).ok()?;
        if position_kind(hir, open) != L_PAREN || position_kind(hir, close) != R_PAREN {
            return None;
        }
        // `(Type) expression`: the cast decides, when a full type fills a
        // pair. `(a.b).c()` only looks like a cast: a cast is followed by an
        // operand.
        if position_kind(hir, open + 1) == L_PAREN {
            let cast_end = matching_bracket(hir, open + 1);
            let operand = position_kind(hir, cast_end + 1);
            let castable = matches!(
                operand,
                IDENT | SyntaxKind::STRING | SyntaxKind::NUMBER | L_PAREN | L_BRACK
            );
            if cast_end > 0
                && cast_end < close - 1
                && castable
                && position_word(hir, cast_end + 1) != "instanceof"
            {
                let end = type_end(hir, open + 2, 0);
                if end == cast_end {
                    let mut name = String::new();
                    let mut token_index = open + 2;
                    while token_index < end {
                        let index = usize::try_from(token_index).ok()?;
                        let token = hir.tokens.get(index)?;
                        name.push_str(hir.symbol_text(token.text)?);
                        token_index += 1;
                    }
                    return Some(TypeRef { written: name });
                }
            }
        }
        // `('a' + b + c)`: any string operand makes the whole sum a string.
        if is_paren_concatenation(hir, open, close) {
            return Some(TypeRef {
                written: "String".to_owned(),
            });
        }
        // A lone postfix expression; operators at this level have mixed
        // types, and `instanceof` leaves the type unknown. `position_word`
        // answers empty outside an identifier, so the word check needs no
        // kind test of its own.
        let mut index = open + 1;
        while index < close {
            let kind = position_kind(hir, index);
            if matches!(kind, L_PAREN | L_BRACK | L_BRACE) {
                let pair = matching_bracket(hir, index);
                if pair < 0 {
                    return None;
                }
                index = pair;
            } else if (kind != IDENT && kind != DOT && kind != QUESTION)
                || position_word(hir, index) == "instanceof"
            {
                return None;
            }
            index += 1;
        }
        // TypeScript evaluates the last inner token as a bare name, where
        // `true`, `false` and `null` are not names — unlike a bare argument
        // of the same word, which `argumentType` types as Boolean or drops.
        let last = close - 1;
        if position_kind(hir, last) != IDENT {
            return None;
        }
        let word = position_word(hir, last);
        if word == "true" || word == "false" || word == "null" {
            return None;
        }
        let offset = positions.token_offsets[usize::try_from(last).ok()?];
        self.infer_leaf_type(body, offset, offset + 1)
    }

    fn infer_field_type(
        &self,
        body: &BodyKey,
        children: &[usize],
        start: u32,
        end: u32,
        depth: usize,
    ) -> Option<InferredType> {
        let receiver = self.infer_expression_with_origin(body, *children.first()?, depth + 1);
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let name_use = hir
            .names
            .iter()
            .zip(&positions.name_offsets)
            .filter(|entry| {
                entry.0.kind == BodyNameUseKind::Member && start <= *entry.1 && *entry.1 < end
            })
            .max_by_key(|entry| *entry.1)?
            .0;
        let name = hir.symbol_text(name_use.name)?;
        let receiver_written = receiver
            .as_ref()
            .map(|receiver| receiver.reference.written.clone())
            .or_else(|| self.receiver_spelling(body, *children.first()?));
        if name.eq_ignore_ascii_case("sobjecttype")
            && receiver_written.is_some_and(|written| {
                self.metadata_for_file(&body.owner.file)
                    .object(&written)
                    .is_some()
            })
        {
            return Some(InferredType {
                reference: TypeRef {
                    written: "Schema.SObjectType".to_owned(),
                },
                origin: None,
            });
        }
        let receiver = receiver?;
        let types = match &receiver.origin {
            Some(origin) => {
                self.resolve_type(&origin.file, Some(origin), &receiver.reference.written)
            }
            None => self.resolve_type(
                &body.owner.file,
                Some(&body.owner),
                &receiver.reference.written,
            ),
        };
        if types.is_empty() {
            return self
                .metadata_for_file(&body.owner.file)
                .field_type(&receiver.reference.written, name)
                .map(|written| InferredType {
                    reference: TypeRef { written },
                    origin: None,
                });
        }
        let [owner] = types.as_slice() else {
            return None;
        };
        let members = self.resolve_members(&owner.key, name);
        let members: Vec<_> = members
            .into_iter()
            .filter(|member| self.member_accessible_from(&body.owner, member))
            .collect();
        let [member] = members.as_slice() else {
            return None;
        };
        member
            .member
            .value_type
            .clone()
            .map(|reference| InferredType {
                reference,
                origin: Some(member.owner.clone()),
            })
    }

    pub(super) fn metadata_field_at(
        &self,
        body: &BodyKey,
        question: usize,
    ) -> Option<&super::MetadataField> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let name_offset = *positions.name_offsets.get(question)?;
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
            .map(|(index, _)| index)?;
        let receiver = hir
            .expressions
            .iter()
            .enumerate()
            .find(|(_, expression)| expression.parent == Some(field as u32))
            .map(|(index, _)| index)?;
        // A metadata object names its fields through spellings inference does
        // not answer: `Schema.LoggerPlugin__mdt.Field__c` and a bare
        // `LoggerPlugin__mdt.Field__c` both name the object behind the
        // qualifier, as TypeScript resolves it (`platformQualified`, then
        // `namedType` in infer.ts). When inference fails, the literal tokens
        // of the receiver stand in, minus the platform qualifier — but a
        // source type of that spelling still wins, so nothing is guessed.
        let object = if let Some(receiver_type) = self.infer_expression_node(body, receiver, 0) {
            receiver_type.written
        } else {
            platform_unqualified(&self.receiver_spelling(body, receiver)?).0
        };
        if !self
            .resolve_type(&body.owner.file, Some(&body.owner), &object)
            .is_empty()
        {
            return None;
        }
        let name = hir.symbol_text(hir.names.get(question)?.name)?;
        self.metadata_for_file(&body.owner.file)
            .field(&object, name)
    }

    fn infer_call_type(
        &self,
        body: &BodyKey,
        children: &[usize],
        start: u32,
        end: u32,
        depth: usize,
    ) -> Option<InferredType> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let callee = *children.first()?;
        let callee_kind = hir.expressions.get(callee)?.kind;
        let (owner, name, is_type_receiver) = if callee_kind == FIELD_EXPR {
            let receiver = hir
                .expressions
                .iter()
                .enumerate()
                .find(|(_, expression)| expression.parent == Some(callee as u32))
                .map(|(receiver, _)| receiver)?;
            let callee_range = positions.expression_ranges.get(callee)?;
            let name_use = self.body_name_in_range(
                body,
                callee_range.0,
                callee_range.1,
                BodyNameUseKind::Member,
            )?;
            let member_name = hir.symbol_text(name_use.name)?;
            let receiver_type = self.infer_expression_node(body, receiver, depth + 1);
            if let Some(value_type) = receiver_type.as_ref().and_then(|receiver_type| {
                builtin_call_type(&receiver_type.written, member_name, children.len() - 1)
            }) {
                return Some(InferredType {
                    reference: value_type,
                    origin: None,
                });
            }
            if let Some(value_type) = receiver_type
                .as_ref()
                .map(|value| value.written.clone())
                .or_else(|| self.receiver_spelling(body, receiver))
                .and_then(|receiver| platform_call_type(&receiver, member_name, children.len() - 1))
            {
                return Some(InferredType {
                    reference: value_type,
                    origin: None,
                });
            }
            let (owner, is_type_receiver) = self.resolve_receiver_owner(body, receiver)?;
            (owner, member_name.to_owned(), is_type_receiver)
        } else if callee_kind == NAME_REF {
            let name_use = self.body_name_in_range(body, start, end, BodyNameUseKind::Value)?;
            (
                body.owner.clone(),
                hir.symbol_text(name_use.name)?.to_owned(),
                false,
            )
        } else {
            return None;
        };

        let argument_types: Vec<_> = children[1..]
            .iter()
            .map(|&argument| self.infer_argument_type(body, argument, depth + 1))
            .collect();
        let candidates: Vec<_> = self
            .resolve_method_candidates(&owner, &name, &argument_types, &body.owner)
            .into_iter()
            .filter(|member| {
                self.member_accessible_from(&body.owner, member)
                    && (member
                        .member
                        .modifiers
                        .iter()
                        .any(|modifier| modifier == "static")
                        == is_type_receiver
                        || callee_kind == NAME_REF)
            })
            .collect();
        let candidate = candidates.first()?;
        if candidates.len() > 1
            && candidates.iter().any(|candidate| {
                candidate.member.value_type.as_ref()
                    != candidates
                        .first()
                        .and_then(|first| first.member.value_type.as_ref())
            })
        {
            return None;
        }
        candidate
            .member
            .value_type
            .clone()
            .map(|reference| InferredType {
                reference,
                origin: Some(candidate.owner.clone()),
            })
    }

    fn infer_index_type(
        &self,
        body: &BodyKey,
        children: &[usize],
        depth: usize,
    ) -> Option<InferredType> {
        let receiver = self.infer_expression_with_origin(body, *children.first()?, depth + 1)?;
        let (base, arguments) = split_generic_type(&receiver.reference.written);
        let result = match (base.to_ascii_lowercase().as_str(), arguments.as_slice()) {
            ("list" | "set", [element]) => *element,
            ("map", [_, value]) => *value,
            _ if receiver.reference.written.ends_with("[]") => {
                return Some(InferredType {
                    reference: TypeRef {
                        written: receiver.reference.written[..receiver.reference.written.len() - 2]
                            .to_owned(),
                    },
                    origin: receiver.origin.clone(),
                });
            }
            _ => return None,
        };
        // The element keeps the receiver's origin: TypeScript indexes as
        // `{ use: { type: element, file: base.use.file } }` (infer.ts).
        Some(InferredType {
            reference: TypeRef {
                written: result.to_owned(),
            },
            origin: receiver.origin.clone(),
        })
    }

    fn body_name_in_range(
        &self,
        body: &BodyKey,
        start: u32,
        end: u32,
        kind: BodyNameUseKind,
    ) -> Option<&crate::semantic::BodyNameUse> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        hir.names
            .iter()
            .zip(&positions.name_offsets)
            .filter(|entry| entry.0.kind == kind && start <= *entry.1 && *entry.1 < end)
            .max_by_key(|entry| *entry.1)
            .map(|entry| entry.0)
    }

    fn receiver_spelling(&self, body: &BodyKey, receiver: usize) -> Option<String> {
        let hir = self.body_hir(body)?;
        let positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let (start, end) = *positions.expression_ranges.get(receiver)?;
        let tokens: Vec<_> = positions
            .token_offsets
            .iter()
            .enumerate()
            .filter(|(_, offset)| start <= **offset && **offset < end)
            .map(|(index, _)| index)
            .collect();
        let mut spelling = String::new();
        for (part, token_index) in tokens.iter().enumerate() {
            let token = hir.tokens.get(*token_index)?;
            let text = hir.symbol_text(token.text)?;
            match (part % 2, token.kind) {
                (0, IDENT) if !text.is_empty() => spelling.push_str(text),
                (1, DOT) if text == "." => spelling.push('.'),
                _ => return None,
            }
        }
        (tokens.len() % 2 == 1).then_some(spelling)
    }

    fn infer_binary_type(
        &self,
        body: &BodyKey,
        children: &[usize],
        start: u32,
        end: u32,
        depth: usize,
    ) -> Option<TypeRef> {
        let left = self.infer_expression_node(body, *children.first()?, depth + 1)?;
        let right = self.infer_expression_node(body, *children.get(1)?, depth + 1)?;
        let operator = self.expression_operator(body, start, end, children)?;
        if is_boolean_operator(operator) {
            return Some(TypeRef {
                written: "Boolean".to_owned(),
            });
        }
        if operator == SyntaxKind::PLUS
            && (left.written.eq_ignore_ascii_case("string")
                || right.written.eq_ignore_ascii_case("string"))
        {
            return Some(TypeRef {
                written: "String".to_owned(),
            });
        }
        infer_numeric_binary(&left.written, &right.written)
    }

    fn expression_operator(
        &self,
        body: &BodyKey,
        start: u32,
        end: u32,
        children: &[usize],
    ) -> Option<crate::syntax::SyntaxKind> {
        let hir = self.body_hir(body)?;
        let body_positions = self
            .files
            .get(&body.owner.file)?
            .bodies
            .positions
            .get(body)?;
        let positions = &body_positions.token_offsets;
        hir.tokens
            .iter()
            .zip(positions)
            .find(|entry| {
                let (token, offset) = entry;
                start <= **offset
                    && **offset < end
                    && !children.iter().any(|&child| {
                        body_positions.expression_ranges.get(child).is_some_and(
                            |&(child_start, child_end)| {
                                child_start <= **offset && **offset < child_end
                            },
                        )
                    })
                    && !matches!(
                        token.kind,
                        crate::syntax::kinds::SyntaxKind::IDENT
                            | crate::syntax::kinds::SyntaxKind::NUMBER
                            | crate::syntax::kinds::SyntaxKind::STRING
                    )
            })
            .map(|(token, _)| token.kind)
    }
}

/// The index of the bracket closing the opening bracket at `at`, or -1
/// when none does: a forward scan keeping one depth across all three
/// bracket kinds, mirroring the TypeScript inference `pairs` table.
fn matching_bracket(hir: &BodyHir, at: isize) -> isize {
    let end = isize::try_from(hir.tokens.len()).unwrap_or(-1);
    let mut depth = 0i32;
    let mut index = at;
    while index >= 0 && index < end {
        let kind = position_kind(hir, index);
        if matches!(kind, L_PAREN | L_BRACK | L_BRACE) {
            depth += 1;
        } else if matches!(kind, R_PAREN | R_BRACK | R_BRACE) {
            depth -= 1;
            if depth == 0 {
                return index;
            }
        }
        index += 1;
    }
    -1
}

/// `('a' + b)`: any string operand makes the whole sum a string.
/// Mirrors TypeScript's `isConcatenation`: balanced groups are skipped
/// and any other token than an identifier, number, dot or plus means
/// "not a concatenation".
fn is_paren_concatenation(hir: &BodyHir, open: isize, close: isize) -> bool {
    let mut has_string = false;
    let mut has_plus = false;
    let mut index = open + 1;
    while index < close {
        let kind = position_kind(hir, index);
        if matches!(kind, L_PAREN | L_BRACK | L_BRACE) {
            let pair = matching_bracket(hir, index);
            if pair < 0 {
                return false;
            }
            index = pair;
        } else if kind == PLUS {
            has_plus = true;
        } else if kind == SyntaxKind::STRING {
            // Not `'a'.length() + 1`, whose operand is a number.
            if position_kind(hir, index + 1) != DOT {
                has_string = true;
            }
        } else if kind != IDENT && kind != SyntaxKind::NUMBER && kind != DOT {
            return false;
        }
        index += 1;
    }
    has_string && has_plus
}

fn infer_numeric_literal(spelling: &str) -> Option<&'static str> {
    if spelling.ends_with(['l', 'L']) {
        Some("Long")
    } else if spelling.contains('.') {
        Some("Decimal")
    } else if spelling.contains('e') || spelling.contains('E') {
        Some("Double")
    } else if spelling.chars().all(|character| character.is_ascii_digit()) {
        Some("Integer")
    } else {
        None
    }
}

/// Splits a platform type spelling into its name without the `System.`/`Schema.`
/// namespace prefix and whether that prefix was present.
fn platform_unqualified(type_name: &str) -> (String, bool) {
    let normalized = type_name.trim().to_ascii_lowercase();
    for prefix in ["system.", "schema."] {
        if let Some(rest) = normalized.strip_prefix(prefix) {
            return (rest.to_owned(), true);
        }
    }
    (normalized, false)
}

#[derive(Clone, Copy)]
enum TypeCategory {
    Workspace,
    Primitive(&'static str),
    Collection(&'static str),
    Platform,
}

impl TypeCategory {
    fn kind(self) -> &'static str {
        match self {
            Self::Workspace => "workspace",
            Self::Primitive(_) => "primitive",
            Self::Collection(_) => "collection",
            Self::Platform => "platform",
        }
    }
}

fn overload_type_group(type_name: &str) -> Option<(&'static str, &'static str)> {
    let normalized = type_name.to_ascii_lowercase();
    let type_name = normalized.strip_prefix("system.").unwrap_or(&normalized);
    let base = type_name.split('<').next().unwrap_or(type_name);
    match base {
        "string" | "id" => Some(("primitive", "text")),
        "integer" | "long" | "double" | "decimal" => Some(("primitive", "number")),
        "boolean" => Some(("primitive", "boolean")),
        "date" | "datetime" => Some(("primitive", "time")),
        "time" => Some(("primitive", "clock")),
        "blob" => Some(("primitive", "blob")),
        "list" => Some(("collection", "list")),
        "set" => Some(("collection", "set")),
        "map" => Some(("collection", "map")),
        _ if type_name.ends_with("[]") => Some(("collection", "list")),
        _ => None,
    }
}

fn builtin_call_type(receiver: &str, name: &str, argument_count: usize) -> Option<TypeRef> {
    let lower_name = name.to_ascii_lowercase();
    let (base, arguments) = split_generic_type(receiver);
    let result = match (base.to_ascii_lowercase().as_str(), lower_name.as_str()) {
        ("string", "length" | "size") | ("list" | "set" | "map", "size") if argument_count == 0 => {
            "Integer".to_owned()
        }
        ("string" | "list" | "set" | "map", "isempty") | ("iterator", "hasnext")
            if argument_count == 0 =>
        {
            "Boolean".to_owned()
        }
        ("string", "tolowercase" | "touppercase" | "trim") if argument_count == 0 => {
            "String".to_owned()
        }
        ("list" | "set", "contains") | ("map", "containskey" | "containsvalue")
            if argument_count == 1 =>
        {
            "Boolean".to_owned()
        }
        ("list", "get" | "remove") if argument_count == 1 => arguments.first().copied()?.to_owned(),
        ("set", "remove") if argument_count == 1 => "Boolean".to_owned(),
        ("list" | "set", "clone" | "deepclone") if argument_count == 0 => receiver.to_owned(),
        ("map", "get" | "remove") if argument_count == 1 => arguments.get(1).copied()?.to_owned(),
        ("map", "put") if argument_count == 2 => arguments.get(1).copied()?.to_owned(),
        ("map", "keyset") if argument_count == 0 => format!("Set<{}>", arguments.first()?),
        ("map", "values") if argument_count == 0 => format!("List<{}>", arguments.get(1)?),
        ("iterator", "next") if argument_count == 0 => arguments.first().copied()?.to_owned(),
        _ => return None,
    };
    Some(TypeRef { written: result })
}

fn split_generic_type(written: &str) -> (&str, Vec<&str>) {
    let Some(open) = written.find('<').filter(|_| written.ends_with('>')) else {
        return (written, Vec::new());
    };
    let arguments = split_type_arguments(&written[open + 1..written.len() - 1])
        .into_iter()
        .map(str::trim)
        .collect();
    (written[..open].trim(), arguments)
}

fn is_boolean_operator(operator: SyntaxKind) -> bool {
    matches!(
        operator,
        SyntaxKind::EQ2
            | SyntaxKind::EQ3
            | SyntaxKind::NEQ
            | SyntaxKind::NEQ2
            | SyntaxKind::LT
            | SyntaxKind::LTEQ
            | SyntaxKind::GT
            | SyntaxKind::GTEQ
            | SyntaxKind::AMP2
            | SyntaxKind::PIPE2
    )
}

fn infer_numeric_binary(left: &str, right: &str) -> Option<TypeRef> {
    let is_numeric = |value: &str| {
        matches!(
            value.to_ascii_lowercase().as_str(),
            "integer" | "long" | "double" | "decimal"
        )
    };
    if !is_numeric(left) || !is_numeric(right) {
        return None;
    }
    let written = if left.eq_ignore_ascii_case("decimal") || right.eq_ignore_ascii_case("decimal") {
        "Decimal"
    } else if left.eq_ignore_ascii_case("double") || right.eq_ignore_ascii_case("double") {
        "Double"
    } else if left.eq_ignore_ascii_case("long") || right.eq_ignore_ascii_case("long") {
        "Long"
    } else {
        "Integer"
    };
    Some(TypeRef {
        written: written.to_owned(),
    })
}

#[cfg(test)]
mod overload_tests {
    use super::*;
    use crate::semantic_db::{BodyNameResolution, MetadataObject, ProjectSpec, WorkspaceLayout};

    #[test]
    fn a_known_source_subtype_favors_its_base_parameter_over_an_incompatible_primitive() {
        let file = "/workspace/Overloads.cls";
        let source = "class Base {} class Child extends Base {} class Chooser { public static String choose(Base value) { return ''; } public static Integer choose(String value) { return 1; } } class Use { void run() {} }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let owner = index.resolve_type(file, None, "Chooser")[0].key.clone();
        let from = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap()
            .owner;

        let candidates = index.resolve_method_candidates(
            &owner,
            "choose",
            &[Some(TypeRef {
                written: "Child".to_owned(),
            })],
            &from,
        );

        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].member.params[0].1.written, "Base");
    }

    #[test]
    fn a_receiver_call_uses_the_declared_type_of_an_argument_local() {
        let file = "/workspace/Overloads.cls";
        let source = "class Base {} class Child extends Base {} class Chooser { public static String choose(Base value) { return ''; } public static Integer choose(String value) { return 1; } public static String numeric(Long value) { return ''; } public static Integer numeric(Decimal value) { return 1; } } class Use { String run(Child child) { return Chooser.choose(child); } Object uncertain() { return Chooser.choose(missing); } Object numeric() { return Chooser.numeric(1); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let call = source.find("choose(child").unwrap() as u32;
        let run = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        assert_eq!(
            index.infer_expression_type(&run, call),
            Some(TypeRef {
                written: "String".to_owned(),
            })
        );
        assert_eq!(
            index.definition_at(file, call),
            Some(crate::semantic_db::DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("String choose").unwrap() as u32 + "String ".len() as u32,
            })
        );

        let uncertain = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "uncertain")
            .unwrap();
        let uncertain_call = source.find("choose(missing").unwrap() as u32;
        let hir = index.body_hir(&uncertain).unwrap();
        let positions = index
            .files
            .get(&uncertain.owner.file)
            .unwrap()
            .bodies
            .positions
            .get(&uncertain)
            .unwrap();
        let question = super::super::body_name_question_at(hir, positions, uncertain_call).unwrap();

        let BodyNameResolution::Members(candidates) = index.resolve_body_name(&uncertain, question)
        else {
            panic!("call should resolve to source member candidates");
        };
        assert_eq!(candidates.len(), 2);
        assert_eq!(index.definition_at(file, uncertain_call), None);

        let numeric = index
            .body_keys()
            .into_iter()
            .find(|body| {
                body.name == "numeric"
                    && body
                        .owner
                        .qualified_name
                        .last()
                        .is_some_and(|name| name == "use")
            })
            .unwrap();
        let numeric_call = source.find("numeric(1").unwrap() as u32;
        let hir = index.body_hir(&numeric).unwrap();
        let positions = index
            .files
            .get(&numeric.owner.file)
            .unwrap()
            .bodies
            .positions
            .get(&numeric)
            .unwrap();
        let question = super::super::body_name_question_at(hir, positions, numeric_call).unwrap();
        let BodyNameResolution::Members(candidates) = index.resolve_body_name(&numeric, question)
        else {
            panic!("numeric call should retain compatible overloads");
        };
        assert_eq!(candidates.len(), 2);
    }

    #[test]
    fn a_receiver_call_uses_the_declared_type_of_a_source_field() {
        let file = "/workspace/Fields.cls";
        let source = "class Factory { public String make() { return ''; } } class Use { public static Factory value = new Factory(); String run() { return value.make(); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        let call = source.find("value.make").unwrap() as u32;

        assert_eq!(
            index.infer_expression_type(&body, call),
            Some(TypeRef {
                written: "String".to_owned(),
            })
        );
    }

    #[test]
    fn collection_and_platform_arguments_select_the_matching_interface_overload() {
        let file = "/workspace/Overloads.cls";
        let source = "interface Unit { void registerNew(SObject value); void registerNew(List<SObject> values); } class Use { void run(Account account, Unit unit) { unit.registerNew(account); unit.registerNew(new List<SObject>{account}); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let platform_call = source.find("registerNew(account").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, platform_call),
            Some(crate::semantic_db::DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("registerNew(SObject").unwrap() as u32,
            })
        );

        let collection_call = source.find("registerNew(new").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, collection_call),
            Some(crate::semantic_db::DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("registerNew(List").unwrap() as u32,
            })
        );
    }

    #[test]
    fn workspace_arguments_remain_compatible_with_platform_overloads() {
        let file = "/workspace/Overloads.cls";
        let source = "class AccountWrapper {} class Chooser { public static void choose(Account value) {} public static void choose(String value) {} } class Use { void run(AccountWrapper value) { Chooser.choose(value); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let owner = index.resolve_type(file, None, "Chooser")[0].key.clone();
        let from = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap()
            .owner;

        let candidates = index.resolve_method_candidates(
            &owner,
            "choose",
            &[Some(TypeRef {
                written: "AccountWrapper".to_owned(),
            })],
            &from,
        );

        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].member.params[0].1.written, "Account");
    }

    #[test]
    fn nested_parentheses_preserve_a_postfix_argument_type() {
        let file = "/workspace/Parentheses.cls";
        let source = "class Value { String getValue() { return ''; } } class Chooser { public static void choose(String value) {} } class Use { void run(Value factory) { Chooser.choose(((factory.getValue()))); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);

        let call = source.find("choose(((factory").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, call),
            Some(crate::semantic_db::DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("choose(String").unwrap() as u32,
            })
        );
    }

    #[test]
    fn sobject_type_tokens_select_the_schema_overload() {
        let file = "/workspace/Metadata.cls";
        let source = "class Chooser { public static void choose(Schema.SObjectType value) {} public static void choose(String value) {} } class Use { void run() { Chooser.choose(Account.SObjectType); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        index.update_metadata_object(MetadataObject {
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: Vec::new(),
            child_relationships: Vec::new(),
        });

        let call = source.find("choose(Account").unwrap() as u32;
        assert_eq!(
            index.definition_at(file, call),
            Some(crate::semantic_db::DefinitionLocation {
                file: file.to_owned(),
                offset: source.find("choose(Schema").unwrap() as u32,
            })
        );
    }

    #[test]
    fn matching_overload_returns_preserve_a_fluent_receiver_type() {
        let file = "/workspace/Chains.cls";
        let source = "class Builder { public String choose(String value) { return ''; } public String choose(Integer value) { return ''; } } class Use { String run(Builder builder) { return builder.choose(missing); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "run")
            .unwrap();
        let owner = index.resolve_type(file, None, "Builder")[0].key.clone();
        assert_eq!(
            index
                .resolve_method_candidates(&owner, "choose", &[None], &body.owner,)
                .len(),
            2
        );

        assert_eq!(
            index.infer_expression_type(&body, source.find("choose(missing").unwrap() as u32),
            Some(TypeRef {
                written: "String".to_owned(),
            })
        );
    }

    #[test]
    fn platform_calls_propagate_conservative_return_types() {
        let file = "/workspace/Platform.cls";
        let source = "class Platform { Datetime now() { return System.now(); } String text() { return String.valueOf(1).trim(); } Date next() { return Date.today().addDays(1); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);

        for (method, spelling) in [
            ("now", "System.now"),
            ("text", "String.valueOf"),
            ("next", "Date.today"),
        ] {
            let body = index
                .body_keys()
                .into_iter()
                .find(|body| body.name.eq_ignore_ascii_case(method))
                .unwrap();
            assert_eq!(
                index.infer_expression_type(&body, source.find(spelling).unwrap() as u32),
                Some(TypeRef {
                    written: match method {
                        "now" => "Datetime",
                        "text" => "String",
                        _ => "Date",
                    }
                    .to_owned(),
                }),
                "{method} should retain its platform return type"
            );
        }
    }

    #[test]
    fn platform_context_and_encoding_calls_propagate_types() {
        let file = "/workspace/PlatformContext.cls";
        let source = "class PlatformContext { Boolean test() { return System.isRunningTest(); } Integer cpu() { return System.getCpuTime(); } String request() { return System.getRequestId(); } Blob decoded() { return EncodingUtil.base64Decode('x'); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);

        for (method, spelling, expected) in [
            ("test", "System.isRunningTest", "Boolean"),
            ("cpu", "System.getCpuTime", "Integer"),
            ("request", "System.getRequestId", "String"),
            ("decoded", "EncodingUtil.base64Decode", "Blob"),
        ] {
            let body = index
                .body_keys()
                .into_iter()
                .find(|body| body.name.eq_ignore_ascii_case(method))
                .unwrap();
            assert_eq!(
                index.infer_expression_type(&body, source.find(spelling).unwrap() as u32),
                Some(TypeRef {
                    written: expected.to_owned(),
                }),
                "{method} should retain its platform return type"
            );
        }
    }

    #[test]
    fn platform_conversion_and_string_calls_propagate_types() {
        let file = "/workspace/PlatformConversions.cls";
        let source = "class PlatformConversions { String integerText(Integer value) { return value.format(); } String longText(Long value) { return value.format(); } String doubleText(Double value) { return value.format(); } Integer decimalScale(Decimal value) { return value.scale(); } String shortId(Id value) { return value.to15(); } String escaped(String value) { return value.escapeHtml4(); } Integer character(String value) { return value.charAt(0); } Integer hour(Datetime value) { return value.hour(); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);

        for (method, spelling, expected) in [
            ("integerText", "value.format", "String"),
            ("longText", "value.format", "String"),
            ("doubleText", "value.format", "String"),
            ("decimalScale", "value.scale", "Integer"),
            ("shortId", "value.to15", "String"),
            ("escaped", "value.escapeHtml4", "String"),
            ("character", "value.charAt", "Integer"),
            ("hour", "value.hour", "Integer"),
        ] {
            let body = index
                .body_keys()
                .into_iter()
                .find(|body| body.name.eq_ignore_ascii_case(method))
                .unwrap();
            let method_source = source
                .find(&format!("{method}("))
                .and_then(|start| source[start..].find(spelling).map(|offset| start + offset))
                .unwrap();
            assert_eq!(
                index.infer_expression_type(&body, method_source as u32),
                Some(TypeRef {
                    written: expected.to_owned(),
                }),
                "{method} should retain its platform return type"
            );
        }
    }

    #[test]
    fn explicit_casts_preserve_qualified_source_type_names() {
        let file = "/workspace/Casts.cls";
        let source = "class Outer { interface Inner {} } class Casts { Outer.Inner cast(Object value) { return (Outer.Inner) value; } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "cast")
            .unwrap();

        assert_eq!(
            index.infer_expression_type(&body, source.find("(Outer.Inner)").unwrap() as u32),
            Some(TypeRef {
                written: "Outer.Inner".to_owned(),
            })
        );
    }

    #[test]
    fn constructed_expressions_preserve_qualified_source_type_names() {
        let file = "/workspace/Constructed.cls";
        let source = "class Outer { class Inner {} } class Constructed { Outer.Inner make() { return new Outer.Inner(); } }";
        let mut index = WorkspaceIndex::new(WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: "/workspace".to_owned(),
                ..ProjectSpec::default()
            }],
        });
        index.update_file(file, source);
        let body = index
            .body_keys()
            .into_iter()
            .find(|body| body.name == "make")
            .unwrap();

        assert_eq!(
            index.infer_expression_type(&body, source.find("new Outer.Inner").unwrap() as u32),
            Some(TypeRef {
                written: "Outer.Inner".to_owned(),
            })
        );
    }
}
