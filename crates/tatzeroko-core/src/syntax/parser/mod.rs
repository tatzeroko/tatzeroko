//! Error-tolerant recursive-descent parser producing events (start node, token,
//! finish node), in the style of rust-analyzer. Events are turned into a tree by
//! a [`crate::syntax::sink::Sink`], so the same parser feeds both tree representations.
//!
//! Tolerance rules:
//! - the parser never fails and every token is consumed exactly once;
//! - a token that fits nowhere becomes an `ERROR` node;
//! - a missing token is a diagnostic, never a synthesised token;
//! - nesting beyond [`MAX_DEPTH`] reads the rest of the group, iteratively, as one `ERROR` node.

mod exprs;
mod items;
mod soql;
mod stmts;

use crate::syntax::kinds::SyntaxKind::{
    self, EOF, ERROR, IDENT, L_BRACE, L_BRACK, L_PAREN, R_BRACE, R_BRACK, R_PAREN, SEMI,
};
use crate::syntax::lexer::Lexed;

/// Parse errors: the input token each was found at, and a message.
pub(crate) type Diagnostics = Vec<(u32, &'static str)>;

/// Nesting beyond this reads the rest of the group as one `ERROR` node.
pub const MAX_DEPTH: u32 = 256;

/// Words the grammar treats specially; Apex is case-insensitive, so these are
/// matched on the lower-cased token text. Everything else is `None`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Kw {
    None,
    // Apex
    Abstract,
    After,
    Before,
    Break,
    Catch,
    Class,
    Continue,
    Delete,
    Do,
    Else,
    Enum,
    Extends,
    False,
    Final,
    Finally,
    For,
    Get,
    Global,
    If,
    Implements,
    Inherited,
    Instanceof,
    Insert,
    Interface,
    Merge,
    New,
    Null,
    On,
    Override,
    Private,
    Protected,
    Public,
    Return,
    Set,
    Sharing,
    Static,
    Super,
    Switch,
    Testmethod,
    This,
    Throw,
    Transient,
    Trigger,
    True,
    Try,
    Undelete,
    Update,
    Upsert,
    Virtual,
    Webservice,
    Void,
    When,
    While,
    With,
    Without,
    As,
    // SOQL / SOSL
    Select,
    From,
    Where,
    Group,
    Having,
    Order,
    Limit,
    Offset,
    Find,
    Using,
    Returning,
}

fn keyword(word: &[u8]) -> Kw {
    use Kw::{
        Abstract, After, As, Before, Break, Catch, Class, Continue, Delete, Do, Else, Enum,
        Extends, False, Final, Finally, Find, For, From, Get, Global, Group, Having, If,
        Implements, Inherited, Insert, Instanceof, Interface, Limit, Merge, New, None, Null,
        Offset, On, Order, Override, Private, Protected, Public, Return, Returning, Select, Set,
        Sharing, Static, Super, Switch, Testmethod, This, Throw, Transient, Trigger, True, Try,
        Undelete, Update, Upsert, Using, Virtual, Void, Webservice, When, Where, While, With,
        Without,
    };
    if word.len() > 12 || word.len() < 2 {
        return Kw::None;
    }
    let mut buf = [0u8; 12];
    for (i, c) in word.iter().enumerate() {
        buf[i] = c.to_ascii_lowercase();
    }
    match &buf[..word.len()] {
        b"abstract" => Abstract,
        b"as" => As,
        b"after" => After,
        b"before" => Before,
        b"break" => Break,
        b"catch" => Catch,
        b"class" => Class,
        b"continue" => Continue,
        b"delete" => Delete,
        b"do" => Do,
        b"else" => Else,
        b"enum" => Enum,
        b"extends" => Extends,
        b"false" => False,
        b"final" => Final,
        b"finally" => Finally,
        b"for" => For,
        b"get" => Get,
        b"global" => Global,
        b"if" => If,
        b"implements" => Implements,
        b"inherited" => Inherited,
        b"instanceof" => Instanceof,
        b"insert" => Insert,
        b"interface" => Interface,
        b"merge" => Merge,
        b"new" => New,
        b"null" => Null,
        b"on" => On,
        b"override" => Override,
        b"private" => Private,
        b"protected" => Protected,
        b"public" => Public,
        b"return" => Return,
        b"set" => Set,
        b"sharing" => Sharing,
        b"static" => Static,
        b"super" => Super,
        b"switch" => Switch,
        b"testmethod" => Testmethod,
        b"this" => This,
        b"throw" => Throw,
        b"transient" => Transient,
        b"trigger" => Trigger,
        b"true" => True,
        b"try" => Try,
        b"undelete" => Undelete,
        b"update" => Update,
        b"upsert" => Upsert,
        b"virtual" => Virtual,
        b"void" => Void,
        b"webservice" => Webservice,
        b"when" => When,
        b"while" => While,
        b"with" => With,
        b"without" => Without,
        b"select" => Select,
        b"from" => From,
        b"where" => Where,
        b"group" => Group,
        b"having" => Having,
        b"order" => Order,
        b"limit" => Limit,
        b"offset" => Offset,
        b"find" => Find,
        b"using" => Using,
        b"returning" => Returning,
        _ => None,
    }
}

