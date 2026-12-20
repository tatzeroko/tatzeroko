//! Position-free identities for declarations in the semantic engine.
//!
//! Positions belong in a separate source map: inserting text before a
//! declaration must not change the identity used by semantic dependencies.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use crate::facts::{self, Facts};
use crate::syntax::incremental::SyntaxDelta;
use crate::syntax::kinds::SyntaxKind::{
    self, ACCESSOR, BLOCK, CATCH_CLAUSE, CLASS_DECL, CONSTRUCTOR_DECL, DECLARATOR, ENUM_DECL,
    FIELD_DECL, FIELD_EXPR, FOR_EACH_STMT, FOR_STMT, IDENT, INITIALIZER, INTERFACE_DECL,
    METHOD_DECL, NAME_REF, PARAM, PARAM_LIST, PROPERTY_DECL, R_BRACE, TRIGGER_DECL, TYPE_REF,
    WHEN_CLAUSE,
};
use crate::syntax::tree::{NodeId, Tree};
use crate::syntax::{Utf16Map, parse_tree};

/// Identity of a type declaration within a source file.
///
/// `qualified_name` is ordered from the outermost type to the innermost type.
/// A rename or file move changes this key; moving text within the file does
/// not.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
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
    /// Source metadata needed to reproduce generated Apex declarations.
    pub exposed_members: HashMap<MemberKey, ExposedMember>,
    /// Source ranges of type references in declaration signatures.
    pub type_references: Vec<TypeReferencePosition>,
}

/// Source metadata for an `@AuraEnabled` member.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExposedMember {
    /// Zero-based source line of the member name.
    pub line: u32,
    /// Zero-based UTF-16 column of the member name.
    pub column: u32,
    /// The preceding doc comment when it is a JSDoc-style block.
    pub doc_text: Option<String>,
}

/// One declaration-signature type reference and its enclosing source type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypeReferencePosition {
    /// Inclusive UTF-16 start of the reference's syntax range.
    pub start: u32,
    /// Exclusive UTF-16 end of the reference's syntax range.
    pub end: u32,
    /// Type spelling without trivia.
    pub written: String,
    /// Type whose declaration contains the reference.
    pub owner: TypeKey,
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
    /// Type that owns the body.
    pub owner: TypeKey,
    /// Executable construct.
    pub kind: BodyKind,
    /// Normalized member/property name; empty for initializers and triggers.
    pub name: String,
    /// Zero-based ordinal for repeated bodies with the same kind and name.
    pub ordinal: u32,
}

/// Kind of executable body represented by the HIR.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum BodyKind {
    /// A method implementation.
    Method,
    /// A constructor implementation.
    Constructor,
    /// A property getter block.
    Getter,
    /// A property setter block.
    Setter,
    /// A class initialization block.
    Initializer,
    /// A trigger event block.
    Trigger,
}

/// One non-trivia token in a body, with no source location.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BodyToken {
    /// Syntax category, preserving distinctions such as identifiers and literals.
    pub kind: SyntaxKind,
    /// Index of the interned spelling in [`BodyHir::symbols`].
    pub text: BodySymbolId,
}

/// Body-local spelling identity, shared by tokens, name uses and locals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BodySymbolId(u32);

/// Position-free lexical body representation.
///
/// This is intentionally an intermediate representation, not a resolver: it
/// preserves the parsed token sequence without offsets and does not assign
/// meaning to names yet.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BodyHir {
    /// Non-trivia body tokens in source order.
    pub tokens: Vec<BodyToken>,
    /// Expression nodes in source preorder; parent links preserve nesting.
    pub expressions: Vec<BodyExpression>,
    /// Statement/control nodes in source preorder; parent links preserve nesting.
    pub statements: Vec<BodyStatement>,
    /// Unique token/name spellings packed into one owned UTF-8 string.
    pub symbols: String,
    /// UTF-8 byte ranges into `symbols`, indexed by [`BodySymbolId`].
    pub symbol_ranges: Vec<(u32, u32)>,
    /// Lexical scopes in preorder; scope zero is the body root.
    pub scopes: Vec<BodyScope>,
    /// Name questions in source order, addressed by [`BodyOperation::ReadName`].
    pub names: Vec<BodyNameUse>,
    /// Ordered lexical operations over the scopes and name questions.
    pub operations: Vec<BodyOperation>,
}

/// One structured expression node lowered from the tolerant syntax tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BodyExpression {
    /// Original expression syntax category.
    pub kind: SyntaxKind,
    /// Parent expression index, absent for the expression root.
    pub parent: Option<u32>,
}

/// One structured statement or block node from the syntax tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BodyStatement {
    /// Original statement syntax category.
    pub kind: SyntaxKind,
    /// Parent statement index, absent for a top-level body statement.
    pub parent: Option<u32>,
}

impl BodyHir {
    /// Text for a body-local interned symbol.
    #[must_use]
    pub fn symbol_text(&self, symbol: BodySymbolId) -> Option<&str> {
        let &(start, end) = self.symbol_ranges.get(symbol.0 as usize)?;
        self.symbols.get(start as usize..end as usize)
    }
}

/// One lexical scope in a body.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct BodyScope {
    /// Parent scope; absent only for the body root.
    pub parent: Option<u32>,
    /// Locals declared directly in this scope.
    pub locals: Vec<BodyLocal>,
}

/// A local binding established by a declaration node.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BodyLocal {
    /// Case-normalized local name.
    pub name: BodySymbolId,
    /// Declared type spelling when the syntax establishes one.
    pub value_type: Option<BodySymbolId>,
    /// The scope that owns the binding.
    pub scope: u32,
    /// Whether this is a parameter or a body-local declaration.
    pub kind: BodyLocalKind,
    /// Operation index at which the binding becomes visible.
    pub order: u32,
}

/// Source of a lexical local binding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BodyLocalKind {
    /// Method or constructor parameter.
    Parameter,
    /// Local variable declaration.
    Variable,
}

/// A name lookup question in the body.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BodyNameUse {
    /// Case-normalized name.
    pub name: BodySymbolId,
    /// Whether this is an unqualified value or an explicit receiver member.
    pub kind: BodyNameUseKind,
    /// Lexical scope in which the name is used.
    pub scope: u32,
    /// Operation index at which the name is read.
    pub order: u32,
}

/// Syntactic role of a name question.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BodyNameUseKind {
    /// Unqualified local, member, or type name.
    Value,
    /// Name after a receiver dot.
    Member,
}

