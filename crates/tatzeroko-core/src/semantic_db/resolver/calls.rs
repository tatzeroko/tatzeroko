//! Calls: the types of their arguments, and the declarations they may mean.

use super::super::declarations::{MemberRef, has};
use super::super::source::{IDENT, QueryResult};
use super::super::{MemberKind, TypeId};
use super::{KEYWORDS_BEFORE_PAREN, Reach, Resolver, TypeUse};

/// Argument types of a call; `None` for each one that is not known.
pub(super) type Arguments<'a> = Vec<Option<Argument<'a>>>;

/// The type of one argument.
#[derive(Debug)]
pub(in super::super) struct Argument<'a> {
    of: TypeUse<'a>,
    /// For an argument that is an inline query of records: the type of one.
    /// Apex passes such a query to a parameter that takes a single record.
    row: Option<TypeUse<'a>>,
}

/// How well an argument fits a parameter. `No` only when it certainly cannot
/// be passed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in super::super) enum Fit {
    No,
    Maybe,
    /// Both spell the same type.
    Exact,
}

/// How types that are not equal are compared: a workspace type by inheritance,
/// primitives and collections by convertible group.
enum Category {
    Workspace(TypeId),
    Primitive(&'static str),
    Collection(&'static str),
    /// An SObject or a platform class. Which of them is not known.
    Platform,
}

/// Primitives that convert to each other implicitly share a group.
fn primitive_group(name: &str) -> Option<&'static str> {
    Some(match name {
        "string" | "id" => "text",
        "integer" | "long" | "double" | "decimal" => "number",
        "boolean" => "boolean",
        "date" | "datetime" => "time",
        "time" => "clock",
        "blob" => "blob",
        _ => return None,
    })
}

impl<'a> Resolver<'a> {
    /// Every method or constructor a call may mean whatever its arguments, for
    /// signature help: `name` is the callee's name, or for `new T(` the type's
    /// last token. `None` when the callee is not one workspace type's, so
    /// nothing is listed for platform types.
    pub fn call_targets(&self, name: isize, is_new: bool) -> Option<Vec<MemberRef>> {
        let source = &self.source;
        if !source.is(name, IDENT) {
            return None;
        }
        let from = self.enclosing(source.start(name));
        let kind_of = |member: &MemberRef| self.declarations.member(*member).key.kind;

        if is_new {
            let owner = self
                .declarations
                .resolve_one(&self.type_chain(name)?, self.file)?;
            return Some(
                self.declarations
                    .members(owner)
                    .filter(|member| kind_of(member) == MemberKind::Constructor)
                    .filter(|&member| self.is_accessible(&from, member))
                    .collect(),
            );
        }

        let methods_of = |owner: TypeId| {
            let mut methods = self.declarations.resolve_member(owner, source.raw(name));
            methods.retain(|member| {
                kind_of(member) == MemberKind::Method && self.is_accessible(&from, *member)
            });
            methods
        };
        if source.is(name - 1, b'.') {
            let receiver = self.evaluate(source.before_dot(name))?;
            let &[owner] = self.targets(&receiver.of).as_slice() else {
                return None;
            };
            let mut methods = methods_of(owner);
            methods.retain(|&member| {
                let modifiers = &self.declarations.member(member).modifiers;
                has(modifiers, "static") == receiver.is_type
            });
            return Some(methods);
        }
        if from.is_empty() {
            return None;
        }
        Some(
            self.scopes_around(name)
                .map(|(owner, reach)| {
                    let mut methods = methods_of(owner);
                    if reach == Reach::Static {
                        methods.retain(|&member| {
                            has(&self.declarations.member(member).modifiers, "static")
                        });
                    }
                    methods
                })
                .find(|methods| !methods.is_empty())
                .unwrap_or_default(),
        )
    }

    /// The type a `new T(` constructs, and the constructors its arguments
    /// may mean, as [`Self::select_overloads`] chooses them; `name` is the
    /// type's last token. `None` when the type is not one workspace type.
    pub fn constructors_called(&self, name: isize) -> Option<(TypeId, Vec<MemberRef>)> {
        let owner = self
            .declarations
            .resolve_one(&self.type_chain(name)?, self.file)?;
        let candidates = self.call_targets(name, true)?;
        let arguments = self.arguments(name)?;
        Some((owner, self.select_overloads(&candidates, &arguments)))
    }

