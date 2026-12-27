//! One file's text as the resolver reads it: tokens with their bracket partners, and the small questions about neighbouring tokens that every
//! larger question is made of.
//!
//! Offsets are UTF-16 code units, as editors give them. Tokens are addressed
//! by index; look-around past either end is safe, because [`Source::kind`]
//! answers `EOF` there. Half-typed code is the normal case, so brackets may
//! have no partner.

use std::sync::OnceLock;

use crate::lexer::{Tokens, kind, tokenize};
use crate::positions::soql::NOT_CALLED;
use crate::syntax::Utf16Map;

pub(super) const IDENT: u8 = kind::IDENT;
pub(super) const NUMBER: u8 = kind::NUMBER;
pub(super) const STRING: u8 = kind::STRING;
pub(super) const EOF: u8 = kind::EOF;

/// How deep type arguments may nest before a type is given up on.
const MAX_TYPE_DEPTH: u32 = 16;

/// How many tokens an argument is followed for.
const MAX_ARGUMENT_SCAN: isize = 1024;

const AGGREGATE_FUNCTIONS: &[&str] = &["avg", "count", "count_distinct", "max", "min", "sum"];

/// What an inline query yields, as far as its text says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum QueryResult {
    /// `SELECT COUNT() FROM …`.
    RowCount,
    /// An aggregate function in the select list, or `GROUP BY`.
    Aggregate,
    /// Records of the object this token names.
    Records(usize),
}

/// What reading a text yields, apart from the text: its tokens, bracket pairs
/// and offset map. An open document keeps it from one question to the next
/// until the document changes.
pub(crate) struct Lexed {
    tokens: Tokens,
    /// Byte offsets, for a text that is not ASCII throughout.
    utf16: Option<Utf16Map>,
    pairs: Vec<Option<usize>>,
    /// Where the inline queries are, read once.
    queries: OnceLock<Queries>,
}

/// The SOQL queries and SOSL searches of a text, outside others.
#[derive(Default)]
struct Queries {
    /// `[` and `]` of each closed one.
    closed: Vec<(usize, usize)>,
    /// `[` of the first left unclosed, as while typing.
    first_unclosed: Option<usize>,
}

impl Lexed {
    pub(crate) fn new(text: &str) -> Self {
        let units: Vec<u16> = text.encode_utf16().collect();
        let tokens = tokenize(&units);
        let pairs = match_brackets(&tokens);
        Self {
            tokens,
            utf16: (!text.is_ascii()).then(|| Utf16Map::new(text)),
            pairs,
            queries: OnceLock::new(),
        }
    }

    /// Retained bytes.
    pub(crate) fn heap_bytes(&self) -> usize {
        let Tokens {
            kind,
            start,
            end,
            docs,
        } = &self.tokens;
        kind.capacity()
            + (start.capacity() + end.capacity() + docs.capacity()) * size_of::<u32>()
            + self.pairs.capacity() * size_of::<Option<usize>>()
            + self.utf16.as_ref().map_or(0, Utf16Map::heap_bytes)
            + self.queries.get().map_or(0, |queries| {
                queries.closed.capacity() * size_of::<(usize, usize)>()
            })
    }
}

/// A [`Lexed`] read for one question, or one an open document keeps.
enum Reading<'t> {
    Owned(Lexed),
    Kept(&'t Lexed),
}

/// A text with its tokens and bracket pairs.
pub(super) struct Source<'t> {
    text: &'t str,
    reading: Reading<'t>,
}

impl<'t> Source<'t> {
    pub fn new(text: &'t str) -> Self {
        Self {
            text,
            reading: Reading::Owned(Lexed::new(text)),
        }
    }

    /// A text with what was read of it before. `lexed` must be of `text`.
    pub fn read(text: &'t str, lexed: &'t Lexed) -> Self {
        Self {
            text,
            reading: Reading::Kept(lexed),
        }
    }

    fn lexed(&self) -> &Lexed {
        match &self.reading {
            Reading::Owned(lexed) => lexed,
            Reading::Kept(lexed) => lexed,
        }
    }

