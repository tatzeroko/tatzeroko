//! What one Apex file declares, read from its syntax tree.
//!
//! Offsets are UTF-16 code units. Names keep their spelling; modifiers are
//! lower case. Malformed or unusual source is read by rules of its own, and
//! each says why.

use serde::Serialize;

use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use rustc_hash::FxBuildHasher;

use crate::syntax::Utf16Map;
use crate::syntax::kinds::SyntaxKind::{
    self, ANNOTATION, ANNOTATION_ARGS, BLOCK_COMMENT, CLASS_BODY, CLASS_DECL, COMMA,
    CONSTRUCTOR_DECL, DECLARATOR, ENUM_BODY, ENUM_DECL, ERROR, EXTENDS_CLAUSE, FIELD_DECL, GT,
    IDENT, IMPLEMENTS_CLAUSE, INTERFACE_DECL, L_BRACE, L_PAREN, LINE_COMMENT, METHOD_DECL,
    MODIFIERS, PARAM, PARAM_LIST, PROPERTY_DECL, R_PAREN, SEMI, TRIGGER_DECL, TYPE_ARGS, TYPE_REF,
    WHITESPACE,
};
use crate::syntax::lexer::lex;
use crate::syntax::parser::is_reserved_word;
use crate::syntax::tree::{NodeId, Tree, build_tree};

/// Which kind of declaration a type is; triggers count as types.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TypeKind {
    /// `class`.
    Class,
    /// `interface`.
    Interface,
    /// `enum`.
    Enum,
    /// `trigger … on …`.
    Trigger,
}

/// Which kind of declaration a member is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MemberKind {
    /// A method.
    Method,
    /// A constructor: the type's own name followed by parameters.
    Constructor,
    /// One name of a field declaration.
    Field,
    /// A property with accessors.
    Property,
    /// An enum value.
    EnumValue,
}

impl TypeKind {
    /// The name hosts know this kind by.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            TypeKind::Class => "class",
            TypeKind::Interface => "interface",
            TypeKind::Enum => "enum",
            TypeKind::Trigger => "trigger",
        }
    }
}

impl MemberKind {
    /// The name hosts know this kind by.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            MemberKind::Method => "method",
            MemberKind::Constructor => "constructor",
            MemberKind::Field => "field",
            MemberKind::Property => "property",
            MemberKind::EnumValue => "enumValue",
        }
    }
}

/// An annotation as written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Annotation {
    /// The name after `@`.
    pub name: String,
    /// The text inside its parentheses, trimmed; empty without them.
    pub args: String,
}

/// A method or constructor parameter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Param {
    /// Its name.
    pub name: String,
    /// Its type as written, whitespace and comments removed.
    #[serde(rename = "type")]
    pub type_name: String,
}

/// A member declared directly in a type body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Member {
    /// What it is.
    pub kind: MemberKind,
    /// Its name.
    pub name: String,
    /// Its declared type; empty for constructors and enum values.
    #[serde(rename = "type")]
    pub type_name: String,
    /// Parameters of methods and constructors.
    pub params: Vec<Param>,
    /// Whether the parameter list was recovered from unfinished text: not
    /// closed, with a parameter that could not be read, or with commas out of
    /// place. `params` are then the parameters read so far, not the member's
    /// signature.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    /// Lower case, in source order; `with sharing` and the like are one entry.
    pub modifiers: Vec<String>,
    /// In source order.
    pub annotations: Vec<Annotation>,
    /// Offset of the name.
    pub offset: u32,
    /// Where the declaration starts: its first annotation, modifier or
    /// keyword, its doc comment left out. One of several field declarators
    /// starts at its name, unless it is the first; an enum value at its name.
    pub start: u32,
    /// End of the declaration's last token. One of several field declarators
    /// ends with its own last token, unless it is the last, so that their
    /// ranges do not overlap; an enum value ends with its name.
    pub end: u32,
    /// Range of the block comment directly before the declaration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<(u32, u32)>,
}

#[allow(clippy::trivially_copy_pass_by_ref, reason = "serde's signature")]
fn is_zero(count: &u32) -> bool {
    *count == 0
}

