//! Open documents: the texts an editor holds, each kept with its syntax tree
//! across requests and changed in place as the editor reports edits.
//!
//! Changes are ranges of UTF-16 code units, applied in order, or a whole new
//! text. The caller turns LSP's line and character positions into offsets
//! with the very text document it keeps, so the two cannot read a position
//! differently: LSP's text documents update their line index as edits come,
//! and after an edit that joins `\r` and `\n` it no longer agrees with a
//! fresh count. Each range edit re-parses only the block it lies in when it
//! can ([`incremental::edit`]). After every change
//! the store re-reads the document's facts and says what moved: the facts at
//! all, the declared interface, or what generated declarations show (the
//! interface, each declaration's line and column, and its doc comment).
//!
//! A change that cannot be applied exactly (an unknown document, a version
//! that is not newer, an offset past the end or inside a surrogate pair)
//! closes the document
//! and fails, so that the caller opens it again with its whole text rather
//! than keep a copy that may differ from the editor's.

use std::collections::HashMap;
use std::fmt;

use rustc_hash::FxBuildHasher;

use crate::facts::{self, Facts, Member, Type};
use crate::positions::{self, CompletionSyntax, PositionSyntax};
use crate::syntax::Document;
use crate::syntax::incremental::{self, Reparse, SyntaxDelta};
use crate::syntax::kinds::SyntaxKind::{
    self, CLASS_DECL, CONSTRUCTOR_DECL, DECLARATOR, ENUM_DECL, FIELD_DECL, IDENT, INTERFACE_DECL,
    METHOD_DECL, PROPERTY_DECL, TRIGGER_DECL,
};
use crate::syntax::tree::{NO_NODE, NodeId, Tree, parse_tree};

/// One content change of `textDocument/didChange`, with its range as offsets.
#[derive(Debug, Clone, Copy)]
pub struct Change<'a> {
    /// The UTF-16 range replaced, start first, or `None` for the whole text.
    pub range: Option<(u32, u32)>,
    /// The new text of the range.
    pub text: &'a str,
}

/// Why a change was refused. The document is closed by then.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeError {
    /// No document is open under that name.
    NotOpen,
    /// The version is not newer than the document's.
    StaleVersion {
        /// The document's version.
        current: i32,
    },
    /// A range ends before it starts or past the text's end.
    OutOfRange,
    /// An offset falls between the two halves of a surrogate pair.
    InsideCharacter,
}

impl fmt::Display for ChangeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ChangeError::NotOpen => write!(f, "the document is not open"),
            ChangeError::StaleVersion { current } => {
                write!(f, "the version is not newer than {current}")
            }
            ChangeError::OutOfRange => write!(f, "a range is outside the text"),
            ChangeError::InsideCharacter => {
                write!(f, "an offset falls inside a surrogate pair")
            }
        }
    }
}

impl std::error::Error for ChangeError {}

/// What a change did to a document.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Changed {
    /// Edits that re-parsed one block.
    pub block_reparses: u32,
    /// Edits that re-parsed the whole text.
    pub full_reparses: u32,
    /// Whether the facts differ in any way, offsets and identifiers included.
    pub facts: bool,
    /// Whether the declared types and members differ, apart from where they are.
    pub interface: bool,
    /// Whether what generated declarations show differs: the interface, a
    /// declaration's line or column, or a doc comment's text.
    pub declarations: bool,
    /// Edits whose tree differed from a fresh parse, when verifying; the fresh
    /// tree replaced it.
    pub mismatches: u32,
    /// Exact provenance when this notification contained one valid range edit.
    pub syntax_delta: Option<SyntaxDelta>,
}

/// A declaration around an offset, as [`Documents::enclosing`] lists them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Declaration {
    /// `class`, `interface`, `enum`, `trigger`, `method`, `constructor`,
    /// `property` or `field`.
    pub kind: &'static str,
    /// Its name; empty when the source has none yet.
    pub name: String,
    /// Offset of the name, or of the declaration when it has none.
    pub name_offset: u32,
    /// Where the declaration starts, trivia before it excluded.
    pub start: u32,
    /// Where its last token ends.
    pub end: u32,
}

/// Where generated declarations put things and what doc comments say: with
/// the interface, what decides whether they change. Lines are counted at
/// `\n` only, as core counts them for declarations.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct DeclarationView {
    /// Line and column of each type's name and end, and of each member's name,
    /// in the order of the facts.
    positions: Vec<(u32, u32)>,
    /// Each member's doc comment, in order; empty without one.
    docs: Vec<String>,
}

struct OpenDocument {
    doc: Document,
    version: i32,
    facts: Facts,
    view: DeclarationView,
}

