//! Position-free identities for declarations in the semantic engine.
//!
//! Positions belong in a separate source map: inserting text before a
//! declaration must not change the identity used by semantic dependencies.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::facts::{self, Facts};
use crate::syntax::tree::Tree;
use crate::syntax::{Utf16Map, parse_tree};

/// Identity of a type declaration within a source file.
///
/// `qualified_name` is ordered from the outermost type to the innermost type.
/// A rename or file move changes this key; moving text within the file does
/// not.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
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
    /// Original spelling of the declaration name.
    pub name: String,
    /// Declared result/field type, absent for constructors and enum values.
    pub value_type: Option<TypeRef>,
    /// Parameter names and types in declaration order.
    pub params: Vec<(String, TypeRef)>,
    /// Whether the parameters were recovered from an unfinished list, so are
    /// not the member's signature: see [`crate::facts::Member::incomplete`].
    pub incomplete: bool,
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
    /// Original spelling of the type name.
    pub name: String,
    /// Declaration category.
    pub kind: TypeKind,
    /// Supertype names as written, without resolution.
    pub super_types: Vec<TypeRef>,
    /// How many of `super_types` the `extends` clause named: see
    /// [`crate::facts::Type::extends_count`].
    pub extends_count: u32,
    /// Whether the `extends` clause of a class was cut off: see
    /// [`crate::facts::Type::incomplete_superclass`].
    pub incomplete_superclass: bool,
    /// Whether a list of interfaces was cut off: see
    /// [`crate::facts::Type::incomplete_interfaces`].
    pub incomplete_interfaces: bool,
    /// Modifiers as extracted by the facts reader.
    pub modifiers: Vec<String>,
    /// Annotation names and arguments in source order.
    pub annotations: Vec<(String, String)>,
    /// Members in source order.
    pub members: Vec<MemberItem>,
}

/// Declaration category in the semantic representation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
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
    /// UTF-16 ranges of the declarations by type identity.
    pub type_spans: HashMap<TypeKey, Span>,
    /// UTF-16 name offsets and ranges by member identity.
    pub members: HashMap<MemberKey, MemberPlace>,
    /// Source metadata needed to reproduce generated Apex declarations.
    pub exposed_members: HashMap<MemberKey, ExposedMember>,
    /// Types inside which the parser reported a syntax error, as
    /// [`crate::facts::Type::has_syntax_errors`] says: their members' ranges
    /// may not be where the text means them. A fact about the text read,
    /// so a change to it is a change of positions. A list, in source order:
    /// it is almost always empty, and an empty one takes the least room in
    /// every file's positions.
    pub unreadable: Vec<TypeKey>,
    /// Whether the parser reported a syntax error outside every type, as
    /// [`crate::facts::Facts::has_syntax_errors_outside_types`] says: code
    /// there belongs to no declaration.
    pub has_errors_outside_types: bool,
}

impl DeclarationPositions {
    /// Records where a type is, and whether it is unreadable.
    fn add_type(&mut self, key: &TypeKey, fact_type: &facts::Type) {
        self.types.insert(key.clone(), fact_type.offset);
        self.type_spans.insert(
            key.clone(),
            Span {
                start: fact_type.start,
                end: fact_type.end,
            },
        );
        if fact_type.has_syntax_errors {
            self.unreadable.push(key.clone());
        }
    }
}

/// Where a declaration is, in UTF-16 code units: from its first annotation,
/// modifier or keyword, its doc comment left out, to the end of its last
/// token, as [`crate::facts::Type::start`] and [`crate::facts::Type::end`]
/// say.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Span {
    /// Where the declaration starts.
    pub start: u32,
    /// End of its last token.
    pub end: u32,
}

/// Where a member is: its name's UTF-16 offset and its declaration's range,
/// as [`crate::facts::Member`] gives them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MemberPlace {
    /// Offset of the name.
    pub offset: u32,
    /// The declaration's range.
    pub span: Span,
}

impl MemberPlace {
    /// Where the facts say a member is.
    fn of(member: &facts::Member) -> Self {
        Self {
            offset: member.offset,
            span: Span {
                start: member.start,
                end: member.end,
            },
        }
    }
}

/// Source metadata for an `@AuraEnabled` member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExposedMember {
    /// Zero-based source line of the member name.
    pub line: u32,
    /// Zero-based UTF-16 column of the member name.
    pub column: u32,
    /// The preceding doc comment when it is a JSDoc-style block.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_text: Option<String>,
}

/// Position-free declarations and the separate source positions for one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoweredDeclarations {
    /// Semantic declarations, suitable for equality and invalidation checks.
    pub items: FileItems,
    /// Navigation offsets; changes here alone do not change `items`.
    pub positions: DeclarationPositions,
}

/// What tells one text of a file from another without keeping it: its length
/// and a hash of its bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TextFingerprint {
    len: usize,
    hash: u64,
}

impl TextFingerprint {
    /// The fingerprint of a text.
    #[must_use]
    pub fn of(text: &str) -> Self {
        use std::hash::Hasher;

        let mut hasher = rustc_hash::FxHasher::default();
        hasher.write(text.as_bytes());
        Self {
            len: text.len(),
            hash: hasher.finish(),
        }
    }
}