    /// The constructors a call at `token` may run: of `new T(`, where the
    /// token is `T`'s last, or of a `this(` or `super(` chain. Empty for any
    /// other token, and where the class or an argument list is not decided.
    pub fn constructors_at(&self, token: isize) -> Vec<MemberRef> {
        let source = &self.source;
        if !source.is(token + 1, b'(') {
            return Vec::new();
        }
        if source.is_any_word(token, &["this", "super"]) && !source.is(token - 1, b'.') {
            return self.chained_constructors(token).unwrap_or_default();
        }
        if !source.is_word(source.chain_start(token) - 1, "new") {
            return Vec::new();
        }
        self.constructors_called(token)
            .map_or_else(Vec::new, |(_, constructors)| constructors)
    }

    fn chained_constructors(&self, token: isize) -> Option<Vec<MemberRef>> {
        let receiver = self.evaluate(token)?;
        let &[owner] = self.targets(&receiver.of).as_slice() else {
            return None;
        };
        let from = self.enclosing(self.source.start(token));
        let candidates: Vec<MemberRef> = self
            .declarations
            .members(owner)
            .filter(|&member| {
                self.declarations.member(member).key.kind == MemberKind::Constructor
                    && self.is_accessible(&from, member)
            })
            .collect();
        Some(self.select_overloads(&candidates, &self.arguments(token)?))
    }

