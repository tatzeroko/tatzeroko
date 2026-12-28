//! What the names in one file mean: a type, a member, an SObject's field or a
//! variable.
//!
//! The resolver reads the tokens around a name rather than a syntax tree. Each
//! question then touches a few tokens, so resolving one name stays cheap and
//! half-typed code still gives answers. Whatever the tokens do not decide is
//! left unanswered: an empty result or `None`, never a likely guess.
//!
//! The text must be the one last indexed for the file, whose declared types
//! and members the index holds by offset.

#[cfg(test)]
mod accuracy;
mod calls;
mod scopes;
#[cfg(test)]
mod tests;
mod values;

use std::cell::Cell;

use super::declarations::{Access, Declarations, MemberRef, has};
use super::questions::QuestionText;
use super::schema::SchemaView;
use super::source::{EOF, IDENT, STRING, Source};
use super::{MemberKind, TypeId};
use calls::Argument;
pub(super) use calls::Fit;
pub(super) use values::element_type;

/// How far back a type argument looks for the `<` that opens its list.
const TYPE_ARGUMENT_REACH: isize = 40;

/// Tokens looked back over for the `extends` or `implements` whose clause a
/// name is in.
const SUPERTYPE_CLAUSE_REACH: isize = 64;

/// Words that end in an expression, so they cannot be a declaration's type.
const NOT_A_TYPE: &[&str] = &[
    "new",
    "return",
    "throw",
    "instanceof",
    "else",
    "insert",
    "update",
    "upsert",
    "delete",
    "undelete",
    "merge",
    "when",
    "in",
    "and",
    "or",
    "not",
];

/// Words before `(` that open a statement header, not a call.
const KEYWORDS_BEFORE_PAREN: &[&str] = &[
    "if",
    "while",
    "for",
    "return",
    "switch",
    "catch",
    "throw",
    "else",
    "instanceof",
];

/// Which members of a type a name may reach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Reach {
    All,
    /// A bare name in an inner class reaching an outer one, which it has no
    /// instance of.
    Static,
}

/// A type as written in `file`, whose names resolve from there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TypeUse<'a> {
    pub written: String,
    pub file: &'a str,
}

/// What a name refers to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Reference<'a> {
    Type(TypeId),
    Member(MemberRef),
    /// A field, or a child relationship, of an SObject known from metadata.
    Field {
        object: TypeUse<'a>,
        name: String,
    },
    Variable,
}

/// What a name refers to, and the type of its receiver when known.
#[derive(Debug, Default)]
pub(super) struct Resolved<'a> {
    pub references: Vec<Reference<'a>>,
    /// Set when the receiver's type is known, whether or not it has the member.
    pub receiver: Option<TypeUse<'a>>,
}

/// A type declared in the file, with the offsets that place it.
struct LocalType {
    id: TypeId,
    offset: u32,
    end: u32,
    /// Offset of each member's name, in member order.
    members: Vec<u32>,
}

/// Resolves the names of one file's text.
pub(super) struct Resolver<'a> {
    pub declarations: &'a Declarations<'a>,
    schema: &'a SchemaView<'a>,
    pub file: &'a str,
    pub source: Source<'a>,
    types: Vec<LocalType>,
    /// Nesting of `evaluate`, which bounds recursion on pathological input.
    depth: Cell<u32>,
}

impl<'a> Resolver<'a> {
    pub fn new(
        declarations: &'a Declarations<'a>,
        schema: &'a SchemaView<'a>,
        file: &'a str,
        text: QuestionText<'a>,
    ) -> Self {
        let types = declarations
            .types_in(file)
            .iter()
            .map(|&id| LocalType {
                id,
                offset: declarations.type_offset(id),
                end: declarations.type_end(id),
                members: declarations
                    .members(id)
                    .map(|member| declarations.member_offset(member))
                    .collect(),
            })
            .collect();
        Self {
            declarations,
            schema,
            file,
            source: text.source(),
            types,
            depth: Cell::new(0),
        }
    }