/// All per-file semantic inputs derived from one parse of the source.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoweredFile {
    /// Position-independent declarations and separate declaration positions.
    pub declarations: LoweredDeclarations,
    /// Every identifier of the file, lower case and unique.
    pub identifiers: Vec<String>,
    /// The text these were read from.
    pub text: TextFingerprint,
}

/// Lowers extracted Apex facts to position-free declaration items.
///
/// `file` must be the caller's normalized workspace-relative path. The facts
/// reader remains responsible for recovering declarations from incomplete
/// source; this lowering does not infer missing names or signatures.
#[must_use]
pub fn lower_declarations(file: &str, source: &Facts) -> LoweredDeclarations {
    lower_declarations_with_text(file, None, source)
}

/// Lowers declarations and keeps the source metadata needed by declaration
/// projections. The text is optional so the position-independent API remains
/// useful to callers that only need semantic identities.
#[must_use]
pub fn lower_declarations_with_text(
    file: &str,
    text: Option<(&str, &Utf16Map)>,
    source: &Facts,
) -> LoweredDeclarations {
    let mut lowered = LoweredDeclarations::default();
    lowered.positions.has_errors_outside_types = source.has_syntax_errors_outside_types;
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
                    .insert(member_key.clone(), MemberPlace::of(member));
                if let Some((text, utf16)) = text
                    && member
                        .annotations
                        .iter()
                        .any(|annotation| annotation.name.eq_ignore_ascii_case("auraenabled"))
                {
                    lowered.positions.exposed_members.insert(
                        member_key.clone(),
                        exposed_member(text, utf16, member.offset, member.doc),
                    );
                }
                MemberItem {
                    key: member_key,
                    name: member.name.clone(),
                    value_type: (!member.type_name.is_empty()).then(|| TypeRef {
                        written: member.type_name.clone(),
                    }),
                    params: member
                        .params
                        .iter()
                        .map(|param| {
                            (
                                param.name.clone(),
                                TypeRef {
                                    written: param.type_name.clone(),
                                },
                            )
                        })
                        .collect(),
                    incomplete: member.incomplete,
                    modifiers: member.modifiers.clone(),
                    annotations: member
                        .annotations
                        .iter()
                        .map(|annotation| (annotation.name.clone(), annotation.args.clone()))
                        .collect(),
                }
            })
            .collect();

        lowered.positions.add_type(&key, fact_type);
        lowered.items.types.push(TypeItem {
            key,
            name: fact_type.name.clone(),
            kind: type_kind(fact_type.kind),
            super_types: fact_type
                .super_types
                .iter()
                .map(|written| TypeRef {
                    written: written.clone(),
                })
                .collect(),
            extends_count: fact_type.extends_count,
            incomplete_superclass: fact_type.incomplete_superclass,
            incomplete_interfaces: fact_type.incomplete_interfaces,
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

fn exposed_member(
    text: &str,
    utf16: &Utf16Map,
    offset: u32,
    doc: Option<(u32, u32)>,
) -> ExposedMember {
    let byte_offset = usize::try_from(utf16.to_byte(offset)).unwrap_or(text.len());
    let line_start = text[..byte_offset].rfind('\n').map_or(0, |index| index + 1);
    let line = text[..byte_offset]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count() as u32;
    let column = offset - utf16.to_utf16(line_start as u32);
    let doc_text = doc.and_then(|(start, end)| {
        let start = usize::try_from(utf16.to_byte(start)).ok()?;
        let end = usize::try_from(utf16.to_byte(end)).ok()?;
        let comment = text.get(start..end)?;
        comment.starts_with("/**").then(|| comment.to_owned())
    });
    ExposedMember {
        line,
        column,
        doc_text,
    }
}

/// Reads what a file declares and mentions.
#[must_use]
pub fn lower_file(file: &str, text: &str) -> LoweredFile {
    lower_file_from_tree(file, text, &parse_tree(text), &Utf16Map::new(text))
}

/// Like [`lower_file`], from an already parsed syntax tree.
#[must_use]
pub fn lower_file_from_tree(file: &str, text: &str, tree: &Tree, utf16: &Utf16Map) -> LoweredFile {
    let source = facts::extract_from(text, tree, utf16);
    let (declarations, text) = lower_text_facts(file, text, utf16, &source);
    LoweredFile {
        declarations,
        identifiers: source.identifiers,
        text,
    }
}

/// What [`lower_file_from_tree`] reads besides the identifiers, from facts
/// already read from `text`: its declarations and the text's fingerprint.
#[must_use]
pub fn lower_text_facts(
    file: &str,
    text: &str,
    utf16: &Utf16Map,
    source: &Facts,
) -> (LoweredDeclarations, TextFingerprint) {
    (
        lower_declarations_with_text(file, Some((text, utf16)), source),
        TextFingerprint::of(text),
    )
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
    use super::{MemberKey, MemberKind, TypeKey, lower_declarations};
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
    fn declarations_preserve_original_type_member_and_parameter_spellings() {
        let lowered = lower("class OrderBook { void Save(Integer itemCount) {} }");
        let item = &lowered.items.types[0];
        let member = &item.members[0];

        assert_eq!(item.name, "OrderBook");
        assert_eq!(member.name, "Save");
        assert_eq!(member.key.name, "save");
        assert_eq!(member.params[0].0, "itemCount");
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
}
