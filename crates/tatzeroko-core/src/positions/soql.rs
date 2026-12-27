//! What a name in an inline SOQL query or SOSL search stands for, read from
//! the document's tree. Strings are the text as written; offsets are UTF-8 bytes, which
//! [`crate::documents`] turns from UTF-16. Like the module above, it reads
//! `Lexeme`s: punctuation by character, without comments.

use super::{Lexeme, View, WORD};
use crate::syntax::Document;
use crate::syntax::kinds::SyntaxKind::{
    self, BIND, COLON, COMMA, DOT as TOKEN_DOT, GT, IDENT, L_BRACE, L_BRACK, L_PAREN, LT, QUESTION,
    R_BRACE, R_BRACK, R_PAREN, SOQL_EXPR, SOQL_SUBQUERY, SOSL_EXPR,
};
use crate::syntax::tree::{NO_NODE, NodeId};

/// What a name in an inline query stands for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SoqlPlace {
    /// A field path of the queried object.
    Field {
        /// The queried object, as written after FROM; in a subquery, the
        /// relationship.
        object: String,
        /// Relationships then the field: `Owner.Manager.Name`.
        path: Vec<String>,
        /// Which part of the path the offset is in.
        segment: u32,
        /// In a child-relationship subquery, the parent object.
        parent: Option<String>,
    },
    /// The queried object itself.
    Object {
        /// The object as written after FROM.
        object: String,
    },
    /// The relationship a child subquery reads.
    Relationship {
        /// The outer query's FROM object.
        parent: String,
        /// The relationship the subquery reads of it.
        relationship: String,
    },
    /// In the query, but neither: a keyword, a string, an alias. Not Apex.
    Other,
}

const DOT: u8 = b'.';
const LPAREN: u8 = b'(';
const RPAREN: u8 = b')';

/// Words of SOQL that are never fields or objects.
const KEYWORDS: &[&str] = &[
    "select",
    "from",
    "where",
    "and",
    "or",
    "not",
    "in",
    "includes",
    "excludes",
    "like",
    "order",
    "by",
    "asc",
    "desc",
    "nulls",
    "first",
    "last",
    "limit",
    "offset",
    "group",
    "having",
    "rollup",
    "cube",
    "with",
    "security_enforced",
    "user_mode",
    "system_mode",
    "data",
    "category",
    "above",
    "below",
    "at",
    "above_or_below",
    "for",
    "view",
    "reference",
    "update",
    "tracking",
    "viewstat",
    "all",
    "rows",
    "using",
    "scope",
    "typeof",
    "when",
    "then",
    "else",
    "end",
    "null",
    "true",
    "false",
];

/// The place at a UTF-8 byte offset of `doc`, or `None` where no name can
/// be placed: outside an inline query or search, in one of its binds, and in
/// a subquery left unclosed. A query left unclosed while typing is read up to
/// the end of its statement. In a SOSL search only its `RETURNING` clause
/// names objects and fields.
#[must_use]
pub fn soql_place(doc: &Document, offset: u32) -> Option<SoqlPlace> {
    let view = View {
        text: &doc.text,
        tree: &doc.tree,
    };
    // The outermost query holding the offset, then the innermost node in it.
    let Some((root, inner)) = queries_at(&view, offset) else {
        return search_place(&view, offset);
    };
    // Without a `select` word up to the offset there is no answer, as callers
    // that skip parsing on [`has_select_before`] give none. The root's own
    // `select` usually shows one; only an offset before it scans the text.
    let root_select = first_token(&view, root)
        .and_then(|open| next_token(&view, open, view.tree.node_tok_end[root as usize]))
        .map(|select| view.range(select).0);
    let shows_select = root_select.is_some_and(|start| {
        start <= offset && select_starts_between(doc.text.as_bytes(), start as usize, start)
    });
    if !shows_select && !has_select_before(&doc.text, offset) {
        return None;
    }
    // A root query left unclosed while typing is answered from the text it
    // has; an unclosed subquery has no certain end, so nothing inside it is.
    if inner != root && !view.is_closed_query(inner) {
        return None;
    }
    let lexemes = lexemes_of(&view, inner);
    Some(place_in(&view, root, inner, offset, &lexemes))
}

