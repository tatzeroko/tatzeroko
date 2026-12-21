//! What completion and signature help need to know about one position of a
//! document, read from its tree: core's `PositionSyntax`
//! (`packages/core/src/syntax/positions.ts`), which answers alike from
//! core's own reading. Ranges are UTF-8 bytes here; [`crate::documents`]
//! gives them in UTF-16.
//!
//! The answer is read as core reads it: through core's tokens, in which
//! punctuation is one character each and comments are not tokens. This tree
//! joins `?.`, `!=` and the like into one token and keeps trivia, so
//! [`Lexeme`]s split the one and skip the other. Where the trees differ is
//! where this one recovers from half-typed code differently; the answer then
//! follows this tree.

use crate::syntax::Document;
use crate::syntax::kinds::SyntaxKind::{
    self, ACCESSOR, ARG_LIST, BIND, BLOCK, BLOCK_COMMENT, CALL_EXPR, COMMA, CONSTRUCTOR_DECL,
    DECLARATOR, EOF, EQ, FIELD_DECL, FIELD_EXPR, IDENT, INITIALIZER, L_PAREN, LINE_COMMENT,
    METHOD_DECL, NEW_EXPR, NUMBER, PARAM_LIST, R_BRACE, R_BRACK, R_PAREN, SOQL_CLAUSE, SOQL_EXPR,
    SOQL_SUBQUERY, STRING, TRIGGER_DECL, TYPE_REF,
};
use crate::syntax::tree::{NO_NODE, NodeId, Tree};

/// A range of the text: start inclusive, end exclusive.
pub type Range = (u32, u32);

/// The innermost call whose argument list holds a position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallSyntax {
    /// Whether it is `new T(`.
    pub is_new: bool,
    /// The callee's name; for `new`, the type's last token.
    pub name: Range,
    /// For `new`, the type's dotted names, when it ends in a name.
    pub type_range: Option<Range>,
    /// Where its `(` starts.
    pub open: u32,
    /// Zero-based index of the argument the position is in.
    pub active_parameter: u32,
    /// Whether its `)` is there.
    pub is_closed: bool,
}

/// What kind of completion applies at a position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompletionSyntax {
    /// After `receiver.`: from the receiver's first token to its last.
    Member {
        /// The receiver before the dot.
        receiver: Range,
    },
    /// In a call's arguments.
    Argument,
    /// Where a field of a query's object goes.
    SoqlField {
        /// Core's `Clause` code.
        clause: u8,
        /// The FROM object, when the query has one yet.
        object: Option<Range>,
        /// In a relationship subquery, the outer query's FROM object.
        relationship_of: Option<Range>,
    },
    /// Right after FROM.
    SoqlObject {
        /// In a subquery that reads a relationship, not after `IN`.
        is_relationship: bool,
        /// Then the outer query's FROM object.
        outer_object: Option<Range>,
    },
    /// Where a statement or expression goes, in a body.
    Statement,
    /// Nowhere to complete: outside bodies, in comments and literals.
    None,
}

impl CompletionSyntax {
    /// Its name in core's `CompletionSyntax`.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            CompletionSyntax::Member { .. } => "member",
            CompletionSyntax::Argument => "argument",
            CompletionSyntax::SoqlField { .. } => "soql-field",
            CompletionSyntax::SoqlObject { .. } => "soql-object",
            CompletionSyntax::Statement => "statement",
            CompletionSyntax::None => "none",
        }
    }
}

/// What completion and signature help need to know about a position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PositionSyntax {
    /// What kind of completion applies.
    pub completion: CompletionSyntax,
    /// The innermost call holding the position.
    pub call: Option<CallSyntax>,
    /// Whether the position is in a bind of an inline query.
    pub is_in_bind: bool,
}

