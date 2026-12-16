//! Position-free identities for declarations in the semantic engine.
//!
//! Positions belong in a separate source map: inserting text before a
//! declaration must not change the identity used by semantic dependencies.

use std::collections::HashMap;

use crate::facts::{self, Facts};
use crate::syntax::kinds::SyntaxKind::{
    self, BLOCK, CONSTRUCTOR_DECL, IDENT, METHOD_DECL, R_BRACE,
};
use crate::syntax::tree::{NodeId, Tree};
use crate::syntax::{Utf16Map, parse_tree};

/// Identity of a type declaration within a source file.
///
/// `qualified_name` is ordered from the outermost type to the innermost type.
/// A rename or file move changes this key; moving text within the file does
/// not.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypeKey {
    /// Normalized project-relative source path.
    pub file: String,
    /// Type name path, including enclosing types.
    pub qualified_name: Vec<String>,
}

impl TypeKey {
    /// Creates a type identity without source-position information.
    #[must_use]
    pub fn new(file: impl Into<String>, qualified_name: Vec<String>) -> Self {
        Self {
            file: file.into(),
            qualified_name,
        }
    }
}

/// The declaration category distinguishes same-named members of unlike kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum MemberKind {
    /// A method declaration.
    Method,
    /// A constructor declaration.
    Constructor,
    /// A field declaration.
    Field,
    /// A property declaration.
    Property,
    /// An enum value.
    EnumValue,
}

/// Identity of a member within its owning type.
///
/// `ordinal` disambiguates declarations with the same kind and name, such as
/// overloads. Inserting an earlier same-name member can therefore change later
/// ordinals.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MemberKey {
    /// Owning type identity.
    pub owner: TypeKey,
    /// Declaration category.
    pub kind: MemberKind,
    /// Name as represented by the semantic layer.
    pub name: String,
    /// Zero-based ordinal among members with this owner, kind and name.
    pub ordinal: u32,
}

/// A source-level type name as written in a declaration signature.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypeRef {
    /// The parser's extracted spelling, without attempting name resolution.
    pub written: String,
}

/// Position-free member signature and declaration attributes.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MemberItem {
    /// Stable identity within the file.
    pub key: MemberKey,
    /// Declared result/field type, absent for constructors and enum values.
    pub value_type: Option<TypeRef>,
    /// Parameter names and types in declaration order.
    pub params: Vec<(String, TypeRef)>,
    /// Modifiers as extracted by the facts reader.
    pub modifiers: Vec<String>,
    /// Annotation names and arguments in source order.
    pub annotations: Vec<(String, String)>,
}

/// Position-free declaration signature of one type.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypeItem {
    /// Stable identity within the workspace.
    pub key: TypeKey,
    /// Declaration category.
    pub kind: TypeKind,
    /// Supertype names as written, without resolution.
    pub super_types: Vec<TypeRef>,
    /// Modifiers as extracted by the facts reader.
    pub modifiers: Vec<String>,
    /// Annotation names and arguments in source order.
    pub annotations: Vec<(String, String)>,
    /// Members in source order.
    pub members: Vec<MemberItem>,
}

/// Declaration category in the semantic representation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TypeKind {
    /// A class.
    Class,
    /// An interface.
    Interface,
    /// An enum.
    Enum,
    /// An Apex trigger.
    Trigger,
}

/// Position-free declarations of one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileItems {
    /// Types in source order, outer types before their inner types.
    pub types: Vec<TypeItem>,
}

/// Source positions for declaration identities, deliberately outside items.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeclarationPositions {
    /// UTF-16 name offsets by type identity.
    pub types: HashMap<TypeKey, u32>,
    /// UTF-16 name offsets by member identity.
    pub members: HashMap<MemberKey, u32>,
}

/// Position-free declarations and the separate source positions for one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoweredDeclarations {
    /// Semantic declarations, suitable for equality and invalidation checks.
    pub items: FileItems,
    /// Navigation offsets; changes here alone do not change `items`.
    pub positions: DeclarationPositions,
}