/// The place in the SOSL search holding an offset, or `None` where there is
/// no search or the offset is in one of its binds.
fn search_place(view: &View, offset: u32) -> Option<SoqlPlace> {
    let holds = |node: NodeId| {
        extent(view, node).is_some_and(|(first, last)| {
            view.range(first).0 < offset && offset <= view.range(last).1
        })
    };
    let nodes = nodes_touching(view, offset);
    let search = nodes
        .iter()
        .copied()
        .find(|&node| view.node_kind(node) == SOSL_EXPR && holds(node))?;
    let is_in_bind = nodes.iter().any(|&node| {
        view.node_kind(node) == BIND
            && first_token(view, node).is_some_and(|first| view.range(first).0 < offset)
            && bind_end(view, node).is_some_and(|end| offset <= end)
    });
    if is_in_bind {
        return None;
    }
    let lexemes = lexemes_of(view, search);
    let Some(token) = name_at(&lexemes, offset) else {
        return Some(SoqlPlace::Other);
    };
    Some(returned_at(view, &lexemes, token))
}

/// What a word of a search stands for: in `RETURNING Object(fields …), …`, an
/// object or a field of the one whose parentheses hold it. The search terms
/// and the other clauses name neither.
fn returned_at(view: &View, lexemes: &[Lexeme], token: usize) -> SoqlPlace {
    let is_word = |index: usize, word: &str| view.is_word(lexemes.get(index).copied(), word);
    let is_kind = |index: usize, kind: u8| lexemes.get(index).is_some_and(|at| at.kind == kind);
    let Some(returning) = (0..lexemes.len()).find(|&index| is_word(index, "returning")) else {
        return SoqlPlace::Other;
    };
    let mut object = returning + 1;
    while is_kind(object, WORD) {
        let name = text_of(view, lexemes[object]);
        if token == object {
            return SoqlPlace::Object {
                object: name.to_string(),
            };
        }
        let mut next = object + 1;
        if is_kind(next, LPAREN) {
            let mut depth = 0u32;
            while next < lexemes.len() {
                if is_kind(next, LPAREN) {
                    depth += 1;
                } else if is_kind(next, RPAREN) {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                next += 1;
            }
            if token > object && token < next {
                // `USING ListView=Name` names a list view.
                let is_list_view = is_word(token - 1, "using")
                    || (is_kind(token - 1, b'=') && is_word(token - 2, "listview"));
                return if is_list_view {
                    SoqlPlace::Other
                } else {
                    field_at(view, lexemes, token, None, name.to_string(), None)
                };
            }
            next += 1;
        }
        if !is_kind(next, b',') {
            break;
        }
        object = next + 1;
    }
    SoqlPlace::Other
}

/// The outermost query holding an offset and the innermost node holding it,
/// or `None` when no query holds it. A bind or search can hold the offset
/// too, but never as the root: that is the first `[` whose word is `select`. The
/// innermost is the last node, in pre-order, whose extent holds the offset
/// strictly after its start. A bind or search found innermost leaves
/// `soql_place` without an answer, as none of theirs is closed as a query's.
///
/// Every extent below lies within its node's tokens, and tokens, trivia
/// included, cover the text without gaps. A node whose extent holds the
/// offset therefore holds a token that the offset is in or at an end of,
/// so only those tokens' ancestors are read.
fn queries_at(view: &View, offset: u32) -> Option<(NodeId, NodeId)> {
    queries_among(view, offset, nodes_touching(view, offset))
}

/// [`queries_at`] among some of the tree's nodes, in any order.
fn queries_among(
    view: &View,
    offset: u32,
    nodes: impl IntoIterator<Item = NodeId>,
) -> Option<(NodeId, NodeId)> {
    let mut root: Option<(u32, NodeId)> = None;
    let mut inner: Option<(u32, NodeId)> = None;
    for node in nodes {
        // What this node is, and whether it may be the root's
        // query rather than a bind or search holding the offset.
        let (start, limit, disqualifies) = match view.node_kind(node) {
            SOQL_EXPR | SOQL_SUBQUERY => {
                if !opens_query(view, node) {
                    continue;
                }
                let Some((first, last)) = extent(view, node) else {
                    continue;
                };
                // A query ends at its closer's start, or, unclosed, at its
                // last token's end.
                let limit = if view.is_closed_query(node) {
                    view.range(last).0
                } else {
                    view.range(last).1
                };
                (view.range(first).0, limit, false)
            }
            BIND => {
                // Core reads a bind as `:` and one operand; the parser
                // binds a whole expression, and an operator after the
                // operand is the query's.
                let Some(end) = bind_end(view, node) else {
                    continue;
                };
                let Some(first) = first_token(view, node) else {
                    continue;
                };
                (view.range(first).0, end, true)
            }
            SOSL_EXPR => {
                let Some((first, last)) = extent(view, node) else {
                    continue;
                };
                (view.range(first).0, view.range(last).1, true)
            }
            _ => continue,
        };
        let key = (start, node);
        if !disqualifies
            && start <= offset
            && offset <= limit
            && root.is_none_or(|current| key < current)
        {
            root = Some(key);
        }
        if start < offset && offset <= limit && inner.is_none_or(|current| key > current) {
            inner = Some((start, node));
        }
    }
    let (root, root_node) = root?;
    let (_, inner_node) = inner.unwrap_or((root, root_node));
    Some((root_node, inner_node))
}

/// [`soql_place`] as it read before it walked only the nodes around the
/// offset: a scan of the text for `select`, then of every node.
#[cfg(test)]
pub(super) fn soql_place_by_scan(doc: &Document, offset: u32) -> Option<SoqlPlace> {
    let view = View {
        text: &doc.text,
        tree: &doc.tree,
    };
    let Some((root, inner)) = queries_among(&view, offset, 0..view.tree.node_count() as u32) else {
        return search_place(&view, offset);
    };
    if !has_select_before(&doc.text, offset) {
        return None;
    }
    if inner != root && !view.is_closed_query(inner) {
        return None;
    }
    let lexemes = lexemes_of(&view, inner);
    Some(place_in(&view, root, inner, offset, &lexemes))
}

/// The nodes holding a token that a byte offset is in or at an end of, each
/// once, ancestors included.
fn nodes_touching(view: &View, offset: u32) -> Vec<NodeId> {
    let tree = view.tree;
    let count = tree.token_count();
    // Tokens from the first that ends at or after the offset to the last
    // that starts at or before it; several only at a token boundary or
    // where tokens are empty.
    let first = tree.tok_start[1..=count].partition_point(|&end| end < offset);
    let last = tree.tok_start[..count].partition_point(|&start| start <= offset);
    let mut nodes = Vec::new();
    for token in first..last {
        for node in view.token_ancestors(token as u32) {
            if nodes.contains(&node) {
                break;
            }
            nodes.push(node);
        }
    }
    nodes
}

/// Whether a bracket opens a query: its first word is `select`. A subquery's parser already
/// required it.
fn opens_query(view: &View, node: NodeId) -> bool {
    let Some(first) = first_token(view, node) else {
        return false;
    };
    let next = next_token(view, first, view.tree.node_tok_end[node as usize]);
    next.is_some_and(|token| view.is_word(Some(view.last_lexeme(token, u32::MAX)), "select"))
}

/// The first token after `after` and before `end` that is not trivia.
fn next_token(view: &View, after: u32, end: u32) -> Option<u32> {
    (after + 1..end).find(|&token| !view.is_skipped(token))
}

/// Where the bind at a node ends, or `None` where there is none: `:` and
/// one operand, a primary with its
/// member, call and group suffixes. An operator after the operand
/// (`:a + b`) stays the query's.
fn bind_end(view: &View, node: NodeId) -> Option<u32> {
    let first = first_token(view, node)?;
    if view.kind(first) != COLON {
        return None;
    }
    let stop = view.tree.node_tok_end[node as usize];
    let tokens: Vec<u32> = ((first + 1)..stop)
        .filter(|&token| !view.is_skipped(token))
        .collect();
    // The primary: a name, perhaps called or new, or one group.
    let mut index;
    let mut end = match view.kind(*tokens.first()?) {
        IDENT if word_in(view, tokens[0], "new") => {
            index = type_end(view, &tokens, 1);
            let mut end = view.range(tokens[index - 1]).1;
            // An array size, then an argument list.
            if tokens
                .get(index)
                .is_some_and(|&token| view.kind(token) == L_BRACK)
            {
                let after = group_end(view, &tokens, index);
                end = view.range(tokens[after - 1]).1;
                index = after;
            }
            if tokens
                .get(index)
                .is_some_and(|&token| matches!(view.kind(token), L_PAREN | L_BRACE))
            {
                let after = group_end(view, &tokens, index);
                end = view.range(tokens[after - 1]).1;
                index = after;
            }
            end
        }
        IDENT => {
            let mut end = view.range(tokens[0]).1;
            index = 1;
            // A call on the name itself: `:method(…)`.
            if tokens
                .get(1)
                .is_some_and(|&token| view.kind(token) == L_PAREN)
                && !NOT_CALLED
                    .iter()
                    .any(|&word| word_in(view, tokens[0], word))
            {
                let after = group_end(view, &tokens, 1);
                end = view.range(tokens[after - 1]).1;
                index = after;
            }
            end
        }
        L_PAREN | L_BRACK => {
            index = group_end(view, &tokens, 0);
            view.range(tokens[index - 1]).1
        }
        _ => return None,
    };
    // The suffixes: members, their calls, and index groups.
    while let Some(&token) = tokens.get(index) {
        match view.kind(token) {
            TOKEN_DOT => {
                let Some(&name) = tokens
                    .get(index + 1)
                    .filter(|&&token| view.kind(token) == IDENT)
                else {
                    // `obj.` with nothing after it yet.
                    end = view.range(token).1;
                    break;
                };
                end = view.range(name).1;
                index += 2;
                if let Some(after) = called(view, &tokens, index) {
                    end = view.range(tokens[after - 1]).1;
                    index = after;
                }
            }
            QUESTION
                if tokens
                    .get(index + 1)
                    .is_some_and(|&next| view.kind(next) == TOKEN_DOT) =>
            {
                let dot = index + 1;
                if let Some(&name) = tokens
                    .get(dot + 1)
                    .filter(|&&token| view.kind(token) == IDENT)
                {
                    end = view.range(name).1;
                    index = dot + 2;
                    if let Some(after) = called(view, &tokens, index) {
                        end = view.range(tokens[after - 1]).1;
                        index = after;
                    }
                } else {
                    // `obj?.` with nothing after it yet.
                    end = view.range(tokens[dot]).1;
                    break;
                }
            }
            L_BRACK if !is_query_start(view, &tokens, index) => {
                let after = group_end(view, &tokens, index);
                end = view.range(tokens[after - 1]).1;
                index = after;
            }
            _ => break,
        }
    }
    Some(end)
}

/// The index after the arguments of the call whose `(` is at `index`, when
/// one follows.
fn called(view: &View, tokens: &[u32], index: usize) -> Option<usize> {
    (view.kind(*tokens.get(index)?) == L_PAREN).then(|| group_end(view, tokens, index))
}

/// Words after which core does not read a `(` as a call.
const NOT_CALLED: &[&str] = &[
    "if",
    "while",
    "for",
    "catch",
    "switch",
    "return",
    "throw",
    "else",
    "instanceof",
    "on",
    "when",
    "and",
    "or",
    "not",
    "in",
];

/// The index after the group whose brackets pair with the one at `open`,
/// or the end of the tokens when it has no closer yet.
fn group_end(view: &View, tokens: &[u32], open: usize) -> usize {
    let kind = view.kind(tokens[open]);
    let closer = match kind {
        L_PAREN => R_PAREN,
        L_BRACK => R_BRACK,
        L_BRACE => R_BRACE,
        _ => return open + 1,
    };
    let mut depth = 0i32;
    for (index, &token) in tokens.iter().enumerate().skip(open) {
        let token_kind = view.kind(token);
        if token_kind == kind {
            depth += 1;
        } else if token_kind == closer {
            depth -= 1;
            if depth == 0 {
                return index + 1;
            }
        }
    }
    tokens.len()
}

/// Where `new`'s type ends: after a dotted name, then type arguments when they close.
fn type_end(view: &View, tokens: &[u32], start: usize) -> usize {
    if tokens.get(start).map(|&token| view.kind(token)) != Some(IDENT) {
        return start;
    }
    let mut next = start + 1;
    while tokens.get(next).map(|&token| view.kind(token)) == Some(TOKEN_DOT)
        && tokens.get(next + 1).map(|&token| view.kind(token)) == Some(IDENT)
    {
        next += 2;
    }
    if tokens.get(next).map(|&token| view.kind(token)) == Some(LT) {
        if let Some(end) = skip_type_args(view, tokens, next) {
            return end;
        }
        // `new Map<String, ` while typing: the type runs as far as type
        // tokens go.
        while tokens
            .get(next)
            .is_some_and(|&token| is_type_token(view.kind(token)))
        {
            next += 1;
        }
    }
    next
}

/// The index after balanced type arguments, or `None` when they do not
/// close or hold something else than a type.
fn skip_type_args(view: &View, tokens: &[u32], open: usize) -> Option<usize> {
    let mut depth = 0i32;
    for (index, &token) in tokens.iter().enumerate().skip(open) {
        let kind = view.kind(token);
        if kind == LT {
            depth += 1;
        } else if kind == GT {
            depth -= 1;
            if depth == 0 {
                return Some(index + 1);
            }
        } else if !matches!(kind, IDENT | TOKEN_DOT | COMMA | L_BRACK | R_BRACK) {
            return None;
        }
    }
    None
}

fn is_type_token(kind: SyntaxKind) -> bool {
    matches!(
        kind,
        IDENT | TOKEN_DOT | COMMA | LT | GT | L_BRACK | R_BRACK
    )
}

/// Whether a bracket opens a query rather than a group.
fn is_query_start(view: &View, tokens: &[u32], open: usize) -> bool {
    tokens.get(open + 1).is_some_and(|&token| {
        let lexeme = Some(view.last_lexeme(token, u32::MAX));
        view.is_word(lexeme, "select") || view.is_word(lexeme, "find")
    })
}

fn word_in(view: &View, token: u32, word: &str) -> bool {
    view.is_word(Some(view.last_lexeme(token, u32::MAX)), word)
}

/// A node's first and last tokens that are not trivia.
fn extent(view: &View, node: NodeId) -> Option<(u32, u32)> {
    Some((first_token(view, node)?, view.last_token(node)?))
}

/// The first token of a node that is not trivia.
fn first_token(view: &View, node: NodeId) -> Option<u32> {
    let first = view.tree.node_first_tok[node as usize];
    let end = view.tree.node_tok_end[node as usize];
    (first..end).find(|&token| !view.is_skipped(token))
}

/// The query's tokens as lexemes.
fn lexemes_of(view: &View, node: NodeId) -> Vec<Lexeme> {
    let first = view.tree.node_first_tok[node as usize];
    let end = view.tree.node_tok_end[node as usize];
    let tokens: Vec<u32> = (first..end)
        .filter(|&token| !view.is_skipped(token))
        .collect();
    view.lexemes(&tokens)
}

/// The place inside the query holding an offset.
fn place_in(
    view: &View,
    root: NodeId,
    query: NodeId,
    offset: u32,
    lexemes: &[Lexeme],
) -> SoqlPlace {
    let reading = view.read_query(query, None);
    let top = top_query(view, query, root);
    let object = reading.object.and_then(|range| index_of(lexemes, range));
    let alias = reading.alias.and_then(|range| index_of(lexemes, range));
    let (Some(token), Some(object)) = (name_at(lexemes, offset), object) else {
        return SoqlPlace::Other;
    };
    // A `TYPEOF` clause names fields of the objects its `WHEN`s list, not of
    // the queried one; they are left unanswered.
    if reading.has_typeof && is_in_typeof(view, &lexemes[..=token]) {
        return SoqlPlace::Other;
    }
    // `FROM Account.` while typing: the object is not known yet.
    if lexemes.get(object + 1).is_some_and(|next| next.kind == DOT) {
        return SoqlPlace::Other;
    }

    // A dotted FROM names the relationship last (`Account.Contacts`), and is
    // only written in a child subquery.
    let mut from_start = object;
    while from_start >= 2
        && lexemes[from_start - 1].kind == DOT
        && lexemes[from_start - 2].kind == WORD
    {
        from_start -= 2;
    }
    let is_dotted = from_start < object;
    let reads_object = view.node_kind(query) != SOQL_SUBQUERY || view.is_semi_join(query);
    if is_dotted && (reads_object || !is_adjacent_run(lexemes, from_start, object)) {
        return SoqlPlace::Other;
    }
    let object_text = text_of(view, lexemes[object]);

    // A child-relationship subquery reads a relationship of the outer query's
    // object, which a dotted FROM names again.
    let outer_object = if top == query {
        None
    } else {
        let outer_lexemes = lexemes_of(view, top);
        view.read_query(top, None)
            .object
            .and_then(|range| index_of(&outer_lexemes, range))
            .and_then(|index| {
                let before = index > 0 && outer_lexemes[index - 1].kind == DOT;
                let after = outer_lexemes
                    .get(index + 1)
                    .is_some_and(|next| next.kind == DOT);
                (!before && !after).then(|| text_of(view, outer_lexemes[index]))
            })
    };
    let mut parent: Option<String> = None;
    if is_dotted {
        let span = text_span(view, lexemes[from_start], lexemes[object - 2]);
        if outer_object.is_some_and(|outer| !span.eq_ignore_ascii_case(outer)) {
            return SoqlPlace::Other;
        }
        parent = Some(span.to_string());
    } else if !reads_object {
        let Some(outer) = outer_object else {
            return SoqlPlace::Other;
        };
        parent = Some(outer.to_string());
    }

    if token >= from_start && token <= object {
        let Some(parent) = parent else {
            return SoqlPlace::Object {
                object: object_text.to_string(),
            };
        };
        if token == object {
            return SoqlPlace::Relationship {
                parent,
                relationship: object_text.to_string(),
            };
        }
        // Only the first part of a dotted FROM names an object on its own.
        return if token == from_start {
            SoqlPlace::Object {
                object: text_of(view, lexemes[from_start]).to_string(),
            }
        } else {
            SoqlPlace::Other
        };
    }
    if Some(token) == alias {
        return SoqlPlace::Other;
    }

    field_at(view, lexemes, token, alias, object_text.to_string(), parent)
}

/// Whether the last of a query's lexemes is inside a `TYPEOF … END`.
fn is_in_typeof(view: &View, lexemes: &[Lexeme]) -> bool {
    let is_word = |lexeme: &Lexeme, word: &str| view.is_word(Some(*lexeme), word);
    lexemes
        .iter()
        .rev()
        .find_map(|lexeme| {
            if is_word(lexeme, "typeof") {
                Some(true)
            } else {
                // The `END` itself is a keyword, which names nothing.
                is_word(lexeme, "end").then_some(false)
            }
        })
        .unwrap_or(false)
}

/// The outermost query holding `query`, stopping at a bind: a query in a bind
/// of another is read with it, so nothing above the bind is its parent.
fn top_query(view: &View, query: NodeId, root: NodeId) -> NodeId {
    if query == root {
        return query;
    }
    let mut top = query;
    let mut node = view.parent(query);
    while node != NO_NODE {
        match view.node_kind(node) {
            BIND => break,
            SOQL_EXPR | SOQL_SUBQUERY => top = node,
            _ => {}
        }
        if node == root {
            break;
        }
        node = view.parent(node);
    }
    top
}

/// The identifier an offset is in or touches, in a query's tokens, or `None`.
fn name_at(lexemes: &[Lexeme], offset: u32) -> Option<usize> {
    for (index, lexeme) in lexemes.iter().enumerate() {
        if lexeme.start > offset {
            return None;
        }
        if lexeme.kind == WORD && offset <= lexeme.end {
            return Some(index);
        }
    }
    None
}

/// A name in a query that is not its FROM: a field path, or `other`.
fn field_at(
    view: &View,
    lexemes: &[Lexeme],
    token: usize,
    alias: Option<usize>,
    object: String,
    parent: Option<String>,
) -> SoqlPlace {
    // The dotted name around the token, written without spaces.
    let mut first = token;
    while first >= 2
        && lexemes[first - 1].kind == DOT
        && lexemes[first - 2].kind == WORD
        && is_adjacent_run(lexemes, first - 2, first)
    {
        first -= 2;
    }
    let mut last = token;
    while last + 2 < lexemes.len()
        && lexemes[last + 1].kind == DOT
        && lexemes[last + 2].kind == WORD
        && is_adjacent_run(lexemes, last, last + 2)
    {
        last += 2;
    }
    // A dot left over at either end (`Owner.`), or an aggregate's alias
    // (`COUNT(Id) total`).
    let dot_before =
        first > 0 && lexemes[first - 1].kind == DOT && is_adjacent_run(lexemes, first - 1, first);
    let dot_after = lexemes.get(last + 1).is_some_and(|next| next.kind == DOT)
        && is_adjacent_run(lexemes, last, last + 1);
    if dot_before || dot_after || (first > 0 && lexemes[first - 1].kind == RPAREN) {
        return SoqlPlace::Other;
    }

    let parts: Vec<&str> = (first..=last)
        .step_by(2)
        .map(|index| text_of(view, lexemes[index]))
        .collect();
    // A keyword, or a function rather than a field: `COUNT(`, `toLabel(`.
    if KEYWORDS
        .iter()
        .any(|word| parts[0].eq_ignore_ascii_case(word))
        || lexemes
            .get(last + 1)
            .is_some_and(|next| next.kind == LPAREN)
    {
        return SoqlPlace::Other;
    }

    // `a.Owner.Name` with alias `a` is the path `Owner.Name` of the object,
    // and so is `Contact.Owner.Name` in a query of `Contact`.
    let alias_text = alias.map(|index| text_of(view, lexemes[index]));
    let is_qualified = parts.len() > 1
        && (alias_text.is_some_and(|alias| parts[0].eq_ignore_ascii_case(alias))
            || parts[0].eq_ignore_ascii_case(&object));
    let path: Vec<String> = parts[usize::from(is_qualified)..]
        .iter()
        .map(|part| (*part).to_string())
        .collect();
    // Parts after the token count back from the last; on a qualifier it is -1.
    let after = (last - token) / 2;
    let Some(segment) = path.len().checked_sub(after + 1) else {
        // An alias names nothing; the object's own name does, unless it is a
        // subquery's relationship.
        return if parent.is_none() && text_of(view, lexemes[token]).eq_ignore_ascii_case(&object) {
            SoqlPlace::Object { object }
        } else {
            SoqlPlace::Other
        };
    };
    SoqlPlace::Field {
        object,
        path,
        segment: segment as u32,
        parent,
    }
}

/// Whether tokens from `first` to `last` are written with nothing between them.
fn is_adjacent_run(lexemes: &[Lexeme], first: usize, last: usize) -> bool {
    (first..last).all(|index| {
        lexemes
            .get(index + 1)
            .is_some_and(|next| lexemes[index].end == next.start)
    })
}

/// Where a lexeme is in a list of them.
fn index_of(lexemes: &[Lexeme], range: (u32, u32)) -> Option<usize> {
    lexemes
        .iter()
        .position(|lexeme| (lexeme.start, lexeme.end) == range)
}

fn text_of<'a>(view: &View<'a>, lexeme: Lexeme) -> &'a str {
    &view.text[lexeme.start as usize..lexeme.end as usize]
}

fn text_span<'a>(view: &View<'a>, first: Lexeme, last: Lexeme) -> &'a str {
    &view.text[first.start as usize..last.end as usize]
}

/// Whether an offset can be in a query at all: the text's first `select`
/// word starts at or before it.
pub(crate) fn has_select_before(text: &str, offset: u32) -> bool {
    select_starts_between(text.as_bytes(), 0, offset)
}

/// Whether the word `select`, in any case, starts at a byte index from
/// `from` up to `to`. One loop serves both callers: with its test moved into
/// a function of its own, questions in a large file were measured 15% slower.
fn select_starts_between(bytes: &[u8], from: usize, to: u32) -> bool {
    let mut index = from;
    // A match starting after the offset cannot be the first one at or before it.
    while index + 6 <= bytes.len() && index as u32 <= to {
        if bytes[index..index + 6].eq_ignore_ascii_case(b"select")
            && (index == 0 || !is_word_byte(bytes[index - 1]))
            && (index + 6 == bytes.len() || !is_word_byte(bytes[index + 6]))
        {
            return true;
        }
        index += 1;
    }
    false
}

/// A byte `\w` counts in a word boundary, as JavaScript's `\b` does.
fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}