/// Ordered semantic event in a body HIR.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BodyOperation {
    /// Enter a child lexical scope.
    EnterScope(u32),
    /// Leave the specified lexical scope.
    LeaveScope(u32),
    /// Declare a local by index in [`BodyScope::locals`].
    DeclareLocal(u32),
    /// Ask about a name by index in [`BodyHir::names`].
    ReadName(u32),
}

/// Source positions corresponding to one body's HIR token sequence.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BodyPositions {
    /// UTF-16 half-open range of the lowered region.
    pub range: (u32, u32),
    /// UTF-16 token start offsets, in the same order as `BodyHir::tokens`.
    pub token_offsets: Vec<u32>,
    /// UTF-16 half-open ranges parallel to `BodyHir::expressions`.
    pub expression_ranges: Vec<(u32, u32)>,
    /// UTF-16 half-open ranges parallel to `BodyHir::statements`.
    pub statement_ranges: Vec<(u32, u32)>,
    /// UTF-16 name-use offsets, parallel to `BodyHir::names`.
    pub name_offsets: Vec<u32>,
    /// UTF-16 local declaration offsets in scope-preorder operation order.
    pub local_offsets: Vec<u32>,
}

/// Position-independent bodies and their separate position tables.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoweredBodies {
    /// One HIR for each method or constructor with a parsed body.
    pub bodies: HashMap<BodyKey, Arc<BodyHir>>,
    /// Token offsets by body identity.
    pub positions: HashMap<BodyKey, BodyPositions>,
    /// Body identities ordered by their source range start.
    pub body_starts: BTreeMap<u32, BodyKey>,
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
    lower_declarations_with_text(file, None, source)
}

/// Lowers declarations and keeps the source metadata needed by declaration
/// projections. The text is optional so the position-independent API remains
/// useful to callers that only need semantic identities.
#[must_use]
pub fn lower_declarations_with_text(
    file: &str,
    text: Option<&str>,
    source: &Facts,
) -> LoweredDeclarations {
    let mut lowered = LoweredDeclarations::default();
    let mut paths_by_name: HashMap<String, Vec<String>> = HashMap::new();
    let utf16 = text.map(Utf16Map::new);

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
                if let (Some(text), Some(utf16)) = (text, utf16.as_ref())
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
            name: fact_type.name.clone(),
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
    lower_file_with_facts(file, text).1
}

/// Parses and lowers a file, returning the parser facts separately for a host
/// index that can consume them without retaining a second facts representation.
#[must_use]
pub fn lower_file_with_facts(file: &str, text: &str) -> (Facts, LoweredFile) {
    let tree = parse_tree(text);
    let utf16 = Utf16Map::new(text);
    let (source, declarations) = lower_declarations_from_tree(file, text, &tree, &utf16);
    let bodies = lower_bodies_from(text, &tree, &utf16, &source, &declarations);
    (
        source,
        LoweredFile {
            declarations,
            bodies,
        },
    )
}

/// Extracts facts and declarations from an already updated syntax tree.
#[must_use]
pub fn lower_declarations_from_tree(
    file: &str,
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
) -> (Facts, LoweredDeclarations) {
    let source = facts::extract_from(text, tree, utf16);
    let mut declarations = lower_declarations_with_text(file, Some(text), &source);
    declaration_type_references(text, tree, utf16, &source, &mut declarations);
    (source, declarations)
}

/// Rebases declaration navigation positions across a body-local syntax delta.
///
/// Declaration identities and signature text are unchanged when the parser
/// proves that the reparsed region is inside a body. Positions that overlap
/// the region are rejected so callers can fall back to full declaration
/// lowering.
pub(crate) fn rebase_declaration_positions(
    text: &str,
    utf16: &Utf16Map,
    previous: &DeclarationPositions,
    delta: SyntaxDelta,
) -> Option<DeclarationPositions> {
    let old = delta.old_utf16_range;
    let shift = i64::from(delta.new_utf16_range.1)
        - i64::from(delta.new_utf16_range.0)
        - (i64::from(old.1) - i64::from(old.0));
    let rebase = |position: u32| {
        if position < old.0 {
            Some(position)
        } else if position >= old.1 {
            u32::try_from(i64::from(position) + shift).ok()
        } else {
            None
        }
    };

    let mut positions = previous.clone();
    for offset in positions
        .types
        .values_mut()
        .chain(positions.members.values_mut())
    {
        *offset = rebase(*offset)?;
    }
    for reference in &mut positions.type_references {
        if reference.start < old.1 && reference.end > old.0 {
            return None;
        }
        reference.start = rebase(reference.start)?;
        reference.end = rebase(reference.end)?;
    }
    for (key, exposed) in &mut positions.exposed_members {
        let offset = *positions.members.get(key)?;
        let (line, column) = line_column(text, utf16, offset)?;
        exposed.line = line;
        exposed.column = column;
    }
    Some(positions)
}

fn line_column(text: &str, utf16: &Utf16Map, offset: u32) -> Option<(u32, u32)> {
    let byte_offset = usize::try_from(utf16.to_byte(offset)).ok()?;
    let prefix = text.get(..byte_offset)?;
    let line_start = prefix.rfind('\n').map_or(0, |index| index + 1);
    let line = prefix.bytes().filter(|byte| *byte == b'\n').count() as u32;
    let column = offset - utf16.to_utf16(line_start as u32);
    Some((line, column))
}

fn declaration_type_references(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    source: &Facts,
    declarations: &mut LoweredDeclarations,
) {
    for node in 0..tree.node_count() as u32 {
        if tree.node_kind[node as usize] != TYPE_REF || has_block_ancestor(tree, node) {
            continue;
        }
        let (byte_start, byte_end) = tree.node_range(node);
        let start = utf16.to_utf16(byte_start);
        let end = utf16.to_utf16(byte_end);
        let Some((type_index, _)) = source
            .types
            .iter()
            .enumerate()
            .filter(|(_, ty)| ty.offset <= start && end <= ty.end)
            .min_by_key(|(_, ty)| ty.end.saturating_sub(ty.offset))
        else {
            continue;
        };
        let Some(owner) = declarations.items.types.get(type_index) else {
            continue;
        };
        let mut written = String::new();
        for token in tree.node_first_tok[node as usize]..tree.node_tok_end[node as usize] {
            if !tree.tok_kind[token as usize].is_trivia() {
                let (token_start, token_end) = tree.tok_range(token);
                written.push_str(&text[token_start as usize..token_end as usize]);
            }
        }
        if !written.is_empty() {
            declarations
                .positions
                .type_references
                .push(TypeReferencePosition {
                    start,
                    end,
                    written,
                    owner: owner.key.clone(),
                });
        }
    }
}