/// Whether a word Apex reserves can never name a declaration, a parameter or
/// a variable: a modifier, a type keyword, `void`, or a word that starts a
/// statement or an expression. Words Apex lets code use as names, such as
/// `get`, `set`, `on`, `after`, `sharing` or the query keywords, are not
/// among them. Recovery ends a broken declaration at such a word, and facts
/// never take one for a name.
pub(crate) fn is_reserved_name(kw: Kw) -> bool {
    items::is_modifier(kw)
        || stmts::is_statement_keyword(kw)
        || matches!(
            kw,
            Kw::Class
                | Kw::Interface
                | Kw::Enum
                | Kw::Trigger
                | Kw::Extends
                | Kw::Implements
                | Kw::Void
        )
}

/// [`is_reserved_name`] for a word as written, in any case.
pub(crate) fn is_reserved_word(word: &str) -> bool {
    is_reserved_name(keyword(word.as_bytes()))
}

/// The parser's view of the tokens: trivia removed, keywords classified.
pub struct Input {
    pub kinds: Vec<SyntaxKind>,
    pub kws: Vec<Kw>,
    /// Index of each token in the raw (trivia-including) stream.
    pub raw: Vec<u32>,
}

impl Input {
    #[must_use]
    pub fn new(text: &str, lexed: &Lexed) -> Input {
        let n = lexed.len();
        let mut kinds = Vec::with_capacity(n * 3 / 4 + 1);
        let mut kws = Vec::with_capacity(n * 3 / 4 + 1);
        let mut raw = Vec::with_capacity(n * 3 / 4 + 1);
        let b = text.as_bytes();
        for i in 0..n {
            let k = lexed.kinds[i];
            if k.is_trivia() {
                continue;
            }
            kinds.push(k);
            raw.push(i as u32);
            kws.push(if k == IDENT {
                let (s, e) = lexed.range(i);
                keyword(&b[s as usize..e as usize])
            } else {
                Kw::None
            });
        }
        raw.push(n as u32);
        Input { kinds, kws, raw }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Event {
    /// `forward_parent` is the distance to a `Start` that must wrap this one (0 = none).
    Start {
        kind: SyntaxKind,
        forward_parent: u32,
    },
    Tombstone,
    /// One tree token made of `n` raw non-trivia tokens (more than one only for joined `>`).
    Token {
        kind: SyntaxKind,
        n: u8,
    },
    Finish,
}

pub struct Parser<'i> {
    input: &'i Input,
    pos: usize,
    pub(crate) events: Vec<Event>,
    /// (token index, message): positions are token indexes, mapped to offsets by the caller.
    pub(crate) errors: Diagnostics,
    depth: u32,
    /// The deepest `depth` reached.
    max_depth: u32,
}

#[must_use]
pub struct Marker {
    pos: u32,
}

#[derive(Clone, Copy)]
pub struct Completed {
    pos: u32,
    pub kind: SyntaxKind,
}

impl Marker {
    pub fn complete(self, p: &mut Parser, kind: SyntaxKind) -> Completed {
        if let Event::Start { kind: k, .. } = &mut p.events[self.pos as usize] {
            *k = kind;
        }
        p.events.push(Event::Finish);
        Completed {
            pos: self.pos,
            kind,
        }
    }
    pub fn abandon(self, p: &mut Parser) {
        if self.pos as usize == p.events.len() - 1 {
            p.events.pop();
        } else {
            p.events[self.pos as usize] = Event::Tombstone;
        }
    }
}

impl Completed {
    /// A new marker that will wrap this completed node.
    pub fn precede(self, p: &mut Parser) -> Marker {
        let m = p.start();
        if let Event::Start { forward_parent, .. } = &mut p.events[self.pos as usize] {
            *forward_parent = m.pos - self.pos;
        }
        m
    }
}

impl<'i> Parser<'i> {
    #[must_use]
    pub fn new(input: &'i Input) -> Self {
        Parser {
            input,
            pos: 0,
            events: Vec::with_capacity(input.kinds.len() * 2),
            errors: Vec::new(),
            depth: 0,
            max_depth: 0,
        }
    }