    /// What the identifier at or touching an offset refers to.
    pub fn at(&self, offset: u32) -> Resolved<'a> {
        self.source
            .identifier_at(offset)
            .map_or_else(Resolved::default, |token| self.resolve(token))
    }

    /// What an identifier token refers to. A declaration's own name refers to
    /// itself; other names are members after a dot, or bare names.
    pub fn resolve(&self, token: isize) -> Resolved<'a> {
        if !self.source.is(token, IDENT) {
            return Resolved::default();
        }
        if let Some(declared) = self.declaration_at(self.source.start(token)) {
            return Resolved {
                references: vec![declared],
                receiver: None,
            };
        }
        // Only a type stands there, whatever members are spelled alike.
        if self.is_in_supertype_clause(token) {
            return self
                .type_chain(token)
                .map_or_else(Resolved::default, |chain| self.type_reference(&chain));
        }
        if self.source.is(token - 1, b'.') {
            self.resolve_after_dot(token)
        } else {
            self.resolve_bare(token)
        }
    }

    /// Whether a token names what a call calls: an identifier before `(`
    /// that is not a keyword opening a statement, `this(` or `super(`
    /// chaining, an annotation, a trigger's object, a declaration's own
    /// name, or a word of an inline query outside its binds.
    pub fn is_call_site(&self, token: isize) -> bool {
        let source = &self.source;
        source.is(token, IDENT)
            && source.is(token + 1, b'(')
            && !source.is_any_word(token, KEYWORDS_BEFORE_PAREN)
            && !source.is_any_word(token, &["this", "super"])
            && !source.is(token - 1, b'@')
            && !self.is_trigger_object(token)
            && !source.is_soql_outside_binds(token)
            && self.declaration_at(source.start(token)).is_none()
    }

    /// Whether a token is the object in a trigger's header, `trigger Name on
    /// Account (before insert)`, and not the expression of `switch on f() {`.
    fn is_trigger_object(&self, token: isize) -> bool {
        self.source.is_word(token - 1, "on") && self.source.is_word(token - 3, "trigger")
    }

    /// Every identifier token spelled `name`, ignoring case, in file order.
    pub fn occurrences(&self, name: &str) -> impl Iterator<Item = isize> {
        (0..self.source.len() as isize).filter(move |&token| self.source.is_word(token, name))
    }

    /// Whether an unresolved name could still be a member or type of that name.
    pub fn is_undecided(&self, token: isize, is_type: bool) -> bool {
        let is_after_dot = self.source.is(token - 1, b'.');
        // A bare name in SOQL is decided: it names no Apex declaration.
        if !is_after_dot && self.source.is_soql_outside_binds(token) {
            return false;
        }
        if is_after_dot {
            return self.evaluate(self.source.before_dot(token)).is_none();
        }
        // A bare name belongs to an enclosing type, so only its gaps matter.
        is_type
            || self
                .enclosing(self.source.start(token))
                .iter()
                .any(|&id| !self.declarations.ancestors(id).is_complete())
    }

    /// Types of this file whose declaration spans an offset, innermost first.
    pub fn enclosing(&self, offset: u32) -> Vec<TypeId> {
        self.enclosing_local(offset)
            .iter()
            .map(|local| local.id)
            .collect()
    }

    fn enclosing_local(&self, offset: u32) -> Vec<&LocalType> {
        let mut around: Vec<_> = self
            .types
            .iter()
            .filter(|local| local.offset <= offset && offset < local.end)
            .collect();
        around.sort_by_key(|local| std::cmp::Reverse(local.offset));
        around
    }

    fn declaration_at(&self, offset: u32) -> Option<Reference<'a>> {
        self.types.iter().find_map(|local| {
            if local.offset == offset {
                return Some(Reference::Type(local.id));
            }
            let index = local.members.iter().position(|&member| member == offset)?;
            Some(Reference::Member(MemberRef {
                owner: local.id,
                index,
            }))
        })
    }

    /// `Outer.Inner` for an inner type, the name alone otherwise, as a use
    /// from the type's own file.
    fn type_use(&self, id: TypeId) -> TypeUse<'a> {
        let mut names: Vec<&str> =
            std::iter::successors(Some(id), |&inner| self.declarations.enclosing(inner))
                .map(|id| self.declarations.item(id).name.as_str())
                .collect();
        names.reverse();
        TypeUse {
            written: names.join("."),
            file: self.declarations.file(id),
        }
    }

    /// A type written in this file.
    fn written_here(&self, written: impl Into<String>) -> TypeUse<'a> {
        TypeUse {
            written: written.into(),
            file: self.file,
        }
    }

    /// Workspace types a use may mean; none for a collection.
    fn targets(&self, of: &TypeUse) -> Vec<TypeId> {
        if element_type(&of.written).is_some() {
            return Vec::new();
        }
        self.declarations
            .resolve(&of.written, of.file)
            .into_iter()
            .map(|(id, _)| id)
            .collect()
    }

    /// A name after a dot: part of a constructed type in `new a.B()`, a
    /// qualified type name when the receiver has no known type, an inner type
    /// of a type receiver unless called, and otherwise a member of the
    /// receiver's type.
    fn resolve_after_dot(&self, token: isize) -> Resolved<'a> {
        let source = &self.source;
        let name = source.raw(token);
        if self.is_constructed(token) {
            return self
                .type_chain(token)
                .map_or_else(Resolved::default, |chain| self.type_reference(&chain));
        }
        let before = source.before_dot(token);
        let Some(receiver) = self.evaluate(before) else {
            return self
                .unhidden_chain(token)
                .map_or_else(Resolved::default, |chain| self.type_reference(&chain));
        };
        if receiver.is_type && !source.is(token + 1, b'(') {
            let inner = self
                .declarations
                .resolve(&format!("{}.{name}", receiver.of.written), receiver.of.file);
            if !inner.is_empty() && !self.is_obscured_by_field(&receiver.of, name, token) {
                return Resolved {
                    references: inner
                        .into_iter()
                        .map(|(id, _)| Reference::Type(id))
                        .collect(),
                    receiver: Some(receiver.of),
                };
            }
        }
        let arguments = self.arguments(token);
        let arguments = arguments.as_deref();
        let found = self.members_named(&receiver.of, name, arguments, token, Reach::All);
        // `[SELECT …].Field` reads a field of one row, which Apex allows.
        if found.references.is_empty()
            && let Some(row) = self.query_row(before)
        {
            return self.members_named(&row, name, arguments, token, Reach::All);
        }
        found
    }

    /// A name without receiver: called, a method of an enclosing type,
    /// innermost first; otherwise, outside a type position, a variable, then a
    /// field of an enclosing type; and last a type of that name.
    fn resolve_bare(&self, token: isize) -> Resolved<'a> {
        let source = &self.source;
        // A bare name in SOQL outside binds is a field, object or keyword.
        if source.is_soql_outside_binds(token) {
            return Resolved::default();
        }
        let name = source.raw(token);
        // Declared nowhere in Apex, so a field of the same name must not
        // answer for it.
        if self.is_annotation_parameter(token) {
            return Resolved::default();
        }
        if let Some(object) = self.constructed_object(token) {
            // A field of `new Object(Field = value)`, or nothing known.
            let is_field = self.schema.field_type(&object, name).is_some();
            return Resolved {
                references: is_field
                    .then(|| Reference::Field {
                        object,
                        name: name.to_owned(),
                    })
                    .into_iter()
                    .collect(),
                receiver: None,
            };
        }
        let next = source.kind(token + 1);
        let is_after_new = source.is_word(token - 1, "new");
        if next == b'(' && !is_after_new {
            let arguments = self.arguments(token);
            return self
                .member_of_enclosing(token, name, arguments.as_deref())
                .unwrap_or_default();
        }
        // `index < size` is a comparison unless a whole type can be read.
        let is_generic = next == b'<' && source.type_end(token).is_some_and(|end| end > token + 1);
        // A type is read before a variable of the same name: Apex names ignore
        // case, so `Svc svc` declares `svc` of type `Svc`.
        if !is_after_new && !is_generic && !self.is_type_position(token) {
            if name.eq_ignore_ascii_case("value") && self.is_implicit_value(token) {
                return Resolved::default();
            }
            if self.variable(name, token).is_some() {
                return Resolved {
                    references: vec![Reference::Variable],
                    receiver: None,
                };
            }
            if let Some(found) = self.member_of_enclosing(token, name, None) {
                return found;
            }
        }
        self.type_reference(name)
    }

    /// Whether the token names a parameter in `@Annotation(name=…)`.
    fn is_annotation_parameter(&self, token: isize) -> bool {
        let source = &self.source;
        if !source.is(token + 1, b'=') || source.is(token + 2, b'=') {
            return false;
        }
        let mut at = token - 1;
        while at > 0 && !b"(){};".contains(&source.kind(at)) {
            at -= 1;
        }
        source.is(at, b'(') && source.is(at - 2, b'@')
    }

    /// Whether a `value` read as a variable is the one a setter declares
    /// without writing it. Not the start of a qualified type, `Value.Inner x`,
    /// nor of `Value.class`.
    fn is_implicit_value(&self, token: isize) -> bool {
        let source = &self.source;
        // As in `is_type_position`, no type follows a bind's `:` or a keyword
        // that takes an expression: `:value.Id LIMIT 1`, `upsert value.Parent`.
        let names_type = source.is(token + 1, b'.')
            && (source.is_word(token + 2, "class")
                || (!source.is(token - 1, b':')
                    && !source.is_any_word(token - 1, NOT_A_TYPE)
                    && source.type_end(token).is_some_and(|end| {
                        source.is(end, IDENT) && !source.is_any_word(end, NOT_A_TYPE)
                    })));
        !names_type && self.is_in_setter(token)
    }

    /// Whether the token is inside the body of a property's `set`.
    fn is_in_setter(&self, token: isize) -> bool {
        let source = &self.source;
        let mut closed = 0_usize;
        for at in (0..token).rev() {
            if source.is(at, b'}') {
                closed += 1;
            } else if source.is(at, b'{') {
                if closed > 0 {
                    closed -= 1;
                } else if source.is_word(at - 1, "set") {
                    return true;
                }
            }
        }
        false
    }

    fn member_of_enclosing(
        &self,
        token: isize,
        name: &str,
        arguments: Option<&[Option<Argument<'a>>]>,
    ) -> Option<Resolved<'a>> {
        self.scopes_around(token)
            .map(|(id, reach)| {
                self.members_named(&self.type_use(id), name, arguments, token, reach)
            })
            .find(|found| !found.references.is_empty())
    }

    /// The types around a token, innermost first, and which members of each a
    /// bare name there may reach.
    pub(super) fn scopes_around(&self, token: isize) -> impl Iterator<Item = (TypeId, Reach)> {
        let around = self.enclosing(self.source.start(token));
        around.into_iter().enumerate().map(|(depth, id)| {
            let reach = if depth == 0 {
                Reach::All
            } else {
                Reach::Static
            };
            (id, reach)
        })
    }

    /// Whether a bare name stands where only a type can: a type argument,
    /// after `instanceof`, a cast, `Name[]`, or `Name other` where neither word
    /// is one that ends in an expression.
    fn is_type_position(&self, token: isize) -> bool {
        let source = &self.source;
        let declares = source.is(token + 1, IDENT)
            && !source.is_any_word(token + 1, NOT_A_TYPE)
            && !source.is_any_word(token - 1, NOT_A_TYPE)
            // Not `:bind LIMIT 1`.
            && !source.is(token - 1, b':');
        declares
            || self.is_type_argument(token)
            || source.is_word(token - 1, "instanceof")
            || self.is_cast_type(token)
            || (source.is(token + 1, b'[') && source.is(token + 2, b']'))
    }

    /// Whether a name is part of a type that an `extends` or `implements`
    /// clause names. Both words are reserved.
    fn is_in_supertype_clause(&self, token: isize) -> bool {
        let source = &self.source;
        for before in ((token - SUPERTYPE_CLAUSE_REACH).max(0)..token).rev() {
            match source.kind(before) {
                IDENT if source.is_any_word(before, &["extends", "implements"]) => return true,
                IDENT | b'.' | b',' | b'<' | b'>' | b'[' | b']' => {}
                _ => return false,
            }
        }
        false
    }

    /// Whether a name is an argument of a generic type, as in `List<Name>`.
    fn is_type_argument(&self, token: isize) -> bool {
        let source = &self.source;
        for before in ((token - TYPE_ARGUMENT_REACH + 1).max(0)..token).rev() {
            match source.kind(before) {
                b'<' if source.is(before - 1, IDENT) => {
                    if source.type_end(before - 1).is_some_and(|end| end > token) {
                        return true;
                    }
                }
                IDENT | b'.' | b',' | b'<' | b'>' | b'[' | b']' => {}
                _ => return false,
            }
        }
        false
    }

    /// Whether a name is the type of a cast, `(Name) operand`: not after a
    /// name, since `if (name) operand` has the same shape.
    fn is_cast_type(&self, token: isize) -> bool {
        let source = &self.source;
        source.is(token - 1, b'(')
            && source.is(token + 1, b')')
            && !source.is(token - 2, IDENT)
            && matches!(source.kind(token + 2), IDENT | STRING | b'(' | b'[')
    }

    /// Whether `Type.name` in an expression means a static field or property
    /// of `Type` rather than its inner type of the same name: a variable
    /// obscures a type where both could be meant.
    fn is_obscured_by_field(&self, receiver: &TypeUse<'a>, name: &str, token: isize) -> bool {
        !self.is_qualified_type_position(token)
            && self
                .members_named(receiver, name, None, token, Reach::All)
                .references
                .iter()
                .any(|reference| match reference {
                    Reference::Member(member) => {
                        let item = self.declarations.member(*member);
                        matches!(item.key.kind, MemberKind::Field | MemberKind::Property)
                            && has(&item.modifiers, "static")
                    }
                    _ => false,
                })
    }

    /// Whether the dotted name ending at a token stands where only a type can.
    fn is_qualified_type_position(&self, token: isize) -> bool {
        let source = &self.source;
        let first = source.chain_start(token);
        let is_cast = source.is(first - 1, b'(')
            && source.is(token + 1, b')')
            && !source.is(first - 2, IDENT)
            && matches!(source.kind(token + 2), IDENT | b'(');
        is_cast
            || (source.is(token + 1, IDENT) && !source.is_any_word(token + 1, NOT_A_TYPE))
            || (source.is(token + 1, b'.') && source.is_word(token + 2, "class"))
            || (source.is(token + 1, b'[') && source.is(token + 2, b']'))
            || source.is_word(first - 1, "instanceof")
            || self.is_type_argument(token)
    }

    /// Every type a name may mean from this file; several when ambiguous.
    fn type_reference(&self, name: &str) -> Resolved<'a> {
        Resolved {
            references: self
                .declarations
                .resolve(name, self.file)
                .into_iter()
                .map(|(id, _)| Reference::Type(id))
                .collect(),
            receiver: None,
        }
    }

    /// Members named `name` on a type. Without arguments, not a call: the
    /// nearest field or property. With them, the overloads that may fit.
    ///
    /// Types that do not resolve to exactly one workspace type have no
    /// workspace members; there only an SObject's known field is found.
    /// Members the code at token `at` cannot access never decide an overload.
    fn members_named(
        &self,
        of: &TypeUse<'a>,
        name: &str,
        arguments: Option<&[Option<Argument<'a>>]>,
        at: isize,
        reach: Reach,
    ) -> Resolved<'a> {
        let &[target] = self.targets(of).as_slice() else {
            let is_field = arguments.is_none() && self.schema.field_type(of, name).is_some();
            return Resolved {
                references: is_field
                    .then(|| Reference::Field {
                        object: of.clone(),
                        name: name.to_owned(),
                    })
                    .into_iter()
                    .collect(),
                receiver: Some(of.clone()),
            };
        };
        let mut candidates = self.declarations.resolve_member(target, name);
        if !candidates.is_empty() {
            let from = self.enclosing(self.source.start(at));
            candidates.retain(|&member| {
                let item = self.declarations.member(member);
                let kind = item.key.kind;
                if reach == Reach::Static && !has(&item.modifiers, "static") {
                    return false;
                }
                let is_wanted = if arguments.is_some() {
                    kind == MemberKind::Method
                } else {
                    !matches!(kind, MemberKind::Method | MemberKind::Constructor)
                };
                is_wanted && self.is_accessible(&from, member)
            });
        }
        match arguments {
            Some(arguments) => candidates = self.select_overloads(&candidates, arguments),
            None => candidates.truncate(1),
        }
        Resolved {
            references: candidates.into_iter().map(Reference::Member).collect(),
            receiver: Some(of.clone()),
        }
    }

    /// Whether code inside the given types is not certainly denied a member.
    pub fn is_accessible(&self, from: &[TypeId], member: MemberRef) -> bool {
        self.declarations.access(self.file, from, member) != Access::Inaccessible
    }

    /// Whether a dotted name ending here follows `new`.
    fn is_constructed(&self, token: isize) -> bool {
        let first = self.source.chain_start(token);
        self.source.is_word(first - 1, "new")
            && matches!(self.source.kind(token + 1), b'(' | b'[' | b'{' | b'<')
    }

    /// The dotted name ending at a token, `a.b.c`. `None` when something other
    /// than a name precedes one of its dots.
    fn type_chain(&self, token: isize) -> Option<String> {
        let first = self.source.chain_start(token);
        (!self.source.is(first - 1, b'.')).then(|| self.source.join(first, token))
    }

    /// Like `type_chain`, but `None` when the first name is a variable, which
    /// hides a type or namespace of that name.
    fn unhidden_chain(&self, token: isize) -> Option<String> {
        let chain = self.type_chain(token)?;
        let first = self.source.chain_start(token);
        self.variable(self.source.raw(first), first)
            .is_none()
            .then_some(chain)
    }

    /// The SObject of `new T(Field = value)` when a token is such a field
    /// name: right after the `(` or a top-level `,` of a `new`, followed by
    /// `=`, where `T` is not a workspace class.
    fn constructed_object(&self, token: isize) -> Option<TypeUse<'a>> {
        let source = &self.source;
        if !source.is(token + 1, b'=') {
            return None;
        }
        let mut open = token - 1;
        if source.is(open, b',') {
            // Back over earlier arguments, skipping bracketed groups.
            loop {
                open -= 1;
                match source.kind(open) {
                    b')' | b']' | b'}' => open = source.pair(open)?,
                    b'(' => break,
                    b';' | b'{' | b'[' | EOF => return None,
                    _ => {}
                }
            }
        }
        if open < 1 || !source.is(open, b'(') || !source.is(open - 1, IDENT) {
            return None;
        }
        let chain = self.type_chain(open - 1)?;
        if !source.is_word(source.chain_start(open - 1) - 1, "new") {
            return None;
        }
        let object = self.written_here(chain);
        self.declarations
            .resolve(&object.written, self.file)
            .is_empty()
            .then_some(object)
    }
}