/// A class, interface, enum or trigger, inner types included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Type {
    /// What it is.
    pub kind: TypeKind,
    /// Its name.
    pub name: String,
    /// The enclosing type's name, for inner types.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outer: Option<String>,
    /// Lower case, in source order.
    pub modifiers: Vec<String>,
    /// In source order.
    pub annotations: Vec<Annotation>,
    /// `extends` and `implements` types; a trigger's object.
    pub super_types: Vec<String>,
    /// How many of `super_types`, from the first, the `extends` clause named;
    /// the rest are `implements` types or a trigger's object.
    #[serde(skip_serializing_if = "is_zero")]
    pub extends_count: u32,
    /// Whether a class's `extends` clause was cut off: it ends in its
    /// keyword or holds a type that could not be read. A superclass not yet
    /// written may follow, and with it anything it inherits.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete_superclass: bool,
    /// Whether a list of interfaces was cut off: an `implements` clause, or
    /// an interface's `extends` clause, that ends in a comma or in its
    /// keyword, or holds a type that could not be read. `super_types` are
    /// then the types read before the cut, and another interface may follow.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete_interfaces: bool,
    /// Members in source order.
    pub members: Vec<Member>,
    /// Offset of the name.
    pub offset: u32,
    /// Where the declaration starts: its first annotation, modifier or
    /// keyword, its doc comment left out.
    pub start: u32,
    /// End of the declaration's last token.
    pub end: u32,
    /// Whether the parser reported a syntax error inside the declaration:
    /// error recovery may then have placed its members, and their ranges,
    /// otherwise than the text means.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub has_syntax_errors: bool,
}

/// What one file declares and which identifiers it mentions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Facts {
    /// Every type in source order, each outer type before its inner ones.
    pub types: Vec<Type>,
    /// Every identifier in the file, lower case and unique, in order of first
    /// appearance.
    pub identifiers: Vec<String>,
    /// Whether the parser reported a syntax error outside every type, as
    /// [`Type::has_syntax_errors`] reads a type's range: code there, such as
    /// a member after a stray closing brace, belongs to no declaration.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub has_syntax_errors_outside_types: bool,
}

/// Inner types are read to this depth and deeper ones are skipped whole:
/// Apex allows one level.
pub const MAX_CLASS_DEPTH: usize = 8;

/// Extracts the facts of one file.
#[must_use]
pub fn extract(text: &str) -> Facts {
    let tree = build_tree(text, &lex(text));
    extract_from(text, &tree, &Utf16Map::new(text))
}

/// Extracts the facts of a file already parsed, with its offset map: an open
/// document's, whose tree and map outlive one extraction.
#[must_use]
pub fn extract_from(text: &str, tree: &Tree, utf16: &Utf16Map) -> Facts {
    let reader = Reader { tree, text, utf16 };
    let mut types = Vec::new();
    if tree.node_count() > 0 {
        reader.top_level(0, &mut types);
    }
    let ranges: Vec<(u32, u32)> = types
        .iter()
        .map(|found| (utf16.to_byte(found.start), utf16.to_byte(found.end)))
        .collect();
    Facts {
        has_syntax_errors_outside_types: tree.has_error_outside(&ranges),
        types,
        identifiers: identifiers(text, tree),
    }
}

/// What a generated SObject class declares: the object and its fields. The
/// Salesforce extension writes one class per org object (a describe); only
/// its first type's name and fields are read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Described {
    /// The first type's name: the object's API name.
    pub name: String,
    /// Offset of the name.
    pub offset: u32,
    /// The type's fields, in source order.
    pub fields: Vec<DescribedField>,
}

/// A field of a [`Described`] object: its name, its declared type and the
/// offset of its name. A tuple, so that the many fields of a describe cross
/// a boundary as short JSON arrays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DescribedField(pub String, pub String, pub u32);

/// The first type of a file and its fields, exactly as [`extract`] reads
/// them, without the rest of the facts; `None` when the file has no type.
#[must_use]
pub fn describe(text: &str) -> Option<Described> {
    let tree = build_tree(text, &lex(text));
    let utf16 = Utf16Map::new(text);
    let reader = Reader {
        tree: &tree,
        text,
        utf16: &utf16,
    };
    let mut types = Vec::new();
    if tree.node_count() > 0 {
        reader.top_level(0, &mut types);
    }
    let first = types.into_iter().next()?;
    Some(Described {
        name: first.name,
        offset: first.offset,
        fields: first
            .members
            .into_iter()
            .filter(|member| member.kind == MemberKind::Field)
            .map(|member| DescribedField(member.name, member.type_name, member.offset))
            .collect(),
    })
}

/// [`describe`] for each text, in order; in parallel where the build has
/// threads, as the files are independent.
#[must_use]
pub fn describe_all<T: AsRef<str> + Sync>(texts: &[T]) -> Vec<Option<Described>> {
    #[cfg(feature = "parallel")]
    {
        use rayon::prelude::*;

        texts
            .par_iter()
            .map(|text| describe(text.as_ref()))
            .collect()
    }
    #[cfg(not(feature = "parallel"))]
    {
        texts.iter().map(|text| describe(text.as_ref())).collect()
    }
}

/// Lower-cased identifiers, unique, in order of first appearance.
///
/// A file mentions each name many times, so names are deduplicated as borrowed
/// slices, case-insensitively, and only the unique ones are lower-cased.
fn identifiers(text: &str, tree: &Tree) -> Vec<String> {
    let mut seen: HashSet<Word<'_>, FxBuildHasher> = HashSet::default();
    let mut words = Vec::new();
    for (token, &kind) in (0u32..).zip(&tree.tok_kind) {
        if kind == IDENT {
            let (start, end) = tree.tok_range(token);
            let word = &text[start as usize..end as usize];
            if seen.insert(Word(word)) {
                words.push(word.to_ascii_lowercase());
            }
        }
    }
    words
}