/// The documents an editor has open, by name.
#[derive(Default)]
pub struct Documents {
    open: HashMap<String, OpenDocument, FxBuildHasher>,
    verify: bool,
}

impl Documents {
    /// An empty store. With `verify`, every edit's tree is compared with a
    /// fresh parse and replaced by it when they differ: a check for tests and
    /// debugging, which costs a full parse per edit.
    #[must_use]
    pub fn new(verify: bool) -> Documents {
        Documents {
            open: HashMap::default(),
            verify,
        }
    }

    /// Opens a document, or replaces one open under the same name.
    pub fn open(&mut self, name: &str, version: i32, text: String) {
        let doc = Document::open(text);
        let facts = facts::extract_from(&doc.text, &doc.tree, &doc.utf16);
        let view = declaration_view(&facts, &doc);
        self.open.insert(
            name.to_string(),
            OpenDocument {
                doc,
                version,
                facts,
                view,
            },
        );
    }

    /// Applies one notification's changes, in order, and gives the document
    /// `version`.
    ///
    /// # Errors
    ///
    /// When the document is not open, the version is not newer, or a range is
    /// outside the text or splits a surrogate pair; the document is closed then.
    pub fn change(
        &mut self,
        name: &str,
        version: i32,
        changes: &[Change<'_>],
    ) -> Result<Changed, ChangeError> {
        let verify = self.verify;
        let open = self.open.get_mut(name).ok_or(ChangeError::NotOpen)?;
        let applied = if version > open.version {
            apply(open, changes, verify)
        } else {
            Err(ChangeError::StaleVersion {
                current: open.version,
            })
        };
        let Ok(mut outcome) = applied else {
            self.open.remove(name);
            return applied;
        };

        open.version = version;
        let facts = facts::extract_from(&open.doc.text, &open.doc.tree, &open.doc.utf16);
        let view = declaration_view(&facts, &open.doc);
        outcome.facts = facts != open.facts;
        outcome.interface = outcome.facts && !same_interface(&facts, &open.facts);
        outcome.declarations = outcome.interface || view != open.view;
        open.facts = facts;
        open.view = view;
        Ok(outcome)
    }

    /// Closes a document; false when it was not open.
    pub fn close(&mut self, name: &str) -> bool {
        self.open.remove(name).is_some()
    }

    /// The document's version, when it is open.
    #[must_use]
    pub fn version(&self, name: &str) -> Option<i32> {
        self.open.get(name).map(|open| open.version)
    }

    /// The document's text, when it is open.
    #[must_use]
    pub fn text(&self, name: &str) -> Option<&str> {
        self.open.get(name).map(|open| open.doc.text.as_str())
    }

    /// The document's facts, when it is open.
    #[must_use]
    pub fn facts(&self, name: &str) -> Option<&Facts> {
        self.open.get(name).map(|open| &open.facts)
    }

    /// The document's syntax errors as UTF-16 offsets and messages, in order.
    #[must_use]
    pub fn diagnostics(&self, name: &str) -> Option<Vec<(u32, &'static str)>> {
        let open = self.open.get(name)?;
        let mut errors: Vec<_> = open
            .doc
            .tree
            .errors
            .iter()
            .map(|&(offset, message)| (open.doc.utf16.to_utf16(offset), message))
            .collect();
        errors.sort_unstable();
        Some(errors)
    }

    /// The declarations around a UTF-16 offset, innermost first: members and
    /// the types that hold them. The offset belongs to the token it starts
    /// or lies in.
    #[must_use]
    pub fn enclosing(&self, name: &str, offset: u32) -> Option<Vec<Declaration>> {
        let open = self.open.get(name)?;
        let doc = &open.doc;
        let byte = doc.utf16.to_byte(offset);
        let mut found = Vec::new();
        let Some(token) = doc.tree.token_at(byte) else {
            return Some(found);
        };
        let mut node = doc.tree.token_parent(token);
        while node != NO_NODE {
            if let Some(kind) = declaration_kind(doc.tree.node_kind[node as usize]) {
                found.push(declaration(doc, node, kind, byte));
            }
            node = doc.tree.node_parent[node as usize];
        }
        Some(found)
    }

    /// What completion and signature help need to know at a UTF-16 offset of
    /// a document, with every range in UTF-16: `None` unless the document is
    /// open at exactly `version`, or past its end.
    #[must_use]
    pub fn position_syntax(&self, name: &str, version: i32, offset: u32) -> Option<PositionSyntax> {
        let open = self.open.get(name)?;
        let doc = &open.doc;
        if open.version != version || offset > doc.utf16.len_utf16() {
            return None;
        }
        let mut syntax = positions::position_syntax(doc, doc.utf16.to_byte(offset));
        let utf16 =
            |(start, end): positions::Range| (doc.utf16.to_utf16(start), doc.utf16.to_utf16(end));
        match &mut syntax.completion {
            CompletionSyntax::Member { receiver } => *receiver = utf16(*receiver),
            CompletionSyntax::SoqlField {
                object,
                relationship_of,
                ..
            } => {
                *object = object.map(utf16);
                *relationship_of = relationship_of.map(utf16);
            }
            CompletionSyntax::SoqlObject { outer_object, .. } => {
                *outer_object = outer_object.map(utf16);
            }
            CompletionSyntax::Argument | CompletionSyntax::Statement | CompletionSyntax::None => {}
        }
        if let Some(call) = &mut syntax.call {
            call.name = utf16(call.name);
            call.type_range = call.type_range.map(utf16);
            call.open = doc.utf16.to_utf16(call.open);
        }
        Some(syntax)
    }

    /// What a name at a UTF-16 offset stands for in SOQL, or `None` unless
    /// the document is open at exactly `version` and the offset lies in an
    /// inline query. The caller knows the version it asked for, so `None`
    /// then means only "not in a query", as core's `soqlAt` answers
    /// `undefined`.
    #[must_use]
    pub fn soql_place(
        &self,
        name: &str,
        version: i32,
        offset: u32,
    ) -> Option<positions::soql::SoqlPlace> {
        let open = self.open.get(name)?;
        let doc = &open.doc;
        if open.version != version || offset > doc.utf16.len_utf16() {
            return None;
        }
        positions::soql::soql_place(doc, doc.utf16.to_byte(offset))
    }

    /// How many documents are open.
    #[must_use]
    pub fn len(&self) -> usize {
        self.open.len()
    }

    /// Whether none is.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.open.is_empty()
    }