    /// Overloads a call can mean: one is dropped only when an argument
    /// certainly does not fit it. An inline query is passed as one record
    /// only when no overload takes it as the list it otherwise is. When exactly one of the rest matches every
    /// argument exactly, that one alone is meant; otherwise all remain, since
    /// Apex's own choice depends on conversions that are not modelled.
    ///
    /// A member whose parameter list is unfinished may take any arguments,
    /// and while one remains no other is chosen alone.
    pub(super) fn select_overloads(
        &self,
        candidates: &[MemberRef],
        arguments: &[Option<Argument<'a>>],
    ) -> Vec<MemberRef> {
        let fitting = |as_record: bool| -> Vec<(MemberRef, Fit)> {
            candidates
                .iter()
                .filter_map(|&member| {
                    let item = self.declarations.member(member);
                    if item.incomplete {
                        return Some((member, Fit::Maybe));
                    }
                    if item.params.len() != arguments.len() {
                        return None;
                    }
                    let fit = (0..arguments.len())
                        .map(|index| self.fit(arguments[index].as_ref(), member, index, as_record))
                        .min()
                        .unwrap_or(Fit::Exact);
                    Some((member, fit))
                })
                .filter(|&(_, fit)| fit != Fit::No)
                .collect()
        };
        let mut fits = fitting(false);
        // An unfinished member says nothing of whether the list is taken.
        if fits
            .iter()
            .all(|&(member, _)| self.declarations.member(member).incomplete)
        {
            fits = fitting(true);
        }
        let is_decidable = fits
            .iter()
            .all(|&(member, _)| !self.declarations.member(member).incomplete);
        let mut exact = fits.iter().filter(|&&(_, fit)| fit == Fit::Exact);
        if let (true, Some(&(only, _)), None) = (is_decidable, exact.next(), exact.next()) {
            return vec![only];
        }
        fits.into_iter().map(|(member, _)| member).collect()
    }

    /// Whether the arguments written so far may be passed to a member's first
    /// parameters: `Exact` when every known one matches exactly. A member
    /// whose parameter list is unfinished may take any.
    pub fn fits_arguments(&self, member: MemberRef, arguments: &[Option<Argument<'a>>]) -> Fit {
        let item = self.declarations.member(member);
        if item.incomplete {
            return Fit::Maybe;
        }
        if item.params.len() < arguments.len() {
            return Fit::No;
        }
        arguments
            .iter()
            .enumerate()
            .filter(|(_, argument)| argument.is_some())
            .map(|(index, argument)| self.fit(argument.as_ref(), member, index, true))
            .min()
            .unwrap_or(Fit::Exact)
    }

    /// How an argument fits one of a member's parameters.
    fn fit(
        &self,
        argument: Option<&Argument<'a>>,
        member: MemberRef,
        parameter: usize,
        as_record: bool,
    ) -> Fit {
        let Some(argument) = argument else {
            return Fit::Maybe;
        };
        let parameter = TypeUse {
            written: self.declarations.member(member).params[parameter]
                .1
                .written
                .clone(),
            file: self.declarations.file(member.owner),
        };
        let fit = self.fit_type(&argument.of, &parameter);
        match &argument.row {
            // Never `Exact`: Apex converts the query to get there.
            Some(row) if as_record && fit == Fit::No => {
                self.fit_type(row, &parameter).min(Fit::Maybe)
            }
            _ => fit,
        }
    }

    /// How a value of one type fits a parameter of another.
    fn fit_type(&self, argument: &TypeUse<'a>, parameter: &TypeUse<'a>) -> Fit {
        let canonical = |of: &TypeUse| self.declarations.canonical_type(&of.written, of.file);
        if canonical(argument) == canonical(parameter) {
            return Fit::Exact;
        }
        let (Some(argument), Some(parameter)) = (self.classify(argument), self.classify(parameter))
        else {
            return Fit::Maybe;
        };
        let is_possible = match (argument, parameter) {
            (Category::Workspace(argument), Category::Workspace(parameter)) => {
                self.declarations.is_subtype(argument, parameter) != Some(false)
            }
            (Category::Primitive(argument), Category::Primitive(parameter))
            | (Category::Collection(argument), Category::Collection(parameter)) => {
                argument == parameter
            }
            // A workspace class may extend or implement the platform's.
            (Category::Platform, Category::Platform | Category::Workspace(_))
            | (Category::Workspace(_), Category::Platform) => true,
            _ => false,
        };
        if is_possible { Fit::Maybe } else { Fit::No }
    }

    /// Broad category of a type, or `None` when it may accept anything or is
    /// ambiguous. A type that resolves to one workspace type is that, even
    /// when named like a primitive.
    fn classify(&self, of: &TypeUse) -> Option<Category> {
        let name = of.written.to_ascii_lowercase();
        let name = name.strip_prefix("system.").unwrap_or(&name);
        for (prefix, group) in [("list<", "list"), ("set<", "set"), ("map<", "map")] {
            if name.starts_with(prefix) {
                return Some(Category::Collection(group));
            }
        }
        if name.ends_with("[]") {
            return Some(Category::Collection("list"));
        }
        match self.declarations.resolve(&of.written, of.file).as_slice() {
            &[(id, _)] => return Some(Category::Workspace(id)),
            [] => {}
            _ => return None,
        }
        if let Some(group) = primitive_group(name) {
            return Some(Category::Primitive(group));
        }
        // `Object` takes anything, and other generics may be interfaces of
        // lists.
        (name != "object" && !name.contains(['<', '>'])).then_some(Category::Platform)
    }

    /// Types of the arguments after a name; `None` when it is not called.
    pub(super) fn arguments(&self, name: isize) -> Option<Arguments<'a>> {
        let open = name + 1;
        if !self.source.is(open, b'(') {
            return None;
        }
        let close = self.source.close(open)?;
        if close == open + 1 {
            return Some(Vec::new());
        }
        Some(self.arguments_between(open, close, false))
    }

    /// Types of the arguments of a call being typed: those after its `(`
    /// written before an offset, the last one up to the offset.
    pub fn arguments_before(&self, open: isize, offset: u32) -> Arguments<'a> {
        let written = self
            .source
            .tokens()
            .end
            .partition_point(|&end| end <= offset) as isize;
        self.arguments_between(open, written.max(open + 1), true)
    }

    /// Types of the arguments between a `(` and token `close`, which ends the
    /// last one: the `)`, or, when `is_cut`, the first token not yet written.
    /// There an argument with a bracket or type arguments still open is
    /// unknown, and ends the arguments read.
    fn arguments_between(&self, open: isize, close: isize, is_cut: bool) -> Arguments<'a> {
        let source = &self.source;
        let mut arguments = Vec::new();
        let mut start = open + 1;
        let mut at = start;
        while at <= close {
            if at == close || source.is(at, b',') {
                arguments.push(self.argument(start, at - 1));
                start = at + 1;
            } else if matches!(source.kind(at), b'(' | b'[' | b'{') {
                match source.close(at) {
                    Some(end) if !is_cut || end <= close => at = end,
                    _ if is_cut => {
                        arguments.push(None);
                        return arguments;
                    }
                    _ => {}
                }
            } else if source.is(at, b'<') && self.is_after_new_type(at) {
                // `new Map<A, B>()` is one argument; elsewhere `a < b, c > d`
                // is two comparisons.
                match source.type_end(at - 1) {
                    Some(end) if end > at && end <= close => at = end - 1,
                    _ if is_cut => {
                        arguments.push(None);
                        return arguments;
                    }
                    _ => {}
                }
            }
            at += 1;
        }
        arguments
    }