    pub fn tokens(&self) -> &Tokens {
        &self.lexed().tokens
    }

    pub fn len(&self) -> usize {
        self.lexed().tokens.len()
    }

    /// A token's kind; `EOF` outside the file, a negative index included.
    pub fn kind(&self, token: isize) -> u8 {
        usize::try_from(token)
            .ok()
            .and_then(|token| self.lexed().tokens.kind.get(token).copied())
            .unwrap_or(EOF)
    }

    pub fn is(&self, token: isize, punctuation: u8) -> bool {
        self.kind(token) == punctuation
    }

    pub fn start(&self, token: isize) -> u32 {
        self.lexed().tokens.start[token as usize]
    }

    pub fn end(&self, token: isize) -> u32 {
        self.lexed().tokens.end[token as usize]
    }

    /// The text between two UTF-16 offsets; empty when they are out of range.
    pub fn slice(&self, start: u32, end: u32) -> &'t str {
        let byte = |offset: u32| {
            self.lexed()
                .utf16
                .as_ref()
                .map_or(offset, |utf16| utf16.to_byte(offset)) as usize
        };
        self.text.get(byte(start)..byte(end)).unwrap_or_default()
    }

    /// A token's text; empty outside the file.
    pub fn raw(&self, token: isize) -> &'t str {
        if self.kind(token) == EOF {
            return "";
        }
        self.slice(self.start(token), self.end(token))
    }

    /// An identifier's text; empty for other tokens.
    pub fn name(&self, token: isize) -> &'t str {
        if self.is(token, IDENT) {
            self.raw(token)
        } else {
            ""
        }
    }

    /// Whether a token is an identifier spelled `word`, ignoring case.
    pub fn is_word(&self, token: isize, word: &str) -> bool {
        self.name(token).eq_ignore_ascii_case(word)
    }

    pub fn is_any_word(&self, token: isize, words: &[&str]) -> bool {
        let name = self.name(token);
        !name.is_empty() && words.iter().any(|word| name.eq_ignore_ascii_case(word))
    }

    /// A bracket's partner; `None` when unmatched and for other tokens.
    pub fn pair(&self, token: isize) -> Option<isize> {
        let token = usize::try_from(token).ok()?;
        (*self.lexed().pairs.get(token)?).map(|partner| partner as isize)
    }

    /// The closer of an opening bracket.
    pub fn close(&self, open: isize) -> Option<isize> {
        self.pair(open).filter(|&close| close > open)
    }

    /// Source text of tokens `from` to `to`, without what is between them.
    pub fn join(&self, from: isize, to: isize) -> String {
        (from..=to).map(|token| self.raw(token)).collect()
    }

    /// The last token starting before an offset, or -1.
    pub fn last_before(&self, offset: u32) -> isize {
        self.lexed()
            .tokens
            .start
            .partition_point(|&start| start < offset) as isize
            - 1
    }

    /// The token that starts at an offset.
    pub fn starting_at(&self, offset: u32) -> Option<isize> {
        self.lexed()
            .tokens
            .start
            .binary_search(&offset)
            .ok()
            .map(|token| token as isize)
    }

    /// The identifier at or touching an offset.
    pub fn identifier_at(&self, offset: u32) -> Option<isize> {
        let first = self.lexed().tokens.end.partition_point(|&end| end < offset);
        (first..self.len())
            .take_while(|&token| self.lexed().tokens.start[token] <= offset)
            .map(|token| token as isize)
            .find(|&token| self.is(token, IDENT))
    }

    /// The token before `.name` or `?.name`.
    pub fn before_dot(&self, name: isize) -> isize {
        if self.is(name - 2, b'?') {
            name - 3
        } else {
            name - 2
        }
    }

    /// The first name of the dotted names ending at a token.
    pub fn chain_start(&self, token: isize) -> isize {
        let mut first = token;
        while self.is(first - 1, b'.') && self.is(first - 2, IDENT) {
            first -= 2;
        }
        first
    }

    /// Token after a type reference starting at a token: a dotted name, type
    /// arguments, then any number of `[]`. `None` when no type can be read.
    pub fn type_end(&self, at: isize) -> Option<isize> {
        self.type_end_within(at, 0)
    }

    fn type_end_within(&self, at: isize, depth: u32) -> Option<isize> {
        if depth > MAX_TYPE_DEPTH || !self.is(at, IDENT) {
            return None;
        }
        let mut next = at + 1;
        while self.is(next, b'.') && self.is(next + 1, IDENT) {
            next += 2;
        }
        if self.is(next, b'<') {
            loop {
                next = self.type_end_within(next + 1, depth + 1)?;
                if !self.is(next, b',') {
                    break;
                }
            }
            if !self.is(next, b'>') {
                return None;
            }
            next += 1;
        }
        while self.is(next, b'[') && self.is(next + 1, b']') {
            next += 2;
        }
        Some(next)
    }

    /// The token before the `<` that a `>` closes, going back over balanced
    /// angle brackets; -2 when nothing opens it.
    pub fn before_type_arguments(&self, close: isize) -> isize {
        let mut depth = 0;
        let mut cursor = close;
        while cursor >= 0 {
            if self.is(cursor, b'>') {
                depth += 1;
            } else if self.is(cursor, b'<') {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            cursor -= 1;
        }
        cursor - 1
    }

    /// Whether a brace holds the values of `new T<…>{}` or `new T[]{}`.
    pub fn is_initializer(&self, open: isize) -> bool {
        matches!(self.kind(open - 1), b'>' | b']')
    }

    /// Whether, after an unclosed argument list, the next statement starts at a
    /// token, as while `call(` is typed above `x.y = z;`: what follows holds an
    /// assignment outside brackets of its own and reaches `;` or the block's
    /// `}` before a `,` or `)`. Nothing here may scan without limit, so a long
    /// argument is taken as one.
    pub fn starts_statement(&self, from: isize) -> bool {
        let mut brackets = 0;
        let mut assigns = false;
        for token in from..from + MAX_ARGUMENT_SCAN {
            match self.kind(token) {
                b'{' => return false,
                b'}' | EOF => return assigns,
                b';' if brackets == 0 => return assigns,
                b'(' | b'[' => brackets += 1,
                b')' | b']' | b',' if brackets == 0 => return false,
                b')' | b']' => brackets -= 1,
                b'=' if brackets == 0 => assigns = true,
                _ => {}
            }
        }
        false
    }

    /// Whether a `[` opens an inline query: SOQL or SOSL.
    pub fn is_query_open(&self, open: isize) -> bool {
        self.is_word(open + 1, "select") || self.is_word(open + 1, "find")
    }

    /// Whether a `[` surely opens a query or search: `find` alone may be an
    /// index's name, so its term or bind must follow.
    fn is_query_start(&self, open: isize) -> bool {
        self.is(open, b'[')
            && (self.is_word(open + 1, "select")
                || self.is_word(open + 1, "find")
                    && (self.is(open + 2, STRING) || self.is(open + 2, b':')))
    }

    /// Whether a token is SOQL or SOSL rather than Apex: in a closed inline
    /// query or search, and not in one of its binds.
    pub fn is_soql_outside_binds(&self, token: isize) -> bool {
        let queries = &self.queries().closed;
        let found = queries.partition_point(|&(_, close)| (close as isize) <= token);
        queries.get(found).is_some_and(|&(open, close)| {
            token > open as isize && self.is_soql_in(open as isize, close as isize, token)
        })
    }

    /// Whether a token may be SOQL rather than Apex: as
    /// [`Self::is_soql_outside_binds`] says, or after a query left unclosed,
    /// whose end only the parser can tell.
    pub fn may_be_soql(&self, token: isize) -> bool {
        self.is_soql_outside_binds(token)
            || self
                .queries()
                .first_unclosed
                .is_some_and(|open| token > open as isize)
    }

    /// The text of the closed query around a token, brackets included, and
    /// its UTF-16 offset, so that the query can be read without the rest of
    /// the file. `None` outside a query and after one left unclosed, where
    /// only the whole text says where a query is.
    pub fn closed_query_at(&self, token: isize) -> Option<(u32, &'t str)> {
        let queries = self.queries();
        if queries
            .first_unclosed
            .is_some_and(|open| token > open as isize)
        {
            return None;
        }
        let found = queries
            .closed
            .partition_point(|&(_, close)| (close as isize) <= token);
        let &(open, close) = queries.closed.get(found)?;
        if token <= open as isize {
            return None;
        }
        let start = self.start(open as isize);
        Some((start, self.slice(start, self.end(close as isize))))
    }

    fn queries(&self) -> &Queries {
        self.lexed().queries.get_or_init(|| {
            let mut queries = Queries::default();
            let mut at = 0;
            while at < self.len() {
                let open = at as isize;
                if self.is_query_start(open) {
                    if let Some(close) = self.close(open) {
                        queries.closed.push((at, close as usize));
                        at = close as usize;
                    } else {
                        queries.first_unclosed.get_or_insert(at);
                    }
                }
                at += 1;
            }
            queries
        })
    }

    /// Whether a token between the brackets of a query is that query's or one
    /// of its subqueries' own, rather than a bind's.
    fn is_soql_in(&self, open: isize, close: isize, token: isize) -> bool {
        let mut at = open + 1;
        while at < close && at <= token {
            if self.is(at, b':') && matches!(self.kind(at + 1), IDENT | b'(' | b'[') {
                let end = self.operand_end(at + 1, close);
                if token < end {
                    // A query inside the bind is SOQL again.
                    return (at..end)
                        .filter(|&inner| self.is_query_start(inner))
                        .find_map(|inner| {
                            let inner_close = self.close(inner)?;
                            (inner <= token && token <= inner_close)
                                .then(|| self.is_soql_in(inner, inner_close, token))
                        })
                        .unwrap_or(false);
                }
                at = end;
            } else {
                at += 1;
            }
        }
        true
    }

    /// Token after the one operand a bind reads: a primary with its member,
    /// call and index suffixes.
    fn operand_end(&self, from: isize, stop: isize) -> isize {
        let after_group = |open: isize| {
            self.close(open)
                .filter(|&close| close < stop)
                .map_or(stop, |close| close + 1)
        };
        let mut next = match self.kind(from) {
            b'(' | b'[' => after_group(from),
            IDENT if self.is_word(from, "new") => {
                let mut next = self.constructed_type_end(from + 1, stop);
                if self.is(next, b'[') {
                    next = after_group(next);
                }
                if matches!(self.kind(next), b'(' | b'{') {
                    next = after_group(next);
                }
                next
            }
            IDENT if self.is(from + 1, b'(') && !self.is_any_word(from, NOT_CALLED) => {
                after_group(from + 1)
            }
            _ => from + 1,
        };
        while next < stop {
            let dot = if self.is(next, b'?') { next + 1 } else { next };
            if self.is(dot, b'.') {
                if !self.is(dot + 1, IDENT) {
                    return dot + 1;
                }
                next = dot + 2;
                if self.is(next, b'(') {
                    next = after_group(next);
                }
            } else if self.is(next, b'[') && !self.is_query_open(next) {
                next = after_group(next);
            } else {
                break;
            }
        }
        next.min(stop)
    }

    /// Token after the type of a `new`, whose `[]` is a size and not read.
    fn constructed_type_end(&self, from: isize, stop: isize) -> isize {
        if !self.is(from, IDENT) {
            return from;
        }
        let mut next = from + 1;
        while self.is(next, b'.') && self.is(next + 1, IDENT) {
            next += 2;
        }
        if self.is(next, b'<') {
            let mut depth = 0;
            while next < stop {
                match self.kind(next) {
                    b'<' => depth += 1,
                    b'>' => {
                        depth -= 1;
                        if depth == 0 {
                            return next + 1;
                        }
                    }
                    IDENT | b'.' | b',' | b'[' | b']' => {}
                    _ => break,
                }
                next += 1;
            }
        }
        next
    }

    /// What the closed query opening at `open` yields. `None` for SOSL, and
    /// for a query without one plain object after its `FROM`.
    pub fn query_result(&self, open: isize) -> Option<QueryResult> {
        if !self.is_word(open + 1, "select") {
            return None;
        }
        let close = self.close(open)?;
        let mut object = None;
        let mut is_aggregate = false;
        let mut is_in_select = true;
        let mut is_in_typeof = false;
        let mut at = open + 2;
        while at < close {
            match self.kind(at) {
                b'(' => {
                    let is_function = self.is_any_word(at - 1, AGGREGATE_FUNCTIONS);
                    is_aggregate |= is_in_select && is_function;
                    let is_subquery = self.is_word(at + 1, "select");
                    // Inside `FORMAT(MIN(x))` the select list goes on.
                    if is_subquery || !is_in_select {
                        at = self.close(at).unwrap_or(close);
                    }
                }
                b':' if matches!(self.kind(at + 1), IDENT | b'(' | b'[') => {
                    at = self.operand_end(at + 1, close);
                    continue;
                }
                IDENT if self.is_word(at, "typeof") => is_in_typeof = true,
                IDENT if self.is_word(at, "end") => is_in_typeof = false,
                IDENT if !is_in_typeof && self.is_word(at, "from") => {
                    is_in_select = false;
                    if object.is_none() && self.is(at + 1, IDENT) {
                        let mut last = at + 1;
                        while self.is(last + 1, b'.') && self.is(last + 2, IDENT) {
                            last += 2;
                        }
                        object = Some(last);
                        at = last;
                    }
                }
                IDENT if self.is_word(at, "group") && self.is_word(at + 1, "by") => {
                    is_aggregate = true;
                }
                _ => {}
            }
            at += 1;
        }

        let object = object?;
        let is_row_count = self.is_word(open + 2, "count")
            && self.is(open + 3, b'(')
            && self.is(open + 4, b')')
            && self.is_word(open + 5, "from");
        if is_row_count {
            return Some(QueryResult::RowCount);
        }
        if is_aggregate {
            return Some(QueryResult::Aggregate);
        }
        let is_dotted = self.is(object - 1, b'.') || self.is(object + 1, b'.');
        (!is_dotted).then_some(QueryResult::Records(object as usize))
    }
}