/// Identity of an executable declaration body.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BodyKey {
    /// The declaration whose body is represented.
    pub member: MemberKey,
}

/// One non-trivia token in a body, with no source location.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BodyToken {
    /// Syntax category, preserving distinctions such as identifiers and literals.
    pub kind: SyntaxKind,
    /// Token spelling; Apex identifiers are normalized case-insensitively.
    pub text: String,
}

/// Position-free lexical body representation.
///
/// This is intentionally an intermediate representation, not a resolver: it
/// preserves the parsed token sequence without offsets and does not assign
/// meaning to names yet.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BodyHir {
    /// Non-trivia body tokens in source order.
    pub tokens: Vec<BodyToken>,
}

/// Source positions corresponding to one body's HIR token sequence.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BodyPositions {
    /// UTF-16 token start offsets, in the same order as `BodyHir::tokens`.
    pub token_offsets: Vec<u32>,
}

/// Position-independent bodies and their separate position tables.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoweredBodies {
    /// One HIR for each method or constructor with a parsed body.
    pub bodies: HashMap<BodyKey, BodyHir>,
    /// Token offsets by body identity.
    pub positions: HashMap<BodyKey, BodyPositions>,
}

/// All per-file semantic inputs derived from one parse of the source.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoweredFile {
    /// Position-independent declarations and separate declaration positions.
    pub declarations: LoweredDeclarations,
    /// Position-independent bodies and separate body positions.
    pub bodies: LoweredBodies,
}

/// Lowers extracted Apex facts to position-free declaration items.
///
/// `file` must be the caller's normalized workspace-relative path. The facts
/// reader remains responsible for recovering declarations from incomplete
/// source; this lowering does not infer missing names or signatures.
#[must_use]
pub fn lower_declarations(file: &str, source: &Facts) -> LoweredDeclarations {
    let mut lowered = LoweredDeclarations::default();
    let mut paths_by_name: HashMap<String, Vec<String>> = HashMap::new();

    for fact_type in &source.types {
        let mut path = fact_type
            .outer
            .as_deref()
            .and_then(|outer| paths_by_name.get(&outer.to_ascii_lowercase()))
            .cloned()
            .unwrap_or_default();
        path.push(fact_type.name.to_ascii_lowercase());
        let key = TypeKey::new(file, path.clone());
        paths_by_name.insert(fact_type.name.to_ascii_lowercase(), path);

        let mut ordinals: HashMap<(MemberKind, String), u32> = HashMap::new();
        let members = fact_type
            .members
            .iter()
            .map(|member| {
                let kind = member_kind(member.kind);
                let name = member.name.to_ascii_lowercase();
                let ordinal = ordinals.entry((kind, name.clone())).or_default();
                let member_key = MemberKey::new(key.clone(), kind, name, *ordinal);
                *ordinal += 1;

                lowered
                    .positions
                    .members
                    .insert(member_key.clone(), member.offset);

                MemberItem {
                    key: member_key,
                    value_type: (!member.type_name.is_empty()).then(|| TypeRef {
                        written: member.type_name.clone(),
                    }),
                    params: member
                        .params
                        .iter()
                        .map(|param| {
                            (
                                param.name.to_ascii_lowercase(),
                                TypeRef {
                                    written: param.type_name.clone(),
                                },
                            )
                        })
                        .collect(),
                    modifiers: member.modifiers.clone(),
                    annotations: member
                        .annotations
                        .iter()
                        .map(|annotation| (annotation.name.clone(), annotation.args.clone()))
                        .collect(),
                }
            })
            .collect();

        lowered
            .positions
            .types
            .insert(key.clone(), fact_type.offset);
        lowered.items.types.push(TypeItem {
            key,
            kind: type_kind(fact_type.kind),
            super_types: fact_type
                .super_types
                .iter()
                .map(|written| TypeRef {
                    written: written.clone(),
                })
                .collect(),
            modifiers: fact_type.modifiers.clone(),
            annotations: fact_type
                .annotations
                .iter()
                .map(|annotation| (annotation.name.clone(), annotation.args.clone()))
                .collect(),
            members,
        });
    }

    lowered
}