/// Core's `Clause` codes.
pub(crate) mod clause {
    pub const SELECT: u8 = 1;
    pub const FROM: u8 = 2;
    pub const WHERE: u8 = 3;
    pub const WITH: u8 = 4;
    pub const GROUP_BY: u8 = 5;
    pub const HAVING: u8 = 6;
    pub const ORDER_BY: u8 = 7;
    pub const LIMIT: u8 = 8;
    pub const OFFSET: u8 = 9;
    pub const FOR: u8 = 10;
    pub const UPDATE: u8 = 11;
    pub const ALL_ROWS: u8 = 12;
    pub const USING_SCOPE: u8 = 13;
}

/// Core's token kinds: names, numbers and strings; punctuation is its
/// character, and anything beyond ASCII 127.
const WORD: u8 = 1;
const NUMBER_KIND: u8 = 2;
const STRING_KIND: u8 = 3;
const NON_ASCII: u8 = 127;

/// One of core's tokens: a word, number or string token of the tree, or one
/// character of its punctuation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Lexeme {
    kind: u8,
    start: u32,
    end: u32,
    /// The tree's token it is, or is a character of.
    token: u32,
}

/// [`position_syntax`] at a UTF-16 offset, with every range in UTF-16.
#[must_use]
pub fn position_syntax_utf16(doc: &Document, offset: u32) -> PositionSyntax {
    let mut syntax = position_syntax(doc, doc.utf16.to_byte(offset));
    let utf16 = |(start, end): Range| (doc.utf16.to_utf16(start), doc.utf16.to_utf16(end));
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
    syntax
}

/// The position's syntax, as core's `positionSyntaxAt` reads it from its tree.
#[must_use]
pub fn position_syntax(doc: &Document, offset: u32) -> PositionSyntax {
    let view = View {
        text: &doc.text,
        tree: &doc.tree,
    };
    let call = view.open_call(offset);
    PositionSyntax {
        completion: view.completion(offset, call.as_ref()),
        call,
        is_in_bind: view.is_in_bind(offset),
    }
}

struct View<'a> {
    text: &'a str,
    tree: &'a Tree,
}