fn has_block_ancestor(tree: &Tree, node: u32) -> bool {
    let mut parent = tree.node_parent[node as usize];
    while parent != crate::syntax::tree::NO_NODE {
        if tree.node_kind[parent as usize] == BLOCK {
            return true;
        }
        parent = tree.node_parent[parent as usize];
    }
    false
}

fn lower_bodies_from(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    source: &Facts,
    declarations: &LoweredDeclarations,
) -> LoweredBodies {
    let mut lowered = LoweredBodies::default();
    let body_nodes = declaration_bodies_by_offset(tree, utf16);
    let mut jobs = Vec::new();

    for (type_index, ty) in source.types.iter().enumerate() {
        let Some(declaration) = declarations.items.types.get(type_index) else {
            continue;
        };

        for member in &ty.members {
            if !matches!(
                member.kind,
                facts::MemberKind::Method | facts::MemberKind::Constructor
            ) {
                continue;
            }
            let member_key = declaration
                .members
                .iter()
                .find(|item| {
                    item.key.name.eq_ignore_ascii_case(&member.name)
                        && declarations.positions.members.get(&item.key) == Some(&member.offset)
                })
                .map(|item| item.key.clone());
            let Some(member_key) = member_key else {
                continue;
            };
            let Some(&body_node) = body_nodes.get(&member.offset) else {
                continue;
            };
            let kind = match member_key.kind {
                MemberKind::Method => BodyKind::Method,
                MemberKind::Constructor => BodyKind::Constructor,
                _ => continue,
            };
            jobs.push((
                BodyKey {
                    owner: member_key.owner,
                    kind,
                    name: member_key.name,
                    ordinal: member_key.ordinal,
                },
                body_node,
            ));
        }
    }

    let lowered_jobs = lower_body_jobs(text, tree, utf16, &jobs);
    for (key, hir, positions) in lowered_jobs {
        insert_body(&mut lowered, key, hir, positions);
    }

    lower_additional_bodies(text, tree, utf16, declarations, &mut lowered);
    lowered
}

fn lower_body_jobs(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    jobs: &[(BodyKey, NodeId)],
) -> Vec<(BodyKey, BodyHir, BodyPositions)> {
    #[cfg(feature = "parallel")]
    if let Some(threshold) = configured_body_parallel_threshold()
        && jobs.len() >= threshold
    {
        use rayon::prelude::*;

        return jobs
            .par_iter()
            .filter_map(|(key, body_node)| {
                lower_block(text, tree, utf16, *body_node)
                    .map(|(hir, positions)| (key.clone(), hir, positions))
            })
            .collect();
    }

    jobs.iter()
        .filter_map(|(key, body_node)| {
            lower_block(text, tree, utf16, *body_node)
                .map(|(hir, positions)| (key.clone(), hir, positions))
        })
        .collect()
}

#[cfg(feature = "parallel")]
fn configured_body_parallel_threshold() -> Option<usize> {
    const DEFAULT_THRESHOLD: usize = 32;

    std::env::var("TATZEROKO_PARALLEL_BODY_THRESHOLD")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|threshold| *threshold > 0)
        .or(Some(DEFAULT_THRESHOLD))
}

fn declaration_bodies_by_offset(tree: &Tree, utf16: &Utf16Map) -> HashMap<u32, NodeId> {
    let mut bodies = HashMap::new();
    for node in 0..tree.node_count() as NodeId {
        if !matches!(
            tree.node_kind[node as usize],
            METHOD_DECL | CONSTRUCTOR_DECL
        ) {
            continue;
        }
        let (start, end) = tree.node_range(node);
        let Some(body) = first_block(tree, node) else {
            continue;
        };
        for token in tree.direct_tokens(node) {
            if tree.tok_kind[token as usize] != IDENT {
                continue;
            }
            let (token_start, token_end) = tree.tok_range(token);
            if token_end <= end && token_start >= start {
                bodies.insert(utf16.to_utf16(token_start), body);
            }
        }
    }
    bodies
}

/// Re-lowers one body selected by parser provenance and reuses every other
/// body without scanning or comparing their tokens.
///
/// This deliberately accepts only a block-local edit whose declaration
/// interface is unchanged. Structural, malformed, and uncertain edits return
/// `None` so the caller can use the ordinary full-lowering path.
#[must_use]
pub fn lower_bodies_with_syntax_delta(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    previous_items: &FileItems,
    previous: &LoweredBodies,
    delta: SyntaxDelta,
) -> Option<LoweredBodies> {
    if delta.full_reparse || declarations.items != *previous_items {
        return None;
    }
    let old_start = delta.old_utf16_range.0;
    let old_end = delta.old_utf16_range.1;
    let key = previous.body_starts.range(..=old_start).next_back()?.1;
    let old_positions = previous.positions.get(key)?;
    if !matches!(key.kind, BodyKind::Method | BodyKind::Constructor)
        || old_start < old_positions.range.0
        || old_end > old_positions.range.1
    {
        return None;
    }
    let (hir, positions) = lower_body_for_key(text, tree, utf16, declarations, key)?;
    if delta.new_utf16_range.0 < positions.range.0 || delta.new_utf16_range.1 > positions.range.1 {
        return None;
    }
    let mut lowered = previous.clone();
    lowered.bodies.insert(key.clone(), Arc::new(hir));
    lowered.positions.insert(key.clone(), positions);
    let shift = i64::from(delta.new_utf16_range.1)
        - i64::from(delta.new_utf16_range.0)
        - (i64::from(delta.old_utf16_range.1) - i64::from(delta.old_utf16_range.0));
    if shift != 0 {
        for (other_key, other_positions) in &mut lowered.positions {
            if other_key != key && other_positions.range.0 >= old_end {
                shift_body_positions(other_positions, shift)?;
            }
        }
    }
    lowered.body_starts.clear();
    for (body_key, body_positions) in &lowered.positions {
        lowered
            .body_starts
            .insert(body_positions.range.0, body_key.clone());
    }
    Some(lowered)
}