/// Lowers method and constructor bodies from the tolerant Apex syntax tree.
///
/// Trivia and positions are excluded from HIR equality. Bodies without a
/// complete parsed block are omitted rather than guessed. Member ordinals use
/// the same source-order rule as [`lower_declarations`].
#[must_use]
pub fn lower_bodies(file: &str, text: &str) -> LoweredBodies {
    lower_file(file, text).bodies
}

/// Parses a file once and lowers both its declarations and executable bodies.
#[must_use]
pub fn lower_file(file: &str, text: &str) -> LoweredFile {
    let tree = parse_tree(text);
    let utf16 = Utf16Map::new(text);
    let source = facts::extract_from(text, &tree, &utf16);
    let declarations = lower_declarations(file, &source);
    let bodies = lower_bodies_from(text, &tree, &utf16, &source, &declarations);
    LoweredFile {
        declarations,
        bodies,
    }
}

fn lower_bodies_from(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    source: &Facts,
    declarations: &LoweredDeclarations,
) -> LoweredBodies {
    let mut lowered = LoweredBodies::default();

    for (type_index, ty) in source.types.iter().enumerate() {
        let owner = declarations
            .items
            .types
            .get(type_index)
            .map(|item| item.key.clone());
        let Some(owner) = owner else {
            continue;
        };

        for member in &ty.members {
            if !matches!(
                member.kind,
                facts::MemberKind::Method | facts::MemberKind::Constructor
            ) {
                continue;
            }
            let member_key = declarations
                .items
                .types
                .iter()
                .find(|item| item.key == owner)
                .and_then(|item| {
                    item.members
                        .iter()
                        .find(|item| {
                            item.key.name.eq_ignore_ascii_case(&member.name)
                                && declarations.positions.members.get(&item.key)
                                    == Some(&member.offset)
                        })
                        .map(|item| item.key.clone())
                });
            let Some(member_key) = member_key else {
                continue;
            };
            let Some(body_node) = declaration_body(tree, utf16, member.offset) else {
                continue;
            };
            let (start, end) = tree.node_range(body_node);
            if end <= start
                || tree
                    .token_at(end - 1)
                    .is_none_or(|last| tree.tok_kind[last as usize] != R_BRACE)
            {
                continue;
            }
            let mut tokens = Vec::new();
            let mut token_offsets = Vec::new();
            let Some(mut token) = tree.token_at(start) else {
                continue;
            };
            while (token as usize) < tree.token_count() {
                let (token_start, token_end) = tree.tok_range(token);
                if token_start >= end {
                    break;
                }
                let kind = tree.tok_kind[token as usize];
                if !kind.is_trivia() {
                    let spelling = &text[token_start as usize..token_end as usize];
                    tokens.push(BodyToken {
                        kind,
                        text: if kind == IDENT {
                            spelling.to_ascii_lowercase()
                        } else {
                            spelling.to_owned()
                        },
                    });
                    token_offsets.push(utf16.to_utf16(token_start));
                }
                token += 1;
            }
            let key = BodyKey { member: member_key };
            lowered.bodies.insert(key.clone(), BodyHir { tokens });
            lowered
                .positions
                .insert(key, BodyPositions { token_offsets });
        }
    }

    lowered
}

/// Finds the complete block belonging to the declaration at a UTF-16 name offset.
fn declaration_body(tree: &Tree, utf16: &Utf16Map, offset: u32) -> Option<NodeId> {
    for node in 0..tree.node_count() as NodeId {
        if !matches!(
            tree.node_kind[node as usize],
            METHOD_DECL | CONSTRUCTOR_DECL
        ) {
            continue;
        }
        let (start, end) = tree.node_range(node);
        for token in tree.direct_tokens(node) {
            if tree.tok_kind[token as usize] != IDENT {
                continue;
            }
            let (token_start, token_end) = tree.tok_range(token);
            if utf16.to_utf16(token_start) == offset && token_end <= end && token_start >= start {
                return first_block(tree, node);
            }
        }
    }
    None
}