impl View<'_> {
    // ---------------------------------------------------------------- lexemes

    fn kind(&self, token: u32) -> SyntaxKind {
        self.tree.tok_kind[token as usize]
    }

    fn range(&self, token: u32) -> Range {
        self.tree.tok_range(token)
    }

    /// The last lexeme that starts before `offset`.
    fn lexeme_before(&self, offset: u32) -> Option<Lexeme> {
        let count = self.tree.token_count();
        let after = self.tree.tok_start[..count].partition_point(|&start| start < offset);
        let mut token = u32::try_from(after).ok()?.checked_sub(1)?;
        loop {
            if !self.is_skipped(token) {
                return Some(self.last_lexeme(token, offset));
            }
            token = token.checked_sub(1)?;
        }
    }

    /// Trivia and the end of file, which core has no token for.
    fn is_skipped(&self, token: u32) -> bool {
        let kind = self.kind(token);
        kind.is_trivia() || kind == EOF
    }

    /// The last lexeme of a token that starts before `limit`.
    fn last_lexeme(&self, token: u32, limit: u32) -> Lexeme {
        let (start, end) = self.range(token);
        let kind = match self.kind(token) {
            IDENT => Some(WORD),
            NUMBER => Some(NUMBER_KIND),
            STRING => Some(STRING_KIND),
            _ => None,
        };
        if let Some(kind) = kind {
            return Lexeme {
                kind,
                start,
                end,
                token,
            };
        }
        // Punctuation, one character each.
        let text = &self.text[start as usize..end as usize];
        let (index, character) = text
            .char_indices()
            .take_while(|(index, _)| start + (*index as u32) < limit)
            .last()
            .unwrap_or((0, text.chars().next().unwrap_or('\0')));
        let at = start + index as u32;
        Lexeme {
            kind: u8::try_from(u32::from(character))
                .ok()
                .filter(|code| *code < 128)
                .unwrap_or(NON_ASCII),
            start: at,
            end: at + character.len_utf8() as u32,
            token,
        }
    }

    /// The lexeme before another.
    fn previous(&self, lexeme: Lexeme) -> Option<Lexeme> {
        let (start, _) = self.range(lexeme.token);
        if lexeme.start > start {
            return Some(self.last_lexeme(lexeme.token, lexeme.start));
        }
        let mut token = lexeme.token.checked_sub(1)?;
        while self.is_skipped(token) {
            token = token.checked_sub(1)?;
        }
        Some(self.last_lexeme(token, u32::MAX))
    }

    fn is_word(&self, lexeme: Option<Lexeme>, word: &str) -> bool {
        lexeme.is_some_and(|lexeme| {
            lexeme.kind == WORD
                && self.text[lexeme.start as usize..lexeme.end as usize].eq_ignore_ascii_case(word)
        })
    }

    /// Whether `offset` is in a string or number, or in a comment, as core's
    /// `isInsideCommentOrLiteral` decides.
    fn is_inside_comment_or_literal(&self, before: Option<Lexeme>, offset: u32) -> bool {
        if let Some(before) = before {
            let is_long =
                matches!(before.kind, NUMBER_KIND | STRING_KIND) && before.end - before.start > 1;
            if is_long && before.end > offset {
                return true;
            }
            if before.kind == STRING_KIND && before.end == offset && !self.is_closed_string(before)
            {
                return true;
            }
        }
        let count = self.tree.token_count();
        let after = self.tree.tok_start[..count].partition_point(|&start| start < offset);
        let Some(token) = after.checked_sub(1) else {
            return false;
        };
        let token = token as u32;
        let (start, end) = self.range(token);
        match self.kind(token) {
            // To its line break, which ends it.
            LINE_COMMENT => offset <= end,
            BLOCK_COMMENT => {
                let comment = &self.text[start as usize..end as usize];
                let is_closed = comment.len() >= 4 && comment.ends_with("*/");
                !is_closed || offset < end
            }
            _ => false,
        }
    }

    fn is_closed_string(&self, string: Lexeme) -> bool {
        let text = &self.text.as_bytes()[string.start as usize..string.end as usize];
        if text.len() < 2 || text[text.len() - 1] != b'\'' {
            return false;
        }
        let backslashes = text[1..text.len() - 1]
            .iter()
            .rev()
            .take_while(|&&byte| byte == b'\\')
            .count();
        backslashes % 2 == 0
    }

    // ---------------------------------------------------------------- nodes

    fn node_kind(&self, node: NodeId) -> SyntaxKind {
        self.tree.node_kind[node as usize]
    }

    fn parent(&self, node: NodeId) -> NodeId {
        self.tree.node_parent[node as usize]
    }

    /// A node and its ancestors, innermost first.
    fn ancestors(&self, node: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        std::iter::successors(Some(node), |&node| {
            let parent = self.parent(node);
            (parent != NO_NODE).then_some(parent)
        })
    }

    fn token_ancestors(&self, token: u32) -> impl Iterator<Item = NodeId> + '_ {
        self.ancestors(self.tree.token_parent(token))
    }

    /// The node's direct tokens that are not trivia.
    fn own_tokens(&self, node: NodeId) -> impl Iterator<Item = u32> + '_ {
        self.tree
            .direct_tokens(node)
            .filter(move |&token| !self.is_skipped(token))
    }

    fn last_token(&self, node: NodeId) -> Option<u32> {
        let first = self.tree.node_first_tok[node as usize];
        let mut token = self.tree.node_tok_end[node as usize].checked_sub(1)?;
        while token >= first {
            if !self.is_skipped(token) {
                return Some(token);
            }
            token = token.checked_sub(1)?;
        }
        None
    }

    /// The first token after a node that is not trivia.
    fn token_after(&self, node: NodeId) -> Option<u32> {
        let count = self.tree.token_count() as u32;
        (self.tree.node_tok_end[node as usize]..count).find(|&token| !self.is_skipped(token))
    }

    /// Whether a token is in a body, as core reads bodies: a method's,
    /// constructor's, accessor's, initializer's or trigger's block, a body's
    /// parameters, and a field's initializer from its `=`.
    fn is_in_body(&self, token: u32) -> bool {
        let (start, _) = self.range(token);
        for node in self.token_ancestors(token) {
            let parent = self.parent(node);
            if parent == NO_NODE {
                return false;
            }
            match (self.node_kind(node), self.node_kind(parent)) {
                (BLOCK, METHOD_DECL | CONSTRUCTOR_DECL | ACCESSOR | INITIALIZER | TRIGGER_DECL) => {
                    // After the body's own `}` is between members.
                    return !(self.kind(token) == R_BRACE
                        && self.own_tokens(node).last() == Some(token));
                }
                (PARAM_LIST, METHOD_DECL | CONSTRUCTOR_DECL) => {
                    return self
                        .tree
                        .children(parent)
                        .any(|child| self.node_kind(child) == BLOCK);
                }
                (DECLARATOR, FIELD_DECL) => {
                    return self
                        .own_tokens(node)
                        .find(|&own| self.kind(own) == EQ)
                        .is_some_and(|equals| self.range(equals).0 <= start);
                }
                _ => {}
            }
        }
        false
    }

    // ---------------------------------------------------------------- calls

    /// The innermost call or `new T(` whose parentheses hold `offset`: after
    /// its `(` and up to its `)`, or, unclosed, up to the token after it.
    fn open_call(&self, offset: u32) -> Option<CallSyntax> {
        let before = self.lexeme_before(offset);
        if self.is_inside_comment_or_literal(before, offset) {
            return None;
        }
        let before = before?;
        for node in self.token_ancestors(before.token) {
            let is_new = match self.node_kind(node) {
                CALL_EXPR => false,
                NEW_EXPR => true,
                _ => continue,
            };
            let Some(arguments) = self
                .tree
                .children(node)
                .find(|&child| self.node_kind(child) == ARG_LIST)
            else {
                continue;
            };
            let Some(open) = self
                .own_tokens(arguments)
                .next()
                .filter(|&token| self.kind(token) == L_PAREN)
            else {
                continue;
            };
            if self.range(open).1 > offset {
                continue;
            }
            // Its own `)`, not a nested call's.
            let close = self
                .own_tokens(arguments)
                .last()
                .filter(|&token| token != open && self.kind(token) == R_PAREN);
            let limit = match close {
                Some(close) => self.range(close).0,
                None => self
                    .token_after(arguments)
                    .map_or(self.text.len() as u32, |token| self.range(token).0),
            };
            if offset > limit {
                continue;
            }
            return self.call_syntax(node, is_new, arguments, open, close.is_some(), offset);
        }
        None
    }

    fn call_syntax(
        &self,
        node: NodeId,
        is_new: bool,
        arguments: NodeId,
        open: u32,
        is_closed: bool,
        offset: u32,
    ) -> Option<CallSyntax> {
        let name_token = if is_new {
            let type_ref = self
                .tree
                .children(node)
                .find(|&child| self.node_kind(child) == TYPE_REF)?;
            self.last_token(type_ref)?
        } else {
            let mut token = open.checked_sub(1)?;
            while self.is_skipped(token) {
                token = token.checked_sub(1)?;
            }
            token
        };
        let name = self.last_lexeme(name_token, u32::MAX);
        let type_range = (is_new && name.kind == WORD).then(|| (self.dotted_start(name), name.end));
        let active_parameter = self
            .own_tokens(arguments)
            .filter(|&token| self.kind(token) == COMMA && self.range(token).1 <= offset)
            .count() as u32;
        Some(CallSyntax {
            is_new,
            name: (name.start, name.end),
            type_range,
            open: self.range(open).0,
            active_parameter,
            is_closed,
        })
    }

    /// Where `a.b.c` starts, given its last name.
    fn dotted_start(&self, last: Lexeme) -> u32 {
        let mut first = last;
        while let Some(dot) = self.previous(first).filter(|dot| dot.kind == b'.') {
            match self.previous(dot).filter(|name| name.kind == WORD) {
                Some(name) => first = name,
                None => break,
            }
        }
        first.start
    }

    // ---------------------------------------------------------------- completion

    fn completion(&self, offset: u32, call: Option<&CallSyntax>) -> CompletionSyntax {
        let Some(before) = self.lexeme_before(offset) else {
            return CompletionSyntax::None;
        };
        if self.is_inside_comment_or_literal(Some(before), offset) || !self.is_in_body(before.token)
        {
            return CompletionSyntax::None;
        }
        // A word the position is in or at the end of is being typed: the lexeme before it decides.
        let is_typing = before.kind == WORD && before.end >= offset;
        let anchor = if is_typing {
            self.previous(before).unwrap_or(before)
        } else {
            before
        };

        let dot = [anchor, before]
            .into_iter()
            .find(|lexeme| lexeme.kind == b'.');
        if let Some(dot) = dot
            && let Some(member) = self.member_at(dot, before)
        {
            return member;
        }
        if let Some(soql) = self.soql_context(before, anchor) {
            return soql;
        }
        if call.is_some() {
            return CompletionSyntax::Argument;
        }
        CompletionSyntax::Statement
    }

    /// `receiver.` or `receiver.na`: the dot of a member access, or a dot
    /// after a name outside queries (`obj.` before the next line's
    /// declaration reads as a qualified type).
    fn member_at(&self, dot: Lexeme, before: Lexeme) -> Option<CompletionSyntax> {
        let previous = self.previous(dot)?;
        let parent = self.tree.token_parent(dot.token);
        if self.node_kind(parent) == FIELD_EXPR {
            let receiver = self.tree.children(parent).next()?;
            let first = self.tree.node_first_tok[receiver as usize];
            let first = (first..dot.token).find(|&token| !self.is_skipped(token))?;
            return Some(CompletionSyntax::Member {
                receiver: (self.range(first).0, previous.end),
            });
        }
        if previous.kind != WORD || self.is_in_query(before.token) {
            return None;
        }
        Some(CompletionSyntax::Member {
            receiver: (self.dotted_start(previous), previous.end),
        })
    }

    /// Whether a token is in a query and not in one of its binds.
    fn is_in_query(&self, token: u32) -> bool {
        for node in self.token_ancestors(token) {
            match self.node_kind(node) {
                BIND => return false,
                SOQL_EXPR | SOQL_SUBQUERY => return true,
                _ => {}
            }
        }
        false
    }

    // ---------------------------------------------------------------- SOQL

    fn soql_context(&self, before: Lexeme, anchor: Lexeme) -> Option<CompletionSyntax> {
        let query =
            self.token_ancestors(before.token)
                .find_map(|node| match self.node_kind(node) {
                    BIND => Some(None),
                    SOQL_EXPR | SOQL_SUBQUERY => Some(Some(node)),
                    _ => None,
                })??;
        // Right after a bind's `:`, before its expression is typed: Apex.
        if anchor.kind == b':' || before.kind == b':' {
            return None;
        }
        // Just after a query's closing bracket is Apex again.
        if self.is_closed_query(query) && self.last_token(query) == Some(before.token) {
            return None;
        }

        let is_relationship = self.node_kind(query) == SOQL_SUBQUERY && !self.is_semi_join(query);
        let reading = self.read_query(query, Some(before));
        if reading.clause == clause::FROM
            && reading
                .clause_start
                .is_some_and(|start| start == anchor.start || start == before.start)
        {
            let outer_object = if is_relationship {
                self.outer_query(query)
                    .and_then(|outer| self.read_query(outer, Some(before)).object)
            } else {
                None
            };
            return Some(CompletionSyntax::SoqlObject {
                is_relationship,
                outer_object,
            });
        }
        let relationship_of = if is_relationship {
            self.outer_query(query)
                .and_then(|outer| self.read_query(outer, Some(before)).object)
        } else {
            None
        };
        Some(CompletionSyntax::SoqlField {
            clause: reading.clause,
            object: reading.object,
            relationship_of,
        })
    }

    fn is_closed_query(&self, query: NodeId) -> bool {
        let closer = if self.node_kind(query) == SOQL_EXPR {
            R_BRACK
        } else {
            R_PAREN
        };
        let mut own = self.own_tokens(query);
        let first = own.next();
        own.last()
            .is_some_and(|last| Some(last) != first && self.kind(last) == closer)
    }

    /// A subquery after `IN` or `NOT IN`, which reads an object.
    fn is_semi_join(&self, query: NodeId) -> bool {
        let Some(open) = self.own_tokens(query).next() else {
            return false;
        };
        let open = self.last_lexeme(open, u32::MAX);
        self.is_word(self.previous(open), "in")
    }

    fn outer_query(&self, query: NodeId) -> Option<NodeId> {
        self.ancestors(self.parent(query))
            .find(|&node| matches!(self.node_kind(node), SOQL_EXPR | SOQL_SUBQUERY))
    }

    /// The query's own lexemes, in order: those of its clauses, not of its
    /// subqueries, groups and binds.
    /// Lexemes of tokens in order: words, numbers and strings whole, and any
    /// other token one character at a time.
    fn lexemes(&self, tokens: &[u32]) -> Vec<Lexeme> {
        let mut lexemes = Vec::with_capacity(tokens.len());
        for &token in tokens {
            let (start, end) = self.range(token);
            if matches!(self.kind(token), IDENT | NUMBER | STRING) {
                lexemes.push(self.last_lexeme(token, u32::MAX));
                continue;
            }
            for (index, character) in self.text[start as usize..end as usize].char_indices() {
                let at = start + index as u32;
                lexemes.push(Lexeme {
                    kind: u8::try_from(u32::from(character))
                        .ok()
                        .filter(|code| *code < 128)
                        .unwrap_or(NON_ASCII),
                    start: at,
                    end: at + character.len_utf8() as u32,
                    token,
                });
            }
        }
        lexemes
    }

    fn query_lexemes(&self, query: NodeId) -> Vec<Lexeme> {
        let mut tokens: Vec<u32> = self.own_tokens(query).collect();
        for child in self.tree.children(query) {
            if self.node_kind(child) == SOQL_CLAUSE {
                tokens.extend(self.own_tokens(child));
            }
        }
        tokens.sort_unstable();
        self.lexemes(&tokens)
    }

    /// The clause holding `before` and the query's FROM object and alias, as
    /// core's `readQuery` finds them: clause words outside parentheses and
    /// outside `TYPEOF … END`, after a SELECT that opens the query. `before`
    /// is the position whose clause is wanted; `None` records none.
    fn read_query(&self, query: NodeId, before: Option<Lexeme>) -> QueryReading {
        let lexemes = self.query_lexemes(query);
        let mut reading = QueryReading {
            clause: clause::SELECT,
            clause_start: None,
            object: None,
            alias: None,
            has_typeof: false,
        };
        // Its `[` or `(`, then SELECT; without SELECT, core reads no clause.
        let word = |index: usize| lexemes.get(index).copied();
        if !self.is_word(word(1), "select") {
            return reading;
        }
        let mut current = 0;
        let mut is_in_typeof = false;
        let mut index = 1;
        while index < lexemes.len() {
            let lexeme = lexemes[index];
            let found = if is_in_typeof {
                None
            } else {
                self.clause_at(lexeme, word(index + 1))
            };
            if let Some((code, length)) = found {
                current = code;
                if before.is_some_and(|before| lexeme.start <= before.start) {
                    reading.clause = code;
                    reading.clause_start = Some(lexeme.start);
                }
                index += length;
                if code == clause::FROM {
                    index = self.read_from(&lexemes, index, &mut reading);
                }
                continue;
            }
            if current == clause::SELECT {
                if self.is_word(Some(lexeme), "typeof") {
                    is_in_typeof = true;
                    reading.has_typeof = true;
                } else if self.is_word(Some(lexeme), "end") {
                    is_in_typeof = false;
                }
            }
            index += 1;
        }
        reading
    }

    /// FROM's object, the last of dotted names; returns the index after it.
    fn read_from(&self, lexemes: &[Lexeme], index: usize, reading: &mut QueryReading) -> usize {
        let Some(&first) = lexemes.get(index) else {
            return index;
        };
        if first.kind != WORD
            || self
                .clause_at(first, lexemes.get(index + 1).copied())
                .is_some()
        {
            return index;
        }
        let mut object = index;
        while object + 2 < lexemes.len()
            && lexemes[object + 1].kind == b'.'
            && lexemes[object + 2].kind == WORD
        {
            object += 2;
        }
        let found = lexemes[object];
        reading.object = Some((found.start, found.end));
        // A single name after the object is its alias, unless it is a word
        // that starts a clause instead.
        if let Some(&alias) = lexemes.get(object + 1)
            && alias.kind == WORD
            && !NOT_AN_ALIAS.iter().any(|word| {
                self.text[alias.start as usize..alias.end as usize].eq_ignore_ascii_case(word)
            })
        {
            reading.alias = Some((alias.start, alias.end));
        }
        object + 1
    }

    /// The clause a word starts, with how many words it takes.
    fn clause_at(&self, lexeme: Lexeme, next: Option<Lexeme>) -> Option<(u8, usize)> {
        if lexeme.kind != WORD {
            return None;
        }
        let word = self.text[lexeme.start as usize..lexeme.end as usize].to_ascii_lowercase();
        let next_is = |words: &[&str]| words.iter().any(|word| self.is_word(next, word));
        Some(match word.as_str() {
            "select" => (clause::SELECT, 1),
            "from" => (clause::FROM, 1),
            "where" => (clause::WHERE, 1),
            "with" => (clause::WITH, 1),
            "having" => (clause::HAVING, 1),
            "limit" => (clause::LIMIT, 1),
            "offset" => (clause::OFFSET, 1),
            "group" if next_is(&["by"]) => (clause::GROUP_BY, 2),
            "order" if next_is(&["by"]) => (clause::ORDER_BY, 2),
            "for" if next_is(&["view", "reference", "update"]) => (clause::FOR, 2),
            "update" if next_is(&["tracking", "viewstat"]) => (clause::UPDATE, 2),
            "all" if next_is(&["rows"]) => (clause::ALL_ROWS, 2),
            "using" if next_is(&["scope"]) => (clause::USING_SCOPE, 2),
            _ => return None,
        })
    }

    // ---------------------------------------------------------------- binds

    /// Whether `offset` is in a bind of an inline query: `:` with nothing
    /// after it yet, or within a bind's expression.
    fn is_in_bind(&self, offset: u32) -> bool {
        let Some(before) = self.lexeme_before(offset) else {
            return false;
        };
        if before.kind == b':' {
            return self
                .token_ancestors(before.token)
                .any(|node| matches!(self.node_kind(node), SOQL_EXPR | SOQL_SUBQUERY));
        }
        for node in self.token_ancestors(before.token) {
            match self.node_kind(node) {
                BIND => return true,
                SOQL_EXPR | SOQL_SUBQUERY if self.is_closed_query(node) => return false,
                _ => {}
            }
        }
        false
    }
}

struct QueryReading {
    /// The clause holding the position; SELECT before any.
    clause: u8,
    /// Where that clause's first word starts.
    clause_start: Option<u32>,
    /// FROM's object: the last name of a dotted FROM.
    object: Option<Range>,
    /// The name right after FROM's object, when it is the query's alias.
    alias: Option<Range>,
    /// Whether the query's own SELECT has a `TYPEOF` item.
    has_typeof: bool,
}

/// Words after FROM's object that start a clause, so they are not its alias.
const NOT_AN_ALIAS: &[&str] = &[
    "where", "with", "order", "group", "limit", "offset", "for", "using", "update", "having", "all",
];

/// What a name in an inline SOQL query stands for, read from the tree.
pub mod soql;

#[cfg(test)]
mod tests;