/// Reuses executable bodies when a declaration-only edit leaves every body
/// identity and source range provably unchanged apart from one suffix shift.
///
/// This is intentionally narrower than general structural reuse: additions,
/// removals, overload changes and edits intersecting a body return `None`.
#[must_use]
pub fn reuse_bodies_for_declaration_delta(
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    previous_items: &FileItems,
    previous: &LoweredBodies,
    _delta: SyntaxDelta,
) -> Option<LoweredBodies> {
    let previous_keys: HashSet<_> = previous
        .positions
        .keys()
        .filter(|key| matches!(key.kind, BodyKind::Method | BodyKind::Constructor))
        .cloned()
        .collect();
    if previous_keys.len() != previous.positions.len() {
        return None;
    }

    for key in &previous_keys {
        let member_key = MemberKey {
            owner: key.owner.clone(),
            kind: match key.kind {
                BodyKind::Method => MemberKind::Method,
                BodyKind::Constructor => MemberKind::Constructor,
                _ => return None,
            },
            name: key.name.clone(),
            ordinal: key.ordinal,
        };
        let old_member = find_member(previous_items, &member_key)?;
        let new_member = find_member(&declarations.items, &member_key)?;
        if old_member.params != new_member.params {
            return None;
        }
    }

    let mut current_keys = HashSet::new();
    for declaration in &declarations.items.types {
        for member in &declaration.members {
            if !matches!(
                member.key.kind,
                MemberKind::Method | MemberKind::Constructor
            ) {
                continue;
            }
            let &offset = declarations.positions.members.get(&member.key)?;
            if declaration_body(tree, utf16, offset).is_some() {
                current_keys.insert(BodyKey {
                    owner: member.key.owner.clone(),
                    kind: match member.key.kind {
                        MemberKind::Method => BodyKind::Method,
                        MemberKind::Constructor => BodyKind::Constructor,
                        _ => return None,
                    },
                    name: member.key.name.clone(),
                    ordinal: member.key.ordinal,
                });
            }
        }
    }
    if current_keys != previous_keys {
        return None;
    }

    let mut lowered = previous.clone();
    for key in &previous_keys {
        let member_key = MemberKey {
            owner: key.owner.clone(),
            kind: match key.kind {
                BodyKind::Method => MemberKind::Method,
                BodyKind::Constructor => MemberKind::Constructor,
                _ => return None,
            },
            name: key.name.clone(),
            ordinal: key.ordinal,
        };
        let &offset = declarations.positions.members.get(&member_key)?;
        let node = declaration_body(tree, utf16, offset)?;
        let (start, end) = tree.node_range(node);
        let next_range = (utf16.to_utf16(start), utf16.to_utf16(end));
        let positions = lowered.positions.get_mut(key)?;
        let shift_start = i64::from(next_range.0) - i64::from(positions.range.0);
        let shift_end = i64::from(next_range.1) - i64::from(positions.range.1);
        if shift_start != shift_end {
            return None;
        }
        shift_body_positions(positions, shift_start)?;
    }
    lowered.body_starts.clear();
    for (key, positions) in &lowered.positions {
        lowered.body_starts.insert(positions.range.0, key.clone());
    }
    Some(lowered)
}

fn find_member<'a>(items: &'a FileItems, key: &MemberKey) -> Option<&'a MemberItem> {
    items
        .types
        .iter()
        .find_map(|item| item.members.iter().find(|member| member.key == *key))
}

fn shift_body_positions(positions: &mut BodyPositions, shift: i64) -> Option<()> {
    positions.range = (
        shift_offset(positions.range.0, shift)?,
        shift_offset(positions.range.1, shift)?,
    );
    for offset in &mut positions.token_offsets {
        *offset = shift_offset(*offset, shift)?;
    }
    for range in &mut positions.expression_ranges {
        range.0 = shift_offset(range.0, shift)?;
        range.1 = shift_offset(range.1, shift)?;
    }
    for range in &mut positions.statement_ranges {
        range.0 = shift_offset(range.0, shift)?;
        range.1 = shift_offset(range.1, shift)?;
    }
    for offset in &mut positions.name_offsets {
        *offset = shift_offset(*offset, shift)?;
    }
    for offset in &mut positions.local_offsets {
        *offset = shift_offset(*offset, shift)?;
    }
    Some(())
}

fn shift_offset(offset: u32, shift: i64) -> Option<u32> {
    (i64::from(offset) + shift).try_into().ok()
}

fn lower_body_for_key(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    key: &BodyKey,
) -> Option<(BodyHir, BodyPositions)> {
    if !matches!(key.kind, BodyKind::Method | BodyKind::Constructor) {
        return None;
    }
    let offset = declarations.positions.members.get(&MemberKey {
        owner: key.owner.clone(),
        kind: match key.kind {
            BodyKind::Method => MemberKind::Method,
            BodyKind::Constructor => MemberKind::Constructor,
            _ => return None,
        },
        name: key.name.clone(),
        ordinal: key.ordinal,
    })?;
    let body = declaration_body(tree, utf16, *offset)?;
    lower_block(text, tree, utf16, body)
}

fn lower_additional_bodies(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    lowered: &mut LoweredBodies,
) {
    let mut initializer_ordinals: HashMap<TypeKey, u32> = HashMap::new();
    for node in 0..tree.node_count() as NodeId {
        let kind = tree.node_kind[node as usize];
        match kind {
            FIELD_DECL => {
                let Some(owner) = enclosing_type_key(tree, utf16, declarations, node) else {
                    continue;
                };
                let Some(declarator) = tree
                    .children(node)
                    .find(|&child| tree.node_kind[child as usize] == DECLARATOR)
                else {
                    continue;
                };
                let has_initializer = tree
                    .children(declarator)
                    .any(|child| is_expression_kind(tree.node_kind[child as usize]));
                if !has_initializer {
                    continue;
                }
                let ordinal = initializer_ordinals.entry(owner.clone()).or_default();
                let key = BodyKey {
                    owner,
                    kind: BodyKind::Initializer,
                    name: String::new(),
                    ordinal: *ordinal,
                };
                *ordinal += 1;
                if let Some((hir, positions)) = lower_region(text, tree, utf16, declarator) {
                    insert_body(lowered, key, hir, positions);
                }
            }
            ACCESSOR => {
                lower_property_accessor(text, tree, utf16, declarations, lowered, node);
            }
            INITIALIZER => {
                let Some(owner) = enclosing_type_key(tree, utf16, declarations, node) else {
                    continue;
                };
                let Some(block) = first_block(tree, node) else {
                    continue;
                };
                let ordinal = initializer_ordinals.entry(owner.clone()).or_default();
                let key = BodyKey {
                    owner,
                    kind: BodyKind::Initializer,
                    name: String::new(),
                    ordinal: *ordinal,
                };
                *ordinal += 1;
                if let Some((hir, positions)) = lower_block(text, tree, utf16, block) {
                    insert_body(lowered, key, hir, positions);
                }
            }
            TRIGGER_DECL => {
                let Some(owner) = enclosing_type_key(tree, utf16, declarations, node) else {
                    continue;
                };
                let Some(block) = tree
                    .children(node)
                    .find(|&child| tree.node_kind[child as usize] == BLOCK)
                else {
                    continue;
                };
                if let Some((hir, positions)) = lower_block(text, tree, utf16, block) {
                    insert_body(
                        lowered,
                        BodyKey {
                            owner,
                            kind: BodyKind::Trigger,
                            name: String::new(),
                            ordinal: 0,
                        },
                        hir,
                        positions,
                    );
                }
            }
            _ => {}
        }
    }
}