/// Bytes lower-cased and hashed together; most identifiers fit in one chunk.
const HASH_CHUNK: usize = 32;

/// An identifier compared and hashed without regard to ASCII case, as Apex reads names.
#[derive(Clone, Copy)]
struct Word<'a>(&'a str);

impl PartialEq for Word<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.0.eq_ignore_ascii_case(other.0)
    }
}

impl Eq for Word<'_> {}

impl Hash for Word<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        // Lower-cased a chunk at a time: one hasher call per byte costs more
        // than the rest of facts extraction.
        let mut chunk = [0u8; HASH_CHUNK];
        for part in self.0.as_bytes().chunks(HASH_CHUNK) {
            for (lower, byte) in chunk.iter_mut().zip(part) {
                *lower = byte.to_ascii_lowercase();
            }
            state.write(&chunk[..part.len()]);
        }
    }
}

struct Reader<'a> {
    tree: &'a Tree,
    text: &'a str,
    utf16: &'a Utf16Map,
}

impl Reader<'_> {
    fn kind(&self, node: NodeId) -> SyntaxKind {
        self.tree.node_kind[node as usize]
    }

    fn token_text(&self, token: u32) -> &str {
        self.tree.text_of(self.text, token)
    }

    fn offset(&self, token: u32) -> u32 {
        self.utf16.to_utf16(self.tree.tok_range(token).0)
    }

    /// The direct, non-trivia tokens of a node.
    fn tokens(&self, node: NodeId) -> impl Iterator<Item = u32> + '_ {
        self.tree
            .direct_tokens(node)
            .filter(|&token| !self.tree.tok_kind[token as usize].is_trivia())
    }

    fn child(&self, node: NodeId, kind: SyntaxKind) -> Option<NodeId> {
        self.tree
            .children(node)
            .find(|&child| self.kind(child) == kind)
    }

    /// The first identifier token directly in a node.
    fn name_token(&self, node: NodeId) -> Option<u32> {
        self.tokens(node)
            .find(|&token| self.tree.tok_kind[token as usize] == IDENT)
    }

    /// Whether a token can name a declaration: an identifier that is not a
    /// word Apex reserves, which the lexer reads as an identifier too.
    fn is_name(&self, token: u32) -> bool {
        self.tree.tok_kind[token as usize] == IDENT && !is_reserved_word(self.token_text(token))
    }

    /// The name a declaration node gives: its first identifier, unless that
    /// is a reserved word, which names nothing (never the word after it).
    fn declared_name(&self, node: NodeId) -> Option<u32> {
        self.name_token(node).filter(|&token| self.is_name(token))
    }

    /// The first token that is not trivia from `token` on; `None` at the end.
    fn next_token(&self, mut token: u32) -> Option<u32> {
        let count = self.tree.token_count() as u32;
        while token < count && self.tree.tok_kind[token as usize].is_trivia() {
            token += 1;
        }
        (token < count).then_some(token)
    }

    /// Whether the parser reported an error inside a UTF-16 range.
    fn has_error_between(&self, start: u32, end: u32) -> bool {
        self.tree
            .has_error_between(self.utf16.to_byte(start), self.utf16.to_byte(end))
    }

    /// A node's range without trivia at either end, in UTF-16: where a
    /// declaration starts and ends.
    fn range(&self, node: NodeId) -> (u32, u32) {
        let (start, end) = self.tree.trimmed_token_range(node);
        (
            self.utf16.to_utf16(self.tree.tok_start[start as usize]),
            self.utf16.to_utf16(self.tree.tok_start[end as usize]),
        )
    }

    /// Types at the top of a file. Core finds a type after any statement or
    /// stray token there, so error nodes are searched too.
    fn top_level(&self, node: NodeId, types: &mut Vec<Type>) {
        for child in self.tree.children(node) {
            match self.kind(child) {
                CLASS_DECL | INTERFACE_DECL | ENUM_DECL => self.type_decl(child, None, 1, types),
                TRIGGER_DECL => self.trigger(child, types),
                ERROR => self.top_level(child, types),
                _ => {}
            }
        }
    }

    fn trigger(&self, node: NodeId, types: &mut Vec<Type>) {
        let mut words = self.tokens(node).skip(1);
        let Some(name) = words.next().filter(|&token| self.is_name(token)) else {
            return;
        };
        // Core reads a trigger only with `on` after its name.
        let has_on = words
            .next()
            .is_some_and(|token| self.token_text(token).eq_ignore_ascii_case("on"));
        if !has_on {
            return;
        }
        let target = words.next().filter(|&token| self.is_name(token));
        let (start, end) = self.range(node);
        types.push(Type {
            kind: TypeKind::Trigger,
            name: self.token_text(name).to_string(),
            outer: None,
            modifiers: Vec::new(),
            annotations: Vec::new(),
            super_types: target.map_or_default(|token| vec![self.token_text(token).to_string()]),
            extends_count: 0,
            incomplete_superclass: false,
            incomplete_interfaces: false,
            members: Vec::new(),
            offset: self.offset(name),
            start,
            end,
            has_syntax_errors: self.has_error_between(start, end),
        });
    }

    fn type_decl(&self, node: NodeId, outer: Option<&str>, depth: usize, types: &mut Vec<Type>) {
        let kind = match self.kind(node) {
            CLASS_DECL => TypeKind::Class,
            INTERFACE_DECL => TypeKind::Interface,
            _ => TypeKind::Enum,
        };
        // The keyword is the first direct token; the name must follow it.
        let mut words = self.tokens(node);
        let _keyword = words.next();
        let Some(name) = words.next().filter(|&token| self.is_name(token)) else {
            return;
        };
        let name_text = self.token_text(name).to_string();
        let (modifiers, annotations) = self.head(node);

        let mut super_types = Vec::new();
        let mut extends_count = 0;
        let mut incomplete_superclass = false;
        let mut incomplete_interfaces = false;
        for clause in self.tree.children(node) {
            let clause_kind = self.kind(clause);
            if matches!(clause_kind, EXTENDS_CLAUSE | IMPLEMENTS_CLAUSE) {
                // Core stops at the first type it cannot read, which then
                // follows the last one read, so the clause does not end there.
                let mut last_read = None;
                for child in self
                    .tree
                    .children(clause)
                    .filter(|&child| self.kind(child) == TYPE_REF)
                {
                    let Some(text) = self.type_text(child) else {
                        break;
                    };
                    super_types.push(text);
                    // The parser reads `extends` only before `implements`.
                    if clause_kind == EXTENDS_CLAUSE {
                        extends_count += 1;
                    }
                    last_read = Some(child);
                }
                let is_cut = !last_read.is_some_and(|last| self.ends(clause, last));
                if clause_kind == EXTENDS_CLAUSE && kind == TypeKind::Class {
                    incomplete_superclass |= is_cut;
                } else {
                    incomplete_interfaces |= is_cut;
                }
            }
        }

        // Reserve this type's place, so it precedes the inner types of its body.
        let slot = types.len();
        let (start, end) = self.range(node);
        types.push(Type {
            kind,
            name: name_text.clone(),
            outer: outer.map(str::to_string),
            modifiers,
            annotations,
            super_types,
            extends_count,
            incomplete_superclass,
            incomplete_interfaces,
            members: Vec::new(),
            offset: self.offset(name),
            start,
            end,
            has_syntax_errors: self.has_error_between(start, end),
        });

        let members = if let Some(body) = self.child(node, ENUM_BODY) {
            self.enum_values(body)
        } else if let Some(body) = self.child(node, CLASS_BODY) {
            self.members(body, &name_text, depth, types)
        } else {
            Vec::new()
        };
        types[slot].members = members;
    }

    fn enum_values(&self, body: NodeId) -> Vec<Member> {
        self.tokens(body)
            .filter(|&token| self.is_name(token))
            .map(|token| {
                let (start, end) = self.tree.tok_range(token);
                Member {
                    kind: MemberKind::EnumValue,
                    name: self.token_text(token).to_string(),
                    type_name: String::new(),
                    params: Vec::new(),
                    incomplete: false,
                    modifiers: Vec::new(),
                    annotations: Vec::new(),
                    offset: self.utf16.to_utf16(start),
                    start: self.utf16.to_utf16(start),
                    end: self.utf16.to_utf16(end),
                    doc: None,
                }
            })
            .collect()
    }

    fn members(
        &self,
        body: NodeId,
        type_name: &str,
        depth: usize,
        types: &mut Vec<Type>,
    ) -> Vec<Member> {
        let mut members = Vec::new();
        for node in self.tree.children(body) {
            match self.kind(node) {
                CLASS_DECL | INTERFACE_DECL | ENUM_DECL => {
                    if depth < MAX_CLASS_DEPTH {
                        self.type_decl(node, Some(type_name), depth + 1, types);
                    }
                }
                CONSTRUCTOR_DECL => {
                    // Core takes `Name(` for a constructor only with the type's own name.
                    let Some(name) = self.declared_name(node) else {
                        continue;
                    };
                    if !self.token_text(name).eq_ignore_ascii_case(type_name) {
                        continue;
                    }
                    members.push(self.member(
                        node,
                        MemberKind::Constructor,
                        name,
                        String::new(),
                        self.range(node),
                    ));
                }
                METHOD_DECL | PROPERTY_DECL => {
                    let (Some(type_text), Some(name)) = (
                        self.child(node, TYPE_REF)
                            .and_then(|type_ref| self.type_text(type_ref)),
                        self.declared_name(node),
                    ) else {
                        continue;
                    };
                    let kind = if self.kind(node) == METHOD_DECL {
                        MemberKind::Method
                    } else {
                        MemberKind::Property
                    };
                    members.push(self.member(node, kind, name, type_text, self.range(node)));
                }
                FIELD_DECL => {
                    let Some(type_text) = self
                        .child(node, TYPE_REF)
                        .and_then(|type_ref| self.type_text(type_ref))
                    else {
                        continue;
                    };
                    // The first named declarator starts with the declaration
                    // and the last ends with it: one alone spans it all, and
                    // several do not overlap.
                    let (start, end) = self.range(node);
                    let named: Vec<(NodeId, u32)> = self
                        .tree
                        .children(node)
                        .filter(|&child| self.kind(child) == DECLARATOR)
                        .filter_map(|declarator| {
                            Some((declarator, self.declared_name(declarator)?))
                        })
                        .collect();
                    let last = named.len().saturating_sub(1);
                    for (index, &(declarator, name)) in named.iter().enumerate() {
                        let own = self.range(declarator);
                        let range = (
                            if index == 0 { start } else { own.0 },
                            if index == last { end } else { own.1 },
                        );
                        members.push(self.member(
                            node,
                            MemberKind::Field,
                            name,
                            type_text.clone(),
                            range,
                        ));
                    }
                }
                _ => {}
            }
        }
        members
    }

    fn member(
        &self,
        node: NodeId,
        kind: MemberKind,
        name: u32,
        type_name: String,
        (start, end): (u32, u32),
    ) -> Member {
        let (modifiers, annotations) = self.head(node);
        let (params, incomplete) = match kind {
            MemberKind::Method | MemberKind::Constructor => self.params(node),
            _ => (Vec::new(), false),
        };
        Member {
            kind,
            name: self.token_text(name).to_string(),
            type_name,
            params,
            incomplete,
            modifiers,
            annotations,
            offset: self.offset(name),
            start,
            end,
            doc: self.doc_before(node),
        }
    }

    /// The parameters read, and whether the list is incomplete: unless it is
    /// `(`, parameters with a type and a name separated by single commas, and
    /// `)`, in that order, the parser recovered from it.
    fn params(&self, node: NodeId) -> (Vec<Param>, bool) {
        let Some(list) = self.child(node, PARAM_LIST) else {
            return (Vec::new(), true);
        };
        let mut params = Vec::new();
        let mut incomplete = false;
        // After `(` or a comma a parameter is due; nothing may follow `)`.
        let (mut is_param_due, mut is_closed) = (true, false);
        let mut children = self.tree.children(list).peekable();
        let mut tokens = self.tokens(list).peekable();
        loop {
            let is_child_next = match (children.peek(), tokens.peek()) {
                (Some(&child), Some(&token)) => {
                    self.tree.node_range(child).0 < self.tree.tok_range(token).0
                }
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (None, None) => break,
            };
            if is_child_next {
                let Some(child) = children.next() else { break };
                incomplete |= is_closed || !is_param_due;
                match self.param(child) {
                    Some(param) if self.ends_param(list, child) => params.push(param),
                    None if !self.has_reserved_type(child) => incomplete = true,
                    // The next member read into an unclosed list: no
                    // parameter is followed by `(`, `;` or `{`, or has a
                    // reserved word for its type. Nothing after it is one.
                    _ => return (params, true),
                }
                is_param_due = false;
                continue;
            }
            let Some(token) = tokens.next() else { break };
            match self.tree.tok_kind[token as usize] {
                L_PAREN => incomplete |= is_closed || !params.is_empty(),
                COMMA => {
                    incomplete |= is_closed || is_param_due;
                    is_param_due = true;
                }
                R_PAREN => {
                    incomplete |= is_closed || (is_param_due && !params.is_empty());
                    is_closed = true;
                }
                _ => incomplete = true,
            }
        }
        (params, incomplete || !is_closed)
    }

    /// Whether what follows a parameter is what may follow one: a comma, `)`,
    /// or the end of its list where nothing it could belong to follows, as
    /// when the text ends or the list stops before a reserved word.
    fn ends_param(&self, list: NodeId, param: NodeId) -> bool {
        let Some(next) = self.next_token(self.tree.node_tok_end[param as usize]) else {
            return true;
        };
        match self.tree.tok_kind[next as usize] {
            COMMA | R_PAREN => true,
            L_PAREN | SEMI | L_BRACE => false,
            _ => next >= self.tree.node_tok_end[list as usize],
        }
    }

    /// Whether a parameter's type starts with a reserved word, as `void`.
    fn has_reserved_type(&self, param: NodeId) -> bool {
        self.child(param, TYPE_REF).is_some_and(|type_ref| {
            let (first, end) = self.tree.trimmed_token_range(type_ref);
            first < end && is_reserved_word(self.token_text(first))
        })
    }

    /// A parameter with its type and name; `None` for anything else.
    fn param(&self, node: NodeId) -> Option<Param> {
        if self.kind(node) != PARAM {
            return None;
        }
        if self.has_reserved_type(node) {
            return None;
        }
        let type_name = self.type_text(self.child(node, TYPE_REF)?)?;
        let name = self.declared_name(node)?;
        Some(Param {
            name: self.token_text(name).to_string(),
            type_name,
        })
    }

    /// Modifiers and annotations of a declaration, from its `MODIFIERS` node.
    fn head(&self, node: NodeId) -> (Vec<String>, Vec<Annotation>) {
        let mut modifiers = Vec::new();
        let mut annotations = Vec::new();
        let Some(head) = self.child(node, MODIFIERS) else {
            return (modifiers, annotations);
        };

        // Annotations are child nodes and modifiers direct tokens; each list
        // keeps its own source order, so they are read separately.
        let mut words = self
            .tokens(head)
            .map(|token| self.token_text(token).to_ascii_lowercase());
        while let Some(word) = words.next() {
            if matches!(word.as_str(), "with" | "without" | "inherited") {
                // The parser groups these only when `sharing` follows.
                words.next();
                modifiers.push(format!("{word} sharing"));
            } else {
                modifiers.push(word);
            }
        }
        for annotation in self.tree.children(head) {
            if self.kind(annotation) == ANNOTATION {
                annotations.push(self.annotation(annotation));
            }
        }
        (modifiers, annotations)
    }

    fn annotation(&self, node: NodeId) -> Annotation {
        // Core reads one word after `@`.
        let name = self
            .name_token(node)
            .map_or_default(|token| self.token_text(token).to_string());
        let args = self
            .child(node, ANNOTATION_ARGS)
            .map_or_else(String::new, |group| {
                let first = self.tree.node_first_tok[group as usize];
                let last = self.tree.node_tok_end[group as usize] - 1;
                let from = self.tree.tok_range(first).1 as usize;
                let to = if last > first {
                    self.tree.tok_range(last).0 as usize
                } else {
                    from
                };
                self.text[from..to].trim().to_string()
            });
        Annotation { name, args }
    }

    /// A type reference as written, without whitespace or comments; none
    /// when a `<` is never closed, which is no type (never a guess at one).
    fn type_text(&self, node: NodeId) -> Option<String> {
        let is_closed = (node + 1..self.tree.node_end[node as usize])
            .all(|inner| self.kind(inner) != TYPE_ARGS || self.last_token_kind(inner) == Some(GT));
        if !is_closed {
            return None;
        }
        let first = self.tree.node_first_tok[node as usize];
        let end = self.tree.node_tok_end[node as usize];
        let mut written = String::new();
        for token in first..end {
            if !self.tree.tok_kind[token as usize].is_trivia() {
                written.push_str(self.token_text(token));
            }
        }
        Some(written)
    }

    /// Whether `inner` ends `node`: nothing but trivia follows it there.
    fn ends(&self, node: NodeId, inner: NodeId) -> bool {
        (self.tree.node_tok_end[inner as usize]..self.tree.node_tok_end[node as usize])
            .all(|token| self.tree.tok_kind[token as usize].is_trivia())
    }

    fn last_token_kind(&self, node: NodeId) -> Option<SyntaxKind> {
        let first = self.tree.node_first_tok[node as usize];
        (first..self.tree.node_tok_end[node as usize])
            .rev()
            .map(|token| self.tree.tok_kind[token as usize])
            .find(|kind| !kind.is_trivia())
    }

    /// The closest block comment among the trivia directly before a node.
    fn doc_before(&self, node: NodeId) -> Option<(u32, u32)> {
        let mut token = self.tree.node_first_tok[node as usize];
        while token > 0 {
            token -= 1;
            match self.tree.tok_kind[token as usize] {
                BLOCK_COMMENT => {
                    let (start, end) = self.tree.tok_range(token);
                    return Some((self.utf16.to_utf16(start), self.utf16.to_utf16(end)));
                }
                WHITESPACE | LINE_COMMENT => {}
                _ => return None,
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{DescribedField, MemberKind, describe, describe_all, extract};

    fn members(text: &str) -> Vec<(String, Vec<String>)> {
        extract(text)
            .types
            .into_iter()
            .map(|t| (t.name, t.members.into_iter().map(|m| m.name).collect()))
            .collect()
    }

    #[test]
    fn keeps_later_members_after_a_stray_annotation_sign() {
        let text = "class C {\n void a() {\n x = 1; @\n }\n void b() {}\n void c() {}\n}";
        assert_eq!(
            members(text),
            [("C".into(), vec!["a".into(), "b".into(), "c".into()])]
        );
    }

    #[test]
    fn reads_a_member_after_a_missing_brace() {
        let text = "class C {\n void a() {\n x = 1;\n\n public void b() {}\n}";
        assert_eq!(members(text), [("C".into(), vec!["a".into(), "b".into()])]);
    }

    #[test]
    fn invents_no_field_from_a_method_without_a_return_type() {
        // Core reads `Integer x` as a field here, which then hides `b`.
        let text = "class C {\n notTheName(Integer x) {}\n void b() {}\n}";
        assert_eq!(members(text), [("C".into(), vec!["b".into()])]);
    }

    #[test]
    fn gives_no_type_for_an_unclosed_type_argument_list() {
        let text = "class C {\n Map<String, Integer x;\n List<Id> ids;\n}";
        assert_eq!(members(text), [("C".into(), vec!["ids".into()])]);
    }

    #[test]
    fn marks_a_type_the_parser_reported_an_error_in() {
        let flags = |text: &str| -> Vec<(String, bool)> {
            extract(text)
                .types
                .into_iter()
                .map(|found| (found.name, found.has_syntax_errors))
                .collect()
        };
        let named = |pairs: &[(&str, bool)]| -> Vec<(String, bool)> {
            pairs
                .iter()
                .map(|&(name, flag)| (name.to_owned(), flag))
                .collect()
        };
        assert_eq!(flags("class A { void m() {} }"), named(&[("A", false)]));
        assert_eq!(
            flags("class A { void m() { if (x { } }"),
            named(&[("A", true)])
        );
        // An error in an inner type is inside the outer one too.
        assert_eq!(
            flags("class A { class B { void m() { x = ; } } void n() {} }"),
            named(&[("A", true), ("B", true)])
        );
        assert_eq!(
            flags("class A { class B { void m() { x = ; } } class C {} }"),
            named(&[("A", true), ("B", true), ("C", false)])
        );
        // A declarator with `=` and nothing after it.
        for empty in [
            "void m() { Integer x = ; }",
            "void m() { Integer a = 1, b = ; }",
            "void m() { for (Integer i = ; i < 1; i++) {} }",
            "Integer x = ;",
        ] {
            assert_eq!(
                flags(&format!("class A {{ {empty} }}")),
                named(&[("A", true)]),
                "{empty}"
            );
        }
        assert_eq!(
            flags("class A { Integer a, b = 1; void m() { Integer x = 1, y; } }"),
            named(&[("A", false)])
        );
        // Left unclosed at the end of the text.
        assert_eq!(flags("class A { void m() {"), named(&[("A", true)]));
        // Not serialized when false, so earlier recordings stay the same.
        let json = serde_json::to_string(&extract("class A {}").types[0]).expect("json");
        assert!(!json.contains("hasSyntaxErrors"), "{json}");
    }

    #[test]
    fn marks_a_supertype_list_that_is_cut_off() {
        // The types read, and whether the superclass or the interfaces were
        // cut off.
        let read = |text: &str| {
            let first = &extract(text).types[0];
            (
                first.super_types.clone(),
                first.incomplete_superclass,
                first.incomplete_interfaces,
            )
        };
        let types =
            |names: &[&str]| -> Vec<String> { names.iter().map(|&name| name.to_owned()).collect() };

        // Finished lists.
        assert_eq!(read("class A {}"), (types(&[]), false, false));
        assert_eq!(
            read("class A extends B implements C, D<E> {}"),
            (types(&["B", "C", "D<E>"]), false, false)
        );
        assert_eq!(
            read("trigger T on Account (before insert) {}"),
            (types(&["Account"]), false, false)
        );
        // A trailing comma: another interface may still be typed.
        assert_eq!(
            read("class A extends Base implements Runner, {}"),
            (types(&["Base", "Runner"]), false, true)
        );
        assert_eq!(
            read("interface I extends J, {}"),
            (types(&["J"]), false, true)
        );
        // A clause that ends in its keyword.
        assert_eq!(read("class A extends {}"), (types(&[]), true, false));
        assert_eq!(read("interface I extends {}"), (types(&[]), false, true));
        assert_eq!(
            read("class A extends B implements {}"),
            (types(&["B"]), false, true)
        );
        // A type argument list never closed is no type.
        assert_eq!(read("class A extends B< {}"), (types(&[]), true, false));
        assert_eq!(
            read("class A implements B, C< {}"),
            (types(&["B"]), false, true)
        );
    }

    #[test]
    fn marks_a_parameter_list_recovered_from_unfinished_text() {
        let signatures = |text: &str| -> Vec<(String, Vec<String>, bool)> {
            extract(text).types[0]
                .members
                .iter()
                .map(|m| {
                    let params = m.params.iter().map(|p| p.name.clone()).collect();
                    (m.name.clone(), params, m.incomplete)
                })
                .collect()
        };
        let signature = |name: &str, params: &[&str], incomplete| {
            let params = params.iter().map(|&p| p.to_owned()).collect();
            (name.to_owned(), params, incomplete)
        };

        // Not closed.
        assert_eq!(
            signatures("class C {\n void m(Integer a, }"),
            [signature("m", &["a"], true)]
        );
        // A parameter followed by what no parameter is: none from there on.
        assert_eq!(
            signatures("class C {\n void m(Integer a; void n() {}\n}"),
            [signature("m", &[], true), signature("n", &[], false)]
        );
        // Closed, with a parameter that could not be read.
        assert_eq!(
            signatures("class C { void m(Integer a, String) {} }"),
            [signature("m", &["a"], true)]
        );
        assert_eq!(
            signatures("class C { void m(Integer a,) {} }"),
            [signature("m", &["a"], true)]
        );
        // A missing comma, balanced by a trailing one: only the parameters
        // before it, as `a` may be the start of something else.
        assert_eq!(
            signatures("class C { void m(Integer a String b,) {} }"),
            [signature("m", &[], true)]
        );
        assert_eq!(
            signatures("class C { void m(, Integer a) {} void n(Integer a,, String b) {} }"),
            [
                signature("m", &["a"], true),
                signature("n", &["a", "b"], true)
            ]
        );
        assert_eq!(
            signatures("class C { void m(Map<String, Integer a) {} }"),
            [signature("m", &[], true)]
        );
        // Finished.
        assert_eq!(
            signatures("class C { C(final Integer a, List<String> b) {} void m() {} Integer f; }"),
            [
                signature("C", &["a", "b"], false),
                signature("m", &[], false),
                signature("f", &[], false)
            ]
        );
    }

    #[test]
    fn ends_a_truncated_type_at_its_last_token() {
        // Core gives `end: 0` here: its parameter reader steps past the last token.
        let text = "class Half {\n public List<String> b(Map<String,";
        let facts = extract(text);
        assert_eq!(facts.types[0].end as usize, text.len());
    }

    #[test]
    fn counts_offsets_in_utf16_code_units() {
        let text = "/** é 😀 */\nclass C { /** ü */ Integer x; }";
        let facts = extract(text);
        let utf16: Vec<u16> = text.encode_utf16().collect();
        let at = |offset: u32| String::from_utf16_lossy(&utf16[offset as usize..=offset as usize]);
        assert_eq!(at(facts.types[0].offset), "C");
        let member = &facts.types[0].members[0];
        assert_eq!(
            (member.kind, at(member.offset)),
            (MemberKind::Field, "x".to_string())
        );
        let (start, end) = member.doc.unwrap();
        assert_eq!(
            String::from_utf16_lossy(&utf16[start as usize..end as usize]),
            "/** ü */"
        );
    }

    #[test]
    fn survives_deep_nesting() {
        let depth = 20_000;
        let text = format!(
            "class C {{ void m() {{ {}{} }} }}",
            "(".repeat(depth),
            ")".repeat(depth)
        );
        assert_eq!(members(&text), [("C".into(), vec!["m".into()])]);
        let classes = format!("{}{}", "class A { ".repeat(depth), "}".repeat(depth));
        assert_eq!(extract(&classes).types.len(), super::MAX_CLASS_DEPTH);
    }

    /// `describe`'s answer as read from `extract`'s facts.
    fn from_facts(text: &str) -> Option<(String, u32, Vec<DescribedField>)> {
        let first = extract(text).types.into_iter().next()?;
        let fields = first
            .members
            .into_iter()
            .filter(|m| m.kind == MemberKind::Field)
            .map(|m| DescribedField(m.name, m.type_name, m.offset))
            .collect();
        Some((first.name, first.offset, fields))
    }

    #[test]
    fn describes_the_first_type_and_its_fields_as_the_facts_do() {
        let texts = [
            // As the Salesforce extension writes a describe.
            "// generated\nglobal class Account {\n    global Id Id;\n    global String Name;\n    global List<Contact> Contacts;\n    global Account Parent;\n\n    global Account () \n    {\n    }\n}\n",
            "public class C {\n Integer a, b;\n public String p { get; set; }\n void m() {}\n class Inner { Integer i; }\n static final Map<Id, List<String>> byId;\n}",
            "/* é ünïcödé */ class Ü { String é; }",
            "trigger T on Account (before insert) { Integer x; }",
            "enum E { A, B }",
            "class Half {\n public List<String> b(Map<String,",
            "",
            "x = 1;",
        ];
        for text in texts {
            let described = describe(text).map(|d| (d.name, d.offset, d.fields));
            assert_eq!(described, from_facts(text), "{text:?}");
        }
        let all: Vec<_> = describe_all(&texts)
            .into_iter()
            .map(|d| d.map(|d| (d.name, d.offset, d.fields)))
            .collect();
        let each: Vec<_> = texts.iter().map(|text| from_facts(text)).collect();
        assert_eq!(all, each);
        assert_eq!(describe(texts[0]).map(|d| d.fields.len()), Some(4));
    }
}