    #[inline]
    pub(crate) fn nth(&self, n: usize) -> SyntaxKind {
        self.input.kinds.get(self.pos + n).copied().unwrap_or(EOF)
    }
    #[inline]
    pub(crate) fn current(&self) -> SyntaxKind {
        self.nth(0)
    }
    #[inline]
    pub(crate) fn at(&self, k: SyntaxKind) -> bool {
        self.current() == k
    }
    #[inline]
    pub(crate) fn nth_kw(&self, n: usize) -> Kw {
        self.input
            .kws
            .get(self.pos + n)
            .copied()
            .unwrap_or(Kw::None)
    }
    #[inline]
    pub(crate) fn at_kw(&self, kw: Kw) -> bool {
        self.nth_kw(0) == kw
    }
    #[inline]
    pub(crate) fn at_eof(&self) -> bool {
        self.pos >= self.input.kinds.len()
    }
    /// Whether token `n` ahead is directly followed by the next token, with no trivia between.
    #[inline]
    pub(crate) fn joint(&self, n: usize) -> bool {
        let i = self.pos + n;
        i + 1 < self.input.kinds.len() && self.input.raw[i + 1] == self.input.raw[i] + 1
    }
    /// Whether token `i` and the token after it touch, with no trivia between.
    pub(crate) fn joint_at(&self, i: usize) -> bool {
        i + 1 < self.input.kinds.len() && self.input.raw[i + 1] == self.input.raw[i] + 1
    }
    pub(crate) fn kind_at(&self, i: usize) -> SyntaxKind {
        self.input.kinds.get(i).copied().unwrap_or(EOF)
    }
    pub(crate) fn kw_at(&self, i: usize) -> Kw {
        self.input.kws.get(i).copied().unwrap_or(Kw::None)
    }
    pub(crate) fn pos(&self) -> usize {
        self.pos
    }

    pub(crate) fn start(&mut self) -> Marker {
        let pos = self.events.len() as u32;
        self.events.push(Event::Start {
            kind: ERROR,
            forward_parent: 0,
        });
        Marker { pos }
    }
    pub(crate) fn bump(&mut self) {
        if self.at_eof() {
            return;
        }
        let kind = self.current();
        self.events.push(Event::Token { kind, n: 1 });
        self.pos += 1;
    }
    /// Consumes `n` raw tokens as one token of `kind` (joined `>` operators).
    pub(crate) fn bump_joined(&mut self, kind: SyntaxKind, n: u8) {
        self.events.push(Event::Token { kind, n });
        self.pos += n as usize;
    }
    pub(crate) fn eat(&mut self, k: SyntaxKind) -> bool {
        if self.at(k) {
            self.bump();
            true
        } else {
            false
        }
    }
    pub(crate) fn eat_kw(&mut self, kw: Kw) -> bool {
        if self.at_kw(kw) {
            self.bump();
            true
        } else {
            false
        }
    }
    pub(crate) fn error(&mut self, msg: &'static str) {
        self.errors.push((self.pos as u32, msg));
    }
    pub(crate) fn expect(&mut self, k: SyntaxKind, msg: &'static str) -> bool {
        if self.eat(k) {
            true
        } else {
            self.error(msg);
            false
        }
    }
    /// Wraps the current token in an `ERROR` node.
    pub(crate) fn err_and_bump(&mut self, msg: &'static str) {
        self.error(msg);
        let m = self.start();
        self.bump();
        m.complete(self, ERROR);
    }