fn lower_property_accessor(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    lowered: &mut LoweredBodies,
    node: NodeId,
) {
    let Some(parent) = tree.node_parent.get(node as usize).copied() else {
        return;
    };
    if tree.node_kind[parent as usize] != PROPERTY_DECL {
        return;
    }
    let Some(member) = member_at_node(tree, utf16, declarations, parent) else {
        return;
    };
    let Some(block) = first_block(tree, node) else {
        return;
    };
    let accessor = tree
        .direct_tokens(node)
        .find(|&token| tree.tok_kind[token as usize] == IDENT)
        .map(|token| {
            let (start, end) = tree.tok_range(token);
            &text[start as usize..end as usize]
        });
    let Some(accessor) = accessor else {
        return;
    };
    let body_kind = if accessor.eq_ignore_ascii_case("set") {
        BodyKind::Setter
    } else {
        BodyKind::Getter
    };
    if let Some((hir, positions)) = lower_block(text, tree, utf16, block) {
        insert_body(lowered, body_key(&member, body_kind), hir, positions);
    }
}

fn body_key(member: &MemberKey, kind: BodyKind) -> BodyKey {
    BodyKey {
        owner: member.owner.clone(),
        kind,
        name: member.name.clone(),
        ordinal: member.ordinal,
    }
}

fn member_at_node(
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    node: NodeId,
) -> Option<MemberKey> {
    let declaration_name = tree
        .direct_tokens(node)
        .filter(|&token| tree.tok_kind[token as usize] == IDENT)
        .find_map(|token| {
            let (start, _) = tree.tok_range(token);
            let offset = utf16.to_utf16(start);
            declarations
                .positions
                .members
                .iter()
                .find_map(|(key, &position)| (position == offset).then(|| key.clone()))
        })?;
    Some(declaration_name)
}

fn enclosing_type_key(
    tree: &Tree,
    utf16: &Utf16Map,
    declarations: &LoweredDeclarations,
    node: NodeId,
) -> Option<TypeKey> {
    let mut ancestor = node;
    while ancestor != u32::MAX {
        if matches!(
            tree.node_kind[ancestor as usize],
            CLASS_DECL | INTERFACE_DECL | ENUM_DECL | TRIGGER_DECL
        ) {
            for token in tree
                .direct_tokens(ancestor)
                .filter(|&token| tree.tok_kind[token as usize] == IDENT)
            {
                let (start, _) = tree.tok_range(token);
                let offset = utf16.to_utf16(start);
                if let Some(key) = declarations
                    .positions
                    .types
                    .iter()
                    .find_map(|(key, &position)| (position == offset).then(|| key.clone()))
                {
                    return Some(key);
                }
            }
        }
        if ancestor == node {
            ancestor = tree.node_parent[ancestor as usize];
            continue;
        }
        ancestor = tree.node_parent[ancestor as usize];
    }
    None
}

fn lower_block(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    block: NodeId,
) -> Option<(BodyHir, BodyPositions)> {
    let (start, end) = tree.node_range(block);
    if end <= start
        || tree
            .token_at(end - 1)
            .is_none_or(|last| tree.tok_kind[last as usize] != R_BRACE)
    {
        return None;
    }
    lower_region(text, tree, utf16, block)
}

fn lower_region(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    root: NodeId,
) -> Option<(BodyHir, BodyPositions)> {
    let (start, end) = tree.node_range(root);
    if end <= start {
        return None;
    }
    let mut tokens = Vec::new();
    let mut symbols = BodySymbols::default();
    let mut token_offsets = Vec::new();
    let mut token = tree.token_at(start)?;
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
                text: symbols.intern(spelling, false),
            });
            token_offsets.push(utf16.to_utf16(token_start));
        }
        token += 1;
    }
    let structure = lower_body_structure(text, tree, utf16, root, &mut symbols);
    let (expressions, expression_ranges) = lower_expressions(tree, utf16, root);
    let (statements, statement_ranges) = lower_statements(tree, utf16, root);
    let BodySymbols {
        text: symbol_text,
        ranges: symbol_ranges,
        ids: _,
    } = symbols;
    Some((
        BodyHir {
            tokens,
            expressions,
            statements,
            symbols: symbol_text,
            symbol_ranges,
            scopes: structure.scopes,
            names: structure.names,
            operations: structure.operations,
        },
        BodyPositions {
            range: (utf16.to_utf16(start), utf16.to_utf16(end)),
            token_offsets,
            expression_ranges,
            statement_ranges,
            name_offsets: structure.name_offsets,
            local_offsets: structure.local_offsets,
        },
    ))
}

fn lower_expressions(
    tree: &Tree,
    utf16: &Utf16Map,
    block: NodeId,
) -> (Vec<BodyExpression>, Vec<(u32, u32)>) {
    let (block_start, block_end) = tree.node_range(block);
    let mut expressions = Vec::new();
    let mut positions = Vec::new();
    let mut expression_stack = Vec::new();
    for node in block + 1..tree.node_end[block as usize] {
        while expression_stack
            .last()
            .is_some_and(|(ancestor, _)| node >= tree.node_end[*ancestor as usize])
        {
            expression_stack.pop();
        }
        let kind = tree.node_kind[node as usize];
        if !is_expression_kind(kind) {
            continue;
        }
        let (start, end) = tree.node_range(node);
        if start < block_start || end > block_end {
            continue;
        }
        let expression = expressions.len() as u32;
        expressions.push(BodyExpression {
            kind,
            parent: expression_stack.last().map(|&(_, parent)| parent),
        });
        positions.push((utf16.to_utf16(start), utf16.to_utf16(end)));
        expression_stack.push((node, expression));
    }
    (expressions, positions)
}