    /// Whether a `<` follows the type of a `new`: the one place inside an
    /// argument where it opens type arguments rather than compares.
    fn is_after_new_type(&self, less_than: isize) -> bool {
        let source = &self.source;
        source.is(less_than - 1, IDENT)
            && source.is_word(source.chain_start(less_than - 1) - 1, "new")
    }

    /// One argument spanning `first` to `last`; `None` as for
    /// [`Self::argument_type`].
    fn argument(&self, first: isize, last: isize) -> Option<Argument<'a>> {
        let of = self.argument_type(first, last)?;
        let is_query = self.source.pair(last) == Some(first) && self.source.is_query_open(first);
        let row = is_query.then(|| self.query_record(first)).flatten();
        Some(Argument { of, row })
    }

    /// The type of one record of the query opening at a token. `FROM` names
    /// an SObject, so a name the workspace gives only an Apex class is not
    /// one; a standard object needs no metadata to be named there.
    fn query_record(&self, open: isize) -> Option<TypeUse<'a>> {
        let QueryResult::Records(object) = self.source.query_result(open)? else {
            return None;
        };
        let record = self.written_here(self.source.raw(object as isize));
        let is_sobject = self.is_sobject(&record)
            || self
                .declarations
                .resolve(&record.written, record.file)
                .is_empty();
        is_sobject.then_some(record)
    }

    /// Type of one argument spanning `first` to `last`. `None` unless it is a
    /// single postfix expression of a known instance type, or a cast of one;
    /// `null` is unknown, since it fits any type.
    fn argument_type(&self, first: isize, last: isize) -> Option<TypeUse<'a>> {
        let source = &self.source;
        if first > last {
            return None;
        }
        // `(Type) operand`: the cast's type, whatever the operand's.
        if source.is(first, b'(')
            && let Some(cast_end) = source.close(first)
            && cast_end > first + 1
            && cast_end < last
            && source.type_end(first + 1) == Some(cast_end)
            && self.expression_start(last) == Some(cast_end + 1)
        {
            return Some(self.written_here(source.join(first + 1, cast_end - 1)));
        }
        // Only a whole postfix expression; operators change the type.
        if self.expression_start(last) != Some(first) {
            return None;
        }
        if first == last {
            if source.is_word(last, "null") {
                return None;
            }
            if source.is_any_word(last, &["true", "false"]) {
                return Some(self.written_here("Boolean"));
            }
        }
        self.evaluate(last)
            .filter(|value| !value.is_type)
            .map(|value| value.of)
    }

    /// First token of the postfix expression ending at a token, or `None` when
    /// its shape is not understood. Walks backwards: a closing bracket jumps to
    /// its partner and on to what it belongs to, a dot to the receiver.
    fn expression_start(&self, end: isize) -> Option<isize> {
        let source = &self.source;
        let mut cursor = end;
        loop {
            match source.kind(cursor) {
                b')' | b']' | b'}' => {
                    cursor = source.pair(cursor)?;
                    match source.kind(cursor - 1) {
                        b')' | b']' => {
                            cursor -= 1;
                            continue;
                        }
                        // Back over balanced `<…>` to the generic type's name.
                        b'>' => cursor = source.before_type_arguments(cursor - 1),
                        IDENT if !source.is_any_word(cursor - 1, KEYWORDS_BEFORE_PAREN) => {
                            cursor -= 1;
                        }
                        _ => return Some(cursor),
                    }
                }
                super::super::source::IDENT
                | super::super::source::STRING
                | super::super::source::NUMBER => {}
                _ => return None,
            }
            if source.is(cursor - 1, b'.') {
                cursor = source.before_dot(cursor);
                continue;
            }
            let is_new = source.is_word(cursor - 1, "new");
            return Some(if is_new { cursor - 1 } else { cursor });
        }
    }
}