    /// Enters one level of nesting; false (and nothing consumed) when too deep.
    pub(crate) fn enter(&mut self) -> bool {
        if self.depth >= MAX_DEPTH {
            return false;
        }
        self.depth += 1;
        self.max_depth = self.max_depth.max(self.depth);
        true
    }
    pub(crate) fn leave(&mut self) {
        self.depth -= 1;
    }

    /// Reads tokens into one `ERROR` node without recursion, keeping brackets balanced,
    /// until a token in `stop` at bracket depth 0 (not consumed), a closer of an
    /// enclosing group, or end of file. With `through_semi`, a `;` at depth 0 is consumed and ends it.
    pub(crate) fn skip_balanced(
        &mut self,
        msg: &'static str,
        through_semi: bool,
        stop: &[SyntaxKind],
    ) {
        self.error(msg);
        let m = self.start();
        let mut stack: Vec<SyntaxKind> = Vec::new();
        while !self.at_eof() {
            let k = self.current();
            if stack.is_empty() {
                if stop.contains(&k) || matches!(k, R_PAREN | R_BRACK | R_BRACE) {
                    break;
                }
                if k == SEMI && through_semi {
                    self.bump();
                    break;
                }
            }
            match k {
                L_PAREN => stack.push(R_PAREN),
                L_BRACK => stack.push(R_BRACK),
                L_BRACE => stack.push(R_BRACE),
                R_PAREN | R_BRACK | R_BRACE => {
                    // Pop to the matching opener; a mismatched closer pops nothing.
                    if let Some(p) = stack.iter().rposition(|&c| c == k) {
                        stack.truncate(p);
                    }
                    if stack.is_empty() {
                        self.bump();
                        if !through_semi {
                            continue;
                        }
                        // A statement that ends with a balanced `{...}` ends here.
                        if k == R_BRACE {
                            break;
                        }
                        continue;
                    }
                }
                _ => {}
            }
            self.bump();
        }
        m.complete(self, ERROR);
    }
}

/// What a parse gives: events, errors, and the deepest nesting it reached.
pub struct Parsed {
    /// The events, for the sink.
    pub events: Vec<Event>,
    /// The errors, at input token indexes.
    pub errors: Diagnostics,
    /// The deepest nesting reached; [`MAX_DEPTH`] or more means nesting may
    /// have been read flat.
    pub max_depth: u32,
}

/// Parses a whole file.
#[must_use]
pub fn parse(input: &Input) -> Parsed {
    let mut p = Parser::new(input);
    items::source_file(&mut p);
    Parsed {
        events: p.events,
        errors: p.errors,
        max_depth: p.max_depth,
    }
}

/// Parses a token range that should hold exactly one block (`{ ... }`), for
/// incremental reparsing. `None` if the tokens are not one balanced block.
/// Its nesting counts from 0, where a full parse counts from the depth the
/// block stands at.
#[must_use]
pub fn parse_block(input: &Input) -> Option<Parsed> {
    if input.kinds.first() != Some(&L_BRACE) {
        return None;
    }
    let mut p = Parser::new(input);
    stmts::block(&mut p);
    if !p.at_eof() {
        return None;
    }
    Some(Parsed {
        events: p.events,
        errors: p.errors,
        max_depth: p.max_depth,
    })
}