fn is_expression_kind(kind: SyntaxKind) -> bool {
    use crate::syntax::kinds::SyntaxKind::{
        ASSIGN_EXPR, BIN_EXPR, CALL_EXPR, CAST_EXPR, FIELD_EXPR, INDEX_EXPR, INSTANCEOF_EXPR,
        LITERAL, NAME_REF, NEW_EXPR, PAREN_EXPR, POSTFIX_EXPR, PREFIX_EXPR, SOQL_EXPR, SOSL_EXPR,
        TERNARY_EXPR, TYPE_EXPR,
    };

    matches!(
        kind,
        ASSIGN_EXPR
            | BIN_EXPR
            | CALL_EXPR
            | CAST_EXPR
            | FIELD_EXPR
            | INDEX_EXPR
            | INSTANCEOF_EXPR
            | LITERAL
            | NAME_REF
            | NEW_EXPR
            | PAREN_EXPR
            | POSTFIX_EXPR
            | PREFIX_EXPR
            | SOQL_EXPR
            | SOSL_EXPR
            | TERNARY_EXPR
            | TYPE_EXPR
    )
}

fn lower_statements(
    tree: &Tree,
    utf16: &Utf16Map,
    block: NodeId,
) -> (Vec<BodyStatement>, Vec<(u32, u32)>) {
    let (block_start, block_end) = tree.node_range(block);
    let mut statements = Vec::new();
    let mut positions = Vec::new();
    let mut statement_stack = Vec::new();
    for node in block..tree.node_end[block as usize] {
        while statement_stack
            .last()
            .is_some_and(|(ancestor, _)| node >= tree.node_end[*ancestor as usize])
        {
            statement_stack.pop();
        }
        let kind = tree.node_kind[node as usize];
        if !is_statement_kind(kind) {
            continue;
        }
        let (start, end) = tree.node_range(node);
        if start < block_start || end > block_end {
            continue;
        }
        let statement = statements.len() as u32;
        statements.push(BodyStatement {
            kind,
            parent: statement_stack.last().map(|&(_, parent)| parent),
        });
        positions.push((utf16.to_utf16(start), utf16.to_utf16(end)));
        statement_stack.push((node, statement));
    }
    (statements, positions)
}

fn is_statement_kind(kind: SyntaxKind) -> bool {
    use crate::syntax::kinds::SyntaxKind::{
        BLOCK, BREAK_STMT, CATCH_CLAUSE, CONTINUE_STMT, DML_STMT, DO_STMT, ELSE_CLAUSE,
        ELSE_IF_CLAUSE, EMPTY_STMT, EXPR_STMT, FINALLY_CLAUSE, FOR_EACH_STMT, FOR_STMT, IF_STMT,
        LOCAL_VAR_STMT, RETURN_STMT, RUN_AS_STMT, SWITCH_STMT, THROW_STMT, TRY_STMT, WHEN_CLAUSE,
        WHEN_TYPE_PATTERN, WHILE_STMT,
    };

    matches!(
        kind,
        BLOCK
            | BREAK_STMT
            | CATCH_CLAUSE
            | CONTINUE_STMT
            | DML_STMT
            | DO_STMT
            | ELSE_CLAUSE
            | ELSE_IF_CLAUSE
            | EMPTY_STMT
            | EXPR_STMT
            | FINALLY_CLAUSE
            | FOR_EACH_STMT
            | FOR_STMT
            | IF_STMT
            | LOCAL_VAR_STMT
            | RETURN_STMT
            | RUN_AS_STMT
            | SWITCH_STMT
            | THROW_STMT
            | TRY_STMT
            | WHEN_CLAUSE
            | WHEN_TYPE_PATTERN
            | WHILE_STMT
    )
}

#[derive(Default)]
struct BodySymbols {
    text: String,
    ranges: Vec<(u32, u32)>,
    ids: HashMap<String, BodySymbolId>,
}

impl BodySymbols {
    fn intern(&mut self, spelling: &str, case_insensitive: bool) -> BodySymbolId {
        if !case_insensitive && let Some(&symbol) = self.ids.get(spelling) {
            return symbol;
        }
        let normalized = if case_insensitive {
            spelling.to_ascii_lowercase()
        } else {
            spelling.to_owned()
        };
        if let Some(&symbol) = self.ids.get(&normalized) {
            return symbol;
        }
        self.store(normalized)
    }

    fn store(&mut self, spelling: String) -> BodySymbolId {
        let start = self.text.len() as u32;
        self.text.push_str(&spelling);
        let end = self.text.len() as u32;
        let symbol = BodySymbolId(self.ranges.len() as u32);
        self.ranges.push((start, end));
        self.ids.insert(spelling, symbol);
        symbol
    }
}

struct LoweredBodyStructure {
    scopes: Vec<BodyScope>,
    names: Vec<BodyNameUse>,
    operations: Vec<BodyOperation>,
    name_offsets: Vec<u32>,
    local_offsets: Vec<u32>,
}

fn lower_body_structure(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    root: NodeId,
    symbols: &mut BodySymbols,
) -> LoweredBodyStructure {
    let mut scopes = vec![BodyScope::default()];
    let mut names = Vec::new();
    let mut operations = Vec::new();
    let mut name_offsets = Vec::new();
    let mut local_offsets = Vec::new();
    add_parameters_to_root(
        text,
        tree,
        utf16,
        root,
        &mut scopes,
        &mut operations,
        &mut local_offsets,
        symbols,
    );
    visit_body_node(
        text,
        tree,
        utf16,
        root,
        0,
        true,
        &mut scopes,
        &mut names,
        &mut operations,
        &mut name_offsets,
        &mut local_offsets,
        symbols,
    );
    LoweredBodyStructure {
        scopes,
        names,
        operations,
        name_offsets,
        local_offsets,
    }
}

