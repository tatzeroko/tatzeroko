//! Which variables are in scope at a position, and whether code there runs
//! without an instance.

use std::collections::BTreeMap;

use super::super::declarations::has;
use super::super::source::{EOF, IDENT};
use super::super::{MemberItem, TypeKind};
use super::{KEYWORDS_BEFORE_PAREN, LocalType, NOT_A_TYPE, Resolver};

/// Access modifiers, which are reserved words: `private set;` in a property is
/// an accessor, never a local `set` of type `private`.
const ACCESS_MODIFIERS: &[&str] = &["private", "protected", "public", "global"];

/// Modifiers that may precede a method declared in anonymous Apex.
const METHOD_MODIFIERS: &[&str] = &[
    "private",
    "protected",
    "public",
    "global",
    "static",
    "final",
    "virtual",
    "override",
    "abstract",
    "testmethod",
    "webservice",
];

/// A variable's declared type and the offset of its name; a parameter's
/// offset is its member's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in super::super) struct Variable {
    pub written: String,
    pub offset: u32,
}

/// A variable or parameter in scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in super::super) struct VariableInScope {
    pub name: String,
    pub written: String,
}

/// Declarations by lower-case name.
type Declared = BTreeMap<String, Variable>;

/// What a walk to a token found: each open block's declarations, outermost
/// first.
#[derive(Default)]
struct Scope<'a> {
    blocks: Vec<Declared>,
    /// Header variables not yet given a block.
    pending: Option<Declared>,
    /// The member the token is in, whose parameters are visible.
    member: Option<(&'a MemberItem, u32)>,
    /// The wanted name's declaration, when it is the token itself.
    declared_at: Option<Variable>,
}