    /// Bytes the open documents keep: texts, trees and offset maps. Facts
    /// are not counted.
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        self.open.values().map(|open| open.doc.heap_bytes()).sum()
    }
}

/// Applies each change in turn; the facts are left to the caller.
fn apply(
    open: &mut OpenDocument,
    changes: &[Change<'_>],
    verify: bool,
) -> Result<Changed, ChangeError> {
    let mut outcome = Changed::default();
    for change in changes {
        let Some((from, to)) = change.range else {
            open.doc = Document::open(change.text.to_string());
            outcome.full_reparses += 1;
            continue;
        };

        if to < from || to > open.doc.utf16.len_utf16() {
            return Err(ChangeError::OutOfRange);
        }
        let start = byte_offset(&open.doc, from)?;
        let end = byte_offset(&open.doc, to)?;
        let (how, delta) = incremental::edit_with_delta(&mut open.doc, start, end, change.text);
        if changes.len() == 1 && !delta.full_reparse {
            outcome.syntax_delta = Some(delta);
        }
        match how {
            Reparse::Block { .. } => outcome.block_reparses += 1,
            Reparse::Full => outcome.full_reparses += 1,
        }

        if verify {
            let fresh = parse_tree(&open.doc.text);
            if !same_tree(&open.doc.tree, &fresh) {
                outcome.mismatches += 1;
                outcome.syntax_delta = None;
                open.doc.tree = fresh;
            }
        }
    }
    Ok(outcome)
}

/// The byte offset of a UTF-16 offset that is not inside a character.
fn byte_offset(doc: &Document, offset: u32) -> Result<u32, ChangeError> {
    let byte = doc.utf16.to_byte(offset);
    if doc.utf16.to_utf16(byte) == offset {
        Ok(byte)
    } else {
        Err(ChangeError::InsideCharacter)
    }
}

/// Line and UTF-16 column of a UTF-16 offset, given where each line starts.
fn line_column(doc: &Document, line_starts: &[u32], offset: u32) -> (u32, u32) {
    let byte = doc.utf16.to_byte(offset);
    let line = line_starts.partition_point(|&start| start <= byte) - 1;
    let line_start = doc.utf16.to_utf16(line_starts[line]);
    (line as u32, offset - line_start)
}

/// What decides generated declarations besides the interface. Their lines
/// are counted as core's `positionAt` counts them, at `\n` only, which is
/// not how LSP counts them.
fn declaration_view(facts: &Facts, doc: &Document) -> DeclarationView {
    let mut newline_starts = vec![0];
    newline_starts.extend(
        (1u32..)
            .zip(doc.text.bytes())
            .filter(|&(_, byte)| byte == b'\n')
            .map(|(after, _)| after),
    );
    let at = |offset| line_column(doc, &newline_starts, offset);
    let mut view = DeclarationView::default();
    for declared in &facts.types {
        view.positions.push(at(declared.offset));
        view.positions.push(at(declared.end));
        for member in &declared.members {
            view.positions.push(at(member.offset));
            view.docs
                .push(member.doc.map_or_else(String::new, |(start, end)| {
                    let (start, end) = (doc.utf16.to_byte(start), doc.utf16.to_byte(end));
                    doc.text[start as usize..end as usize].to_string()
                }));
        }
    }
    view
}

/// Whether two files declare the same types and members, wherever they are.
fn same_interface(a: &Facts, b: &Facts) -> bool {
    let same_member = |x: &Member, y: &Member| {
        x.kind == y.kind
            && x.name == y.name
            && x.type_name == y.type_name
            && x.params == y.params
            && x.modifiers == y.modifiers
            && x.annotations == y.annotations
    };
    let same_type = |x: &Type, y: &Type| {
        x.kind == y.kind
            && x.name == y.name
            && x.outer == y.outer
            && x.modifiers == y.modifiers
            && x.annotations == y.annotations
            && x.super_types == y.super_types
            && x.members.len() == y.members.len()
            && x.members
                .iter()
                .zip(&y.members)
                .all(|(m, n)| same_member(m, n))
    };
    a.types.len() == b.types.len() && a.types.iter().zip(&b.types).all(|(x, y)| same_type(x, y))
}

/// Whether two trees are the same, diagnostics compared as sets in order.
#[must_use]
pub fn same_tree(a: &Tree, b: &Tree) -> bool {
    let sorted = |tree: &Tree| {
        let mut errors = tree.errors.clone();
        errors.sort_unstable();
        errors
    };
    a.tok_kind == b.tok_kind
        && a.tok_start == b.tok_start
        && a.node_kind == b.node_kind
        && a.node_parent == b.node_parent
        && a.node_end == b.node_end
        && a.node_first_tok == b.node_first_tok
        && a.node_tok_end == b.node_tok_end
        && sorted(a) == sorted(b)
}

fn declaration_kind(kind: SyntaxKind) -> Option<&'static str> {
    Some(match kind {
        CLASS_DECL => "class",
        INTERFACE_DECL => "interface",
        ENUM_DECL => "enum",
        TRIGGER_DECL => "trigger",
        METHOD_DECL => "method",
        CONSTRUCTOR_DECL => "constructor",
        PROPERTY_DECL => "property",
        FIELD_DECL => "field",
        _ => return None,
    })
}