/// Partner of every bracket token, in one pass with a stack of open ones.
///
/// Half-typed code is often unbalanced. A stray `)` or `]` stays unmatched and
/// changes nothing. A `}` discards the openers above the nearest `{` and pairs
/// with that one, so a missing `)` inside a block spoils only that block.
fn match_brackets(tokens: &Tokens) -> Vec<Option<usize>> {
    let mut pairs = vec![None; tokens.len()];
    let mut openers: Vec<usize> = Vec::new();
    for (token, &kind) in tokens.kind.iter().enumerate() {
        let opener = match kind {
            b'(' | b'[' | b'{' => {
                openers.push(token);
                continue;
            }
            b')' => b'(',
            b']' => b'[',
            b'}' => b'{',
            _ => continue,
        };
        if kind == b'}' {
            while openers.last().is_some_and(|&top| tokens.kind[top] != b'{') {
                openers.pop();
            }
        }
        if let Some(open) = openers.pop_if(|top| tokens.kind[*top] == opener) {
            pairs[token] = Some(open);
            pairs[open] = Some(token);
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::{IDENT, QueryResult, Source};
    use crate::positions::soql::soql_place;
    use crate::syntax::Document;

    #[test]
    fn a_closing_brace_discards_unclosed_groups_in_its_block() {
        let source = Source::new("{ f(a[1; } g()");
        assert_eq!(source.pair(0), Some(7));
        assert_eq!(source.pair(2), None);
        assert_eq!(source.pair(9), Some(10));
    }

    #[test]
    fn reads_what_a_query_yields() {
        let yields = |query: &str| {
            let source = Source::new(query);
            source.query_result(0).map(|result| match result {
                QueryResult::RowCount => "count".to_owned(),
                QueryResult::Aggregate => "aggregate".to_owned(),
                QueryResult::Records(object) => source.raw(object as isize).to_owned(),
            })
        };
        let records = |name: &str| Some(name.to_owned());
        assert_eq!(yields("[SELECT Id FROM Account]"), records("Account"));
        assert_eq!(yields("[SELECT COUNT() FROM Account]"), records("count"));
        assert_eq!(
            yields("[SELECT FORMAT(MIN(Amount)) FROM Opportunity]"),
            records("aggregate")
        );
        assert_eq!(
            yields("[SELECT Id, (SELECT COUNT(Id) FROM Contacts) FROM Account]"),
            records("Account")
        );
        assert_eq!(
            yields("[SELECT Name FROM Account GROUP BY Name]"),
            records("aggregate")
        );
        assert_eq!(yields("[SELECT Id FROM Account.Contacts]"), None);
        assert_eq!(yields("[FIND 'x' IN ALL FIELDS]"), None);
    }

    #[test]
    fn a_bind_is_apex_and_a_query_inside_it_is_soql_again() {
        let source = Source::new(
            "[SELECT Id FROM A WHERE Id IN :ids.get([SELECT x FROM B]) AND Name = 'n']",
        );
        let is_soql = |word: &str| {
            let token = (0..source.len() as isize)
                .find(|&token| source.is_word(token, word))
                .unwrap();
            source.is_soql_outside_binds(token)
        };
        assert!(is_soql("a"));
        assert!(!is_soql("ids"));
        assert!(!is_soql("get"));
        assert!(is_soql("x"));
        assert!(is_soql("name"));
    }

    #[test]
    fn navigation_reads_binds_where_this_reader_does() {
        let queries = [
            "SELECT Id FROM A WHERE x = :a.b AND y = :c?.d?.e AND z = :f",
            "SELECT Id FROM A WHERE x = :a?.b() AND y = :c()?.d AND z = :e[0]?.f",
            "SELECT Id FROM A WHERE x = :(a)?.b AND y = :new C()?.d AND z = :e /*.*/ ?. f",
            "SELECT Id FROM A WHERE x = :get(a).b[c].d AND y > :e + f LIMIT :g",
            "SELECT Id FROM A WHERE x IN :new List<Id>{a} AND y IN :new Set<Id>(b) ORDER BY z",
            "SELECT Id FROM A WHERE x IN :new Map<Id, B>([SELECT Id FROM B WHERE y = :c]).keySet()",
            "SELECT Id, (SELECT Id FROM Cs WHERE x = :a?.b) FROM A WHERE y = :[SELECT z FROM B].z",
        ];
        for query in queries {
            let text = format!("class C {{ Object o = [{query}]; }}");
            let source = Source::new(&text);
            let document = Document::open(text.clone());
            let open = (0..source.len() as isize)
                .find(|&token| source.is(token, b'['))
                .unwrap();
            let close = source.close(open).unwrap();
            for token in (open..close).filter(|&token| source.kind(token) == IDENT) {
                let start = source.start(token);
                assert_eq!(
                    soql_place(&document, start + 1).is_some(),
                    source.is_soql_outside_binds(token),
                    "`{}` at {start} of {query}",
                    source.raw(token),
                );
            }
        }
    }

    #[test]
    fn a_search_is_not_apex_and_an_index_named_find_is() {
        let source = Source::new("[FIND 'x' RETURNING Account(Id)]; l[find]; l[find + one];");
        let is_query = |word: &str| {
            let token = (0..source.len() as isize)
                .find(|&token| source.is_word(token, word))
                .unwrap();
            source.is_soql_outside_binds(token)
        };
        assert!(is_query("account"));
        assert!(!is_query("one"));
        assert!(!is_query("l"));
    }

    #[test]
    fn slices_text_after_characters_wider_than_a_byte() {
        let source = Source::new("'é😀' name");
        assert_eq!(source.raw(1), "name");
        assert_eq!(source.identifier_at(source.start(1)), Some(1));
    }
}