impl<'a> Resolver<'a> {
    /// The variable of a name visible at a token: a header variable not yet
    /// given a block first, then the innermost block's, then a parameter.
    pub(in super::super) fn variable(&self, name: &str, token: isize) -> Option<Variable> {
        let wanted = name.to_ascii_lowercase();
        let scope = self.scope_at(token, self.source.start(token), Some(&wanted));
        if scope.declared_at.is_some() {
            return scope.declared_at;
        }
        scope
            .pending
            .iter()
            .chain(scope.blocks.iter().rev())
            .find_map(|declared| declared.get(&wanted).cloned())
            .or_else(|| {
                let (member, offset) = scope.member?;
                let (_, ty) = member
                    .params
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case(&wanted))?;
                Some(Variable {
                    written: ty.written.clone(),
                    offset,
                })
            })
    }

    /// The variables and parameters in scope at an offset, each name once, as
    /// `variable` would resolve it there. Declarations from the token at the
    /// offset on are not yet in scope.
    pub fn variables_at(&self, offset: u32) -> Vec<VariableInScope> {
        // The word being typed, or the token after the offset.
        let token = self
            .source
            .tokens()
            .end
            .partition_point(|&end| end < offset) as isize;
        let scope = self.scope_at(token, offset, None);
        let mut found: BTreeMap<String, VariableInScope> = BTreeMap::new();
        for (name, ty) in scope.member.iter().flat_map(|(member, _)| &member.params) {
            found.insert(
                name.to_ascii_lowercase(),
                VariableInScope {
                    name: name.clone(),
                    written: ty.written.clone(),
                },
            );
        }
        for (word, variable) in scope.blocks.iter().chain(&scope.pending).flatten() {
            let end = variable.offset + word.len() as u32;
            found.insert(
                word.clone(),
                VariableInScope {
                    name: self.source.slice(variable.offset, end).to_owned(),
                    written: variable.written.clone(),
                },
            );
        }
        found.into_values().collect()
    }

    /// Walks from the start of the member holding an offset to a token,
    /// keeping what is declared on the way: of one name, or of every name.
    ///
    /// Each block is one slot, which its `}` forgets. Header variables
    /// (`for (T x : xs)`, `catch (T e)`, `when T x`) wait in `pending` and
    /// belong to the next block; a body without braces ends at the first `;`
    /// at the header's depth, and the variable with it. A variable other than
    /// a header's is not in scope in its own initializer. After the member's
    /// body its parameters are out of scope.
    fn scope_at(&self, token: isize, offset: u32, wanted: Option<&str>) -> Scope<'a> {
        let source = &self.source;
        let around = self.enclosing_local(offset);
        let mut scope = Scope {
            blocks: vec![Declared::new()],
            ..Scope::default()
        };
        let mut at = 0;
        if let Some(local) = around.first() {
            scope.member = self.member_before(local, offset);
            let kind = self.declarations.item(local.id).kind;
            at = match scope.member {
                Some((_, start)) => source.identifier_at(start).unwrap_or(0),
                // `trigger T on Account (before insert)` declares nothing.
                None if kind == TypeKind::Trigger => {
                    self.after_trigger_events(source.identifier_at(local.offset), token)
                }
                None => source.identifier_at(local.offset).unwrap_or(0),
            };
        }

        // The header's `)`, when it has one, and the depth it is at.
        let mut header_end: Option<isize> = None;
        let mut header_depth = 0;
        while at < token {
            let current = at;
            at += 1;
            match source.kind(current) {
                b';' => {
                    if header_end.is_some_and(|end| current > end)
                        && scope.blocks.len() == header_depth
                    {
                        // `for (T x : xs) f(x);` ends here, and `x` with it.
                        scope.pending = None;
                    }
                    if scope.blocks.len() == 1 {
                        // A member without a body has ended.
                        scope.member = None;
                    }
                }
                b'{' if source.is_initializer(current) => {
                    // `new Set<T>{a, b}` opens no scope and declares nothing.
                    if let Some(close) = source.close(current).filter(|&close| close < token) {
                        at = close + 1;
                    }
                }
                b'{' => scope.blocks.push(scope.pending.take().unwrap_or_default()),
                b'}' if source
                    .pair(current)
                    .is_some_and(|open| source.is_initializer(open)) => {}
                b'}' => {
                    scope.blocks.pop();
                    // An unbalanced `}` must not leave the walk without a scope.
                    if scope.blocks.is_empty() {
                        scope.blocks.push(Declared::new());
                    }
                    if scope.blocks.len() == 1 {
                        // The member's body has closed.
                        scope.member = None;
                    }
                }
                b'[' if source.is_query_open(current) => {
                    // An inline query declares nothing, in its binds either.
                    // One left unclosed has no known end, so is read on.
                    if let Some(close) = source.close(current) {
                        if close >= token {
                            break;
                        }
                        at = close + 1;
                    }
                }
                b'(' if around.is_empty()
                    && scope.blocks.len() == 1
                    && self.is_anonymous_method_header(current) =>
                {
                    let Some(close) = source.close(current) else {
                        continue;
                    };
                    self.declare_parameters(&mut scope, current, close, token, wanted);
                    if scope.declared_at.is_some() {
                        return scope;
                    }
                    header_end = Some(close);
                    header_depth = scope.blocks.len();
                    if close >= token {
                        break;
                    }
                    at = close + 1;
                }
                IDENT => {
                    if let Some(is_in_header) =
                        self.declare_variables(&mut scope, current, token, wanted)
                    {
                        if scope.declared_at.is_some() {
                            return scope;
                        }
                        if is_in_header {
                            header_end = source
                                .is(current - 1, b'(')
                                .then(|| source.pair(current - 1))
                                .flatten();
                            header_depth = scope.blocks.len();
                        }
                    }
                }
                _ => {}
            }
        }
        scope
    }

    /// Records the variables a declaration starting at a token declares, and
    /// whether it is a header's. `None` when no wanted variable is declared.
    ///
    /// A declaration is a type at the start of a statement or header, followed
    /// by a name and then `=`, `;`, `:`, `,`, the `)` of a one variable header,
    /// or `{` after `when T name`.
    fn declare_variables(
        &self,
        scope: &mut Scope<'a>,
        first: isize,
        token: isize,
        wanted: Option<&str>,
    ) -> Option<bool> {
        let source = &self.source;
        let is_after_paren = source.is(first - 1, b'(');
        let is_after_when = source.is_word(first - 1, "when");
        let starts_statement = matches!(
            source.kind(first - 1),
            EOF | b'{' | b'}' | b';' | b'(' | b')'
        ) || source.is_any_word(first - 1, &["final", "when", "else", "do"]);
        if !starts_statement {
            return None;
        }
        // The token after the type is the declared name.
        let name = source.type_end(first)?;
        if !source.is(name, IDENT) || name > token {
            return None;
        }
        let after = source.kind(name + 1);
        let is_declaration = matches!(after, b'=' | b';' | b':' | b',')
            || (after == b')' && is_after_paren)
            || (after == b'{' && is_after_when);
        if !is_declaration
            || source.is_any_word(first, NOT_A_TYPE)
            || source.is_any_word(first, ACCESS_MODIFIERS)
        {
            return None;
        }

        let mut names = vec![name];
        if matches!(after, b'=' | b',') {
            self.more_declarators(name, &mut names);
        }
        let is_in_header = is_after_paren || is_after_when;
        let mut is_header_variable = None;
        for declared in names {
            let word = source.raw(declared).to_ascii_lowercase();
            let is_wanted = match wanted {
                None => declared < token,
                Some(wanted) => declared <= token && word == wanted,
            };
            if !is_wanted {
                continue;
            }
            let variable = Variable {
                written: source.join(first, name - 1),
                offset: source.start(declared),
            };
            // The name being declared is that variable, never a type spelled
            // alike.
            if declared == token {
                scope.declared_at = Some(variable);
                return Some(is_in_header);
            }
            if is_in_header {
                scope
                    .pending
                    .get_or_insert_with(Declared::new)
                    .insert(word, variable);
                is_header_variable = Some(true);
            } else if after != b'=' || self.statement_end(declared) < token {
                // Otherwise `Foo foo = Foo.make()`, whose statement still runs.
                if let Some(block) = scope.blocks.last_mut() {
                    block.insert(word, variable);
                }
            }
        }
        is_header_variable
    }

    /// Records the parameters of a method of anonymous Apex, which are header
    /// variables of its body.
    fn declare_parameters(
        &self,
        scope: &mut Scope<'a>,
        open: isize,
        close: isize,
        token: isize,
        wanted: Option<&str>,
    ) {
        let source = &self.source;
        let mut first = open + 1;
        while first < close {
            let Some(name) = source.type_end(first) else {
                return;
            };
            if !source.is(name, IDENT) || !matches!(source.kind(name + 1), b',' | b')') {
                return;
            }
            let word = source.raw(name).to_ascii_lowercase();
            let is_wanted = match wanted {
                None => name < token,
                Some(wanted) => name <= token && word == wanted,
            };
            if is_wanted {
                let variable = Variable {
                    written: source.join(first, name - 1),
                    offset: source.start(name),
                };
                if name == token {
                    scope.declared_at = Some(variable);
                    return;
                }
                scope
                    .pending
                    .get_or_insert_with(Declared::new)
                    .insert(word, variable);
            }
            first = name + 2;
        }
    }

    /// The member of a type that starts last at or before an offset, taken as
    /// the one the offset is in, with its own offset.
    fn member_before(&self, local: &LocalType, offset: u32) -> Option<(&'a MemberItem, u32)> {
        let mut current: Option<(usize, u32)> = None;
        for (index, &start) in local.members.iter().enumerate() {
            if start <= offset && current.is_none_or(|(_, latest)| start > latest) {
                current = Some((index, start));
            }
        }
        let (index, start) = current?;
        Some((&self.declarations.item(local.id).members[index], start))
    }

    /// Whether code at an offset runs without an instance of the innermost
    /// type: in a static member or field initializer, or a `static {}` block.
    pub fn is_static_at(&self, offset: u32) -> bool {
        let source = &self.source;
        let around = self.enclosing_local(offset);
        let Some(innermost) = around.first() else {
            return false;
        };
        let block = self.member_block_at(innermost, offset);
        if block.is_some_and(|block| source.is_word(block - 1, "static")) {
            return true;
        }
        let Some((member, start)) = self.member_before(innermost, offset) else {
            return false;
        };
        // An initializer block after the member is the member's no longer.
        let is_after_member = block.is_some_and(|block| {
            source.start(block) > start && !matches!(source.kind(block - 1), b')' | IDENT)
        });
        !is_after_member && has(&member.modifiers, "static")
    }

    /// The `{` of the block directly in a type's body that holds an offset: a
    /// member's body or an initializer block.
    fn member_block_at(&self, local: &LocalType, offset: u32) -> Option<isize> {
        let source = &self.source;
        let mut open = source.identifier_at(local.offset)? + 1;
        while !source.is(open, b'{') {
            if source.is(open, EOF) {
                return None;
            }
            open += 1;
        }
        let close = source.close(open)?;
        let mut at = open + 1;
        while at < close {
            if source.is(at, b'{')
                && let Some(end) = source.close(at)
            {
                if source.start(at) < offset && offset <= source.start(end) {
                    return Some(at);
                }
                at = end;
            }
            at += 1;
        }
        None
    }

    /// Whether a `(` opens the parameters of a method declared at the top level
    /// of anonymous Apex: `[annotations] [modifiers] Type name(…) {`.
    fn is_anonymous_method_header(&self, open: isize) -> bool {
        let source = &self.source;
        let name = open - 1;
        let is_header = source
            .close(open)
            .is_some_and(|close| source.is(close + 1, b'{'))
            && source.is(name, IDENT)
            && !source.is_any_word(name, KEYWORDS_BEFORE_PAREN);
        if !is_header {
            return false;
        }

        let mut start = name;
        while start > 0 && !matches!(source.kind(start - 1), b';' | b'{' | b'}') {
            start -= 1;
        }
        loop {
            if source.is_any_word(start, METHOD_MODIFIERS) {
                start += 1;
            } else if source.is(start, b'@') && source.is(start + 1, IDENT) {
                start += 2;
                if source.is(start, b'(')
                    && let Some(close) = source.close(start)
                {
                    start = close + 1;
                }
            } else {
                break;
            }
        }
        start < name && source.type_end(start) == Some(name)
    }

    /// The token after a trigger's event list. While the list is unclosed
    /// there is no body yet: `limit`.
    fn after_trigger_events(&self, name: Option<isize>, limit: isize) -> isize {
        (name.unwrap_or(0)..limit)
            .find(|&token| self.source.is(token, b'('))
            .and_then(|open| self.source.close(open))
            .map_or(limit, |close| close + 1)
    }

    /// Appends the names after commas in `T a = 1, b, c = f(x, y);`, up to the
    /// end of the statement or an unmatched `)`.
    fn more_declarators(&self, first: isize, names: &mut Vec<isize>) {
        let source = &self.source;
        let mut at = first + 1;
        loop {
            match source.kind(at) {
                b';' | b'}' | b')' | EOF => return,
                b'(' | b'{' | b'[' => at = source.close(at).unwrap_or(at),
                b',' if source.is(at + 1, IDENT)
                    && matches!(source.kind(at + 2), b'=' | b',' | b';') =>
                {
                    names.push(at + 1);
                }
                _ => {}
            }
            at += 1;
        }
    }

    /// The `;` or `}` ending the statement that holds a token; the token count
    /// when there is none. An unclosed group ends where the next statement
    /// starts, so a call being typed does not take in the one below it.
    fn statement_end(&self, from: isize) -> isize {
        let source = &self.source;
        let count = source.len() as isize;
        let mut at = from;
        while at < count {
            match source.kind(at) {
                b';' | b'}' => return at,
                b'(' | b'{' | b'[' => {
                    if let Some(close) = source.close(at) {
                        at = close;
                    } else if !source.is(at, b'{') && source.starts_statement(at + 1) {
                        return at;
                    }
                }
                _ => {}
            }
            at += 1;
        }
        count
    }
}