fn declaration(doc: &Document, node: NodeId, kind: &'static str, byte: u32) -> Declaration {
    let tree = &doc.tree;
    // A field names each of its declarators: the one holding the offset, else the first.
    let named = if tree.node_kind[node as usize] == FIELD_DECL {
        let mut declarators = tree
            .children(node)
            .filter(|&child| tree.node_kind[child as usize] == DECLARATOR);
        let first = declarators.next();
        std::iter::once(first)
            .flatten()
            .chain(declarators)
            .find(|&d| {
                let (start, end) = tree.node_range(d);
                start <= byte && byte < end
            })
            .or(first)
            .unwrap_or(node)
    } else {
        node
    };
    let mut words = tree
        .direct_tokens(named)
        .filter(|&token| !tree.tok_kind[token as usize].is_trivia());
    // As facts read them: a type's name follows its keyword, which lexes as an
    // identifier; a member's is its first identifier outside its type and head.
    let name = if matches!(kind, "class" | "interface" | "enum" | "trigger") {
        words.nth(1)
    } else {
        words.next()
    }
    .filter(|&token| tree.tok_kind[token as usize] == IDENT);

    let first = tree.node_first_tok[node as usize];
    let mut last = tree.node_tok_end[node as usize];
    while last > first && tree.tok_kind[last as usize - 1].is_trivia() {
        last -= 1;
    }
    let mut start_token = first;
    while start_token < last && tree.tok_kind[start_token as usize].is_trivia() {
        start_token += 1;
    }
    let start = doc.utf16.to_utf16(tree.tok_start[start_token as usize]);
    Declaration {
        kind,
        name: name.map_or_else(String::new, |token| {
            tree.text_of(&doc.text, token).to_string()
        }),
        name_offset: name.map_or(start, |token| {
            doc.utf16.to_utf16(tree.tok_start[token as usize])
        }),
        start,
        end: doc.utf16.to_utf16(tree.tok_start[last as usize]),
    }
}

#[cfg(test)]
mod tests;