fn first_block(tree: &Tree, node: NodeId) -> Option<NodeId> {
    for child in tree.children(node) {
        if tree.node_kind[child as usize] == BLOCK {
            return Some(child);
        }
        if let Some(block) = first_block(tree, child) {
            return Some(block);
        }
    }
    None
}

/// Body keys whose HIR was added, removed or changed between two fresh lowers.
#[must_use]
pub fn changed_bodies(before: &LoweredBodies, after: &LoweredBodies) -> Vec<BodyKey> {
    let mut changed = Vec::new();
    for (key, body) in &before.bodies {
        if after.bodies.get(key) != Some(body) {
            changed.push(key.clone());
        }
    }
    for key in after.bodies.keys() {
        if !before.bodies.contains_key(key) {
            changed.push(key.clone());
        }
    }
    changed.sort_by(|left, right| {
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
    changed
}

fn type_kind(kind: facts::TypeKind) -> TypeKind {
    match kind {
        facts::TypeKind::Class => TypeKind::Class,
        facts::TypeKind::Interface => TypeKind::Interface,
        facts::TypeKind::Enum => TypeKind::Enum,
        facts::TypeKind::Trigger => TypeKind::Trigger,
    }
}

fn member_kind(kind: facts::MemberKind) -> MemberKind {
    match kind {
        facts::MemberKind::Method => MemberKind::Method,
        facts::MemberKind::Constructor => MemberKind::Constructor,
        facts::MemberKind::Field => MemberKind::Field,
        facts::MemberKind::Property => MemberKind::Property,
        facts::MemberKind::EnumValue => MemberKind::EnumValue,
    }
}

impl MemberKey {
    /// Creates a member identity without source-position information.
    #[must_use]
    pub fn new(owner: TypeKey, kind: MemberKind, name: impl Into<String>, ordinal: u32) -> Self {
        Self {
            owner,
            kind,
            name: name.into(),
            ordinal,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        MemberKey, MemberKind, TypeKey, changed_bodies, lower_bodies, lower_declarations,
        lower_file,
    };
    use crate::facts;

    #[test]
    fn type_identity_does_not_depend_on_source_position() {
        let before_move = TypeKey::new("classes/Order.cls", vec!["Order".into()]);
        let after_move = TypeKey::new("classes/Order.cls", vec!["Order".into()]);

        assert_eq!(before_move, after_move);
    }

    #[test]
    fn member_identity_includes_owner_kind_name_and_overload_ordinal() {
        let owner = TypeKey::new("classes/Order.cls", vec!["Order".into()]);
        let first = MemberKey::new(owner.clone(), MemberKind::Method, "save", 0);
        let second = MemberKey::new(owner.clone(), MemberKind::Method, "save", 1);
        let field = MemberKey::new(owner, MemberKind::Field, "save", 0);

        assert_ne!(first, second);
        assert_ne!(first, field);
    }

    fn lower(text: &str) -> super::LoweredDeclarations {
        lower_declarations("classes/Order.cls", &facts::extract(text))
    }

    #[test]
    fn whitespace_and_declaration_movement_change_positions_not_identity() {
        let compact = lower("class Order { void save() {} }");
        let moved = lower("\n\nclass Order {\n  void save() {}\n}");

        assert_eq!(compact.items, moved.items);
        assert_ne!(compact.positions, moved.positions);
    }

    #[test]
    fn overload_insert_remove_and_reorder_use_source_order_ordinals() {
        let one = lower("class Order { void save() {} }");
        let two = lower("class Order { void save() {} void save(String s) {} }");
        let reordered = lower("class Order { void save(String s) {} void save() {} }");
        let removed = lower("class Order { void save(String s) {} }");

        let first = &two.items.types[0].members[0].key;
        let second = &two.items.types[0].members[1].key;
        assert_eq!(first.ordinal, 0);
        assert_eq!(second.ordinal, 1);
        assert_eq!(
            two.items.types[0].members[0].key,
            reordered.items.types[0].members[0].key
        );
        assert_ne!(two.items, reordered.items);
        assert_eq!(removed.items.types[0].members[0].key.ordinal, 0);
        assert_eq!(one.items.types[0].members[0].key.ordinal, 0);
    }

    #[test]
    fn renames_change_identity_but_incomplete_edits_do_not_panic() {
        let original = lower("class Order { void save() {} }");
        let renamed = lower("class Purchase { void save() {} }");
        let member_renamed = lower("class Order { void store() {} }");
        let incomplete = lower("class Order { void save(String value");

        assert_ne!(original.items, renamed.items);
        assert_ne!(
            original.items.types[0].members[0].key,
            member_renamed.items.types[0].members[0].key
        );
        assert_eq!(incomplete.items.types.len(), 1);
        assert_eq!(incomplete.items.types[0].members.len(), 1);
    }

    #[test]
    fn body_hir_is_position_independent_and_ignores_trivia() {
        let compact = lower_bodies(
            "classes/Order.cls",
            "class Order { void save() { run(); } }",
        );
        let moved = lower_bodies(
            "classes/Order.cls",
            "\nclass Order {\n  void save() {\n    run ( ) ; // comment\n  }\n}",
        );

        assert_eq!(compact.bodies, moved.bodies);
        assert_ne!(compact.positions, moved.positions);
        assert_eq!(changed_bodies(&compact, &moved), Vec::new());
    }

    #[test]
    fn file_lowering_returns_declarations_and_bodies_together() {
        let lowered = lower_file(
            "classes/Order.cls",
            "class Order { void save() { run(); } }",
        );

        assert_eq!(lowered.declarations.items.types.len(), 1);
        assert_eq!(lowered.declarations.items.types[0].members.len(), 1);
        assert_eq!(lowered.bodies.bodies.len(), 1);
    }

    #[test]
    fn body_changes_and_overload_edits_are_reported_by_identity() {
        let original = lower_bodies(
            "classes/Order.cls",
            "class Order { void save() { first(); } void save(String s) { second(); } void keep() { same(); } }",
        );
        let inserted = lower_bodies(
            "classes/Order.cls",
            "class Order { void save(Integer n) { added(); } void save() { first(); } void save(String s) { second(); } void keep() { same(); } }",
        );
        let reordered = lower_bodies(
            "classes/Order.cls",
            "class Order { void save(String s) { second(); } void save() { first(); } void keep() { same(); } }",
        );
        let removed = lower_bodies(
            "classes/Order.cls",
            "class Order { void save() { first(); } void keep() { same(); } }",
        );

        assert_eq!(changed_bodies(&original, &inserted).len(), 3);
        assert_eq!(changed_bodies(&original, &reordered).len(), 2);
        assert_eq!(changed_bodies(&original, &removed).len(), 1);

        let edited = lower_bodies(
            "classes/Order.cls",
            "class Order { void save() { changed(); } void save(String s) { second(); } void keep() { same(); } }",
        );
        let changed = changed_bodies(&original, &edited);
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].member.name, "save");
    }

    #[test]
    fn incomplete_body_edit_removes_uncertain_body_instead_of_inventing_one() {
        let complete = lower_bodies(
            "classes/Order.cls",
            "class Order { void save() { run(); } }",
        );
        let incomplete = lower_bodies("classes/Order.cls", "class Order { void save() { run(");

        assert!(incomplete.bodies.is_empty());
        assert_eq!(changed_bodies(&complete, &incomplete).len(), 1);
    }
}