#[allow(clippy::too_many_arguments)]
fn visit_body_node(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    node: NodeId,
    parent_scope: u32,
    is_root: bool,
    scopes: &mut Vec<BodyScope>,
    names: &mut Vec<BodyNameUse>,
    operations: &mut Vec<BodyOperation>,
    name_offsets: &mut Vec<u32>,
    local_offsets: &mut Vec<u32>,
    symbols: &mut BodySymbols,
) {
    let kind = tree.node_kind[node as usize];
    let starts_scope = !is_root
        && matches!(
            kind,
            BLOCK | FOR_STMT | FOR_EACH_STMT | CATCH_CLAUSE | WHEN_CLAUSE
        );
    let scope = if starts_scope {
        let scope = scopes.len() as u32;
        scopes.push(BodyScope {
            parent: Some(parent_scope),
            locals: Vec::new(),
        });
        operations.push(BodyOperation::EnterScope(scope));
        scope
    } else {
        parent_scope
    };

    let declared_local = (kind == DECLARATOR)
        .then(|| direct_identifier(text, tree, utf16, node))
        .flatten();
    if kind == NAME_REF
        && let Some((name, offset)) = direct_identifier(text, tree, utf16, node)
        && !name.eq_ignore_ascii_case("this")
        && !name.eq_ignore_ascii_case("super")
    {
        let question = names.len() as u32;
        names.push(BodyNameUse {
            name: symbols.intern(name, true),
            kind: BodyNameUseKind::Value,
            scope,
            order: operations.len() as u32,
        });
        name_offsets.push(offset);
        operations.push(BodyOperation::ReadName(question));
    }
    if kind == FIELD_EXPR
        && let Some((name, offset)) = direct_identifier(text, tree, utf16, node)
        && !name.eq_ignore_ascii_case("class")
    {
        let question = names.len() as u32;
        names.push(BodyNameUse {
            name: symbols.intern(name, true),
            kind: BodyNameUseKind::Member,
            scope,
            order: operations.len() as u32,
        });
        name_offsets.push(offset);
        operations.push(BodyOperation::ReadName(question));
    }

    visit_body_children(
        text,
        tree,
        utf16,
        node,
        kind,
        scope,
        scopes,
        names,
        operations,
        name_offsets,
        local_offsets,
        symbols,
    );

    if let Some((name, offset)) = declared_local {
        let local_index = scopes[scope as usize].locals.len() as u32;
        scopes[scope as usize].locals.push(BodyLocal {
            name: symbols.intern(name, true),
            value_type: declaration_type(text, tree, node)
                .map(|value_type| symbols.intern(value_type, false)),
            scope,
            kind: BodyLocalKind::Variable,
            order: operations.len() as u32,
        });
        local_offsets.push(offset);
        operations.push(BodyOperation::DeclareLocal(local_index));
    }
    if starts_scope {
        operations.push(BodyOperation::LeaveScope(scope));
    }
}

#[allow(clippy::too_many_arguments)] // Keep the lowering accumulators explicit.
fn visit_body_children(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    node: NodeId,
    kind: SyntaxKind,
    scope: u32,
    scopes: &mut Vec<BodyScope>,
    names: &mut Vec<BodyNameUse>,
    operations: &mut Vec<BodyOperation>,
    name_offsets: &mut Vec<u32>,
    local_offsets: &mut Vec<u32>,
    symbols: &mut BodySymbols,
) {
    if kind != FOR_EACH_STMT {
        for child in tree.children(node) {
            visit_body_node(
                text,
                tree,
                utf16,
                child,
                scope,
                false,
                scopes,
                names,
                operations,
                name_offsets,
                local_offsets,
                symbols,
            );
        }
        return;
    }

    let children: Vec<_> = tree.children(node).collect();
    let (before_body, body) = children.split_at(children.len().saturating_sub(1));
    for &child in before_body {
        visit_body_node(
            text,
            tree,
            utf16,
            child,
            scope,
            false,
            scopes,
            names,
            operations,
            name_offsets,
            local_offsets,
            symbols,
        );
    }
    if let Some((name, offset)) = last_direct_identifier(text, tree, utf16, node) {
        let local_index = scopes[scope as usize].locals.len() as u32;
        scopes[scope as usize].locals.push(BodyLocal {
            name: symbols.intern(name, true),
            value_type: declaration_type(text, tree, node)
                .map(|value_type| symbols.intern(value_type, false)),
            scope,
            kind: BodyLocalKind::Variable,
            order: operations.len() as u32,
        });
        local_offsets.push(offset);
        operations.push(BodyOperation::DeclareLocal(local_index));
    }
    for &child in body {
        visit_body_node(
            text,
            tree,
            utf16,
            child,
            scope,
            false,
            scopes,
            names,
            operations,
            name_offsets,
            local_offsets,
            symbols,
        );
    }
}

#[allow(clippy::too_many_arguments)] // The lowering inputs and output accumulators stay explicit.
fn add_parameters_to_root(
    text: &str,
    tree: &Tree,
    utf16: &Utf16Map,
    root: NodeId,
    scopes: &mut [BodyScope],
    operations: &mut Vec<BodyOperation>,
    local_offsets: &mut Vec<u32>,
    symbols: &mut BodySymbols,
) {
    let parent = tree.node_parent[root as usize];
    if parent == u32::MAX
        || !matches!(
            tree.node_kind[parent as usize],
            METHOD_DECL | CONSTRUCTOR_DECL
        )
    {
        return;
    }
    let Some(parameters) = tree
        .children(parent)
        .find(|&child| tree.node_kind[child as usize] == PARAM_LIST)
    else {
        return;
    };
    for parameter in tree
        .children(parameters)
        .filter(|&child| tree.node_kind[child as usize] == PARAM)
    {
        let Some((name, offset)) = direct_identifier(text, tree, utf16, parameter) else {
            continue;
        };
        let local_index = scopes[0].locals.len() as u32;
        scopes[0].locals.push(BodyLocal {
            name: symbols.intern(name, true),
            value_type: declaration_type(text, tree, parameter)
                .map(|value_type| symbols.intern(value_type, false)),
            scope: 0,
            kind: BodyLocalKind::Parameter,
            order: operations.len() as u32,
        });
        local_offsets.push(offset);
        operations.push(BodyOperation::DeclareLocal(local_index));
    }
}

fn declaration_type<'a>(text: &'a str, tree: &Tree, declaration: NodeId) -> Option<&'a str> {
    use crate::syntax::kinds::SyntaxKind::{LOCAL_VAR_STMT, PARAM, TYPE_REF};

    if tree.node_kind[declaration as usize] == FOR_EACH_STMT {
        let type_node = tree
            .children(declaration)
            .find(|&child| tree.node_kind[child as usize] == TYPE_REF)?;
        let (start, end) = tree.node_range(type_node);
        return text
            .get(start as usize..end as usize)
            .map(str::trim)
            .filter(|written| !written.is_empty());
    }

    let mut parent = if tree.node_kind[declaration as usize] == PARAM {
        declaration
    } else {
        tree.node_parent[declaration as usize]
    };
    while parent != u32::MAX {
        if matches!(tree.node_kind[parent as usize], LOCAL_VAR_STMT | PARAM) {
            let type_node = tree
                .children(parent)
                .find(|&child| tree.node_kind[child as usize] == TYPE_REF)?;
            let (start, end) = tree.node_range(type_node);
            return text
                .get(start as usize..end as usize)
                .map(str::trim)
                .filter(|written| !written.is_empty());
        }
        parent = tree.node_parent[parent as usize];
    }
    None
}

fn direct_identifier<'a>(
    text: &'a str,
    tree: &Tree,
    utf16: &Utf16Map,
    node: NodeId,
) -> Option<(&'a str, u32)> {
    tree.direct_tokens(node)
        .find(|&token| tree.tok_kind[token as usize] == IDENT)
        .map(|token| {
            let (start, end) = tree.tok_range(token);
            (&text[start as usize..end as usize], utf16.to_utf16(start))
        })
}

fn last_direct_identifier<'a>(
    text: &'a str,
    tree: &Tree,
    utf16: &Utf16Map,
    node: NodeId,
) -> Option<(&'a str, u32)> {
    tree.direct_tokens(node)
        .filter(|&token| tree.tok_kind[token as usize] == IDENT)
        .last()
        .map(|token| {
            let (start, end) = tree.tok_range(token);
            (&text[start as usize..end as usize], utf16.to_utf16(start))
        })
}

fn insert_body(lowered: &mut LoweredBodies, key: BodyKey, hir: BodyHir, positions: BodyPositions) {
    lowered.body_starts.insert(positions.range.0, key.clone());
    lowered.bodies.entry(key.clone()).or_insert(Arc::new(hir));
    lowered.positions.entry(key).or_insert(positions);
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
        left.owner
            .file
            .cmp(&right.owner.file)
            .then_with(|| left.owner.qualified_name.cmp(&right.owner.qualified_name))
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.kind.cmp(&right.kind))
            .then_with(|| left.ordinal.cmp(&right.ordinal))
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
        BodyKind, BodyOperation, MemberKey, MemberKind, TypeKey, changed_bodies, lower_bodies,
        lower_declarations, lower_file,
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
    fn lowers_accessor_initializer_and_trigger_bodies() {
        let lowered = lower_file(
            "classes/Complete.cls",
            "class C { C() {} void run() {} Integer value { get { return 1; } set { value = value; } } { Integer x = 1; } } trigger T on Account (before insert) { Integer n = 1; }",
        );
        let kinds: std::collections::HashSet<_> =
            lowered.bodies.bodies.keys().map(|body| body.kind).collect();
        assert_eq!(
            kinds,
            std::collections::HashSet::from([
                BodyKind::Method,
                BodyKind::Constructor,
                BodyKind::Getter,
                BodyKind::Setter,
                BodyKind::Initializer,
                BodyKind::Trigger,
            ])
        );
    }

    #[test]
    fn lowers_field_initializer_as_an_executable_body() {
        let lowered = lower_file(
            "classes/Initializers.cls",
            "class C { Integer value = Factory.make(); }",
        );

        let initializer = lowered
            .bodies
            .bodies
            .keys()
            .find(|body| body.kind == BodyKind::Initializer)
            .expect("field initializer body");
        assert_eq!(initializer.owner.qualified_name, vec!["c"]);
        assert_eq!(lowered.bodies.bodies.len(), 1);
    }

    #[test]
    fn body_hir_records_lexical_scopes_local_bindings_and_name_questions() {
        let lowered = lower_file(
            "classes/Scopes.cls",
            "class Scopes { void run() { Integer x = 1; { Integer y = x; use(y); } } }",
        );
        let body = lowered.bodies.bodies.values().next().unwrap();

        assert_eq!(body.scopes.len(), 2);
        assert_eq!(body.symbol_text(body.scopes[0].locals[0].name), Some("x"));
        assert_eq!(body.scopes[1].parent, Some(0));
        assert_eq!(body.symbol_text(body.scopes[1].locals[0].name), Some("y"));
        assert_eq!(
            body.names
                .iter()
                .map(|name| body.symbol_text(name.name).unwrap())
                .collect::<Vec<_>>(),
            ["x", "use", "y"]
        );
        assert_eq!(
            body.tokens
                .iter()
                .filter(|token| body.symbol_text(token.text) == Some("x"))
                .map(|token| token.text)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            1,
            "repeated spellings share one body-local symbol identity"
        );
        assert!(
            body.operations
                .iter()
                .any(|operation| matches!(operation, BodyOperation::EnterScope(1)))
        );
        assert!(
            body.operations
                .iter()
                .any(|operation| matches!(operation, BodyOperation::LeaveScope(1)))
        );
    }

    #[test]
    fn body_hir_preserves_nested_expression_structure_and_separate_ranges() {
        let source = "class Expressions { void run() { consume(value + 1); } }";
        let lowered = lower_file("classes/Expressions.cls", source);
        let (key, body) = lowered.bodies.bodies.iter().next().unwrap();
        let positions = lowered.bodies.positions.get(key).unwrap();
        let binary = body
            .expressions
            .iter()
            .position(|expression| expression.kind == crate::syntax::SyntaxKind::BIN_EXPR)
            .unwrap();
        let binary_parent = body.expressions[binary].parent.unwrap() as usize;

        assert_eq!(
            body.expressions[binary_parent].kind,
            crate::syntax::SyntaxKind::CALL_EXPR
        );
        assert_eq!(positions.expression_ranges.len(), body.expressions.len());
        let (start, end) = positions.expression_ranges[binary];
        assert_eq!(&source[start as usize..end as usize], "value + 1");
        let statement = body
            .statements
            .iter()
            .position(|statement| statement.kind == crate::syntax::SyntaxKind::EXPR_STMT)
            .unwrap();
        assert_eq!(
            body.statements[statement].kind,
            crate::syntax::SyntaxKind::EXPR_STMT
        );
        assert_eq!(positions.statement_ranges.len(), body.statements.len());
        assert_eq!(
            body.statements[statement]
                .parent
                .map(|parent| body.statements[parent as usize].kind),
            Some(crate::syntax::SyntaxKind::BLOCK)
        );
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
        assert_eq!(changed[0].name, "save");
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
