//! The types of expressions, read backwards from their last token.

use super::super::TypeId;
use super::super::platform::{is_platform_class, is_sobject_name, platform_member};
use super::super::source::{IDENT, NUMBER, QueryResult, STRING};
use super::super::{MemberKind, declarations::Declarations};
use super::calls::Argument;
use super::{Reach, Reference, Resolver, TypeUse};

/// Nested receivers, arguments and parentheses are followed this deep.
const MAX_DEPTH: u32 = 25;

/// A typed expression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in super::super) struct Value<'a> {
    pub of: TypeUse<'a>,
    /// The expression names a type rather than an instance.
    pub is_type: bool,
}

impl<'a> Resolver<'a> {
    /// Type of the expression whose last token is `end`, when known.
    pub fn evaluate(&self, end: isize) -> Option<Value<'a>> {
        if end < 0 || self.depth.get() >= MAX_DEPTH {
            return None;
        }
        self.depth.set(self.depth.get() + 1);
        let value = self.evaluate_postfix(end);
        self.depth.set(self.depth.get() - 1);
        value
    }

    fn evaluate_postfix(&self, end: isize) -> Option<Value<'a>> {
        let source = &self.source;
        match source.kind(end) {
            STRING => return Some(self.instance("String")),
            NUMBER => return Some(self.instance(number_type(source.raw(end)))),
            IDENT => return self.evaluate_name(end),
            _ => {}
        }
        let open = source.pair(end)?;
        match source.kind(end) {
            b']' if source.is_query_open(open) => self.query(open),
            b']' => {
                let base = self.evaluate(open - 1)?;
                Some(Value {
                    of: TypeUse {
                        written: element_type(&base.of.written)?.to_owned(),
                        file: base.of.file,
                    },
                    is_type: false,
                })
            }
            b'}' => self.construction(open),
            b')' => {
                if let Some(constructed) = self.construction(open) {
                    return Some(constructed);
                }
                let is_called = source.is(open - 1, IDENT)
                    && !source.is_any_word(
                        open - 1,
                        &["if", "while", "for", "return", "switch", "catch"],
                    );
                if is_called {
                    self.call(open - 1)
                } else {
                    self.parenthesized(open, end)
                }
            }
            _ => None,
        }
    }

    /// Types a name. Bare: `this`, `super`, a variable, a member of an
    /// enclosing type, then a type.
    fn evaluate_name(&self, token: isize) -> Option<Value<'a>> {
        let source = &self.source;
        if source.is(token - 1, b'.') {
            return self.evaluate_after_dot(token);
        }
        let around = self.enclosing(source.start(token));
        if source.is_word(token, "this") {
            return around.first().map(|&id| self.instance_of(id));
        }
        if source.is_word(token, "super") {
            let super_types = &self.declarations.item(*around.first()?).super_types;
            return super_types
                .first()
                .map(|super_type| self.instance(&super_type.written));
        }
        let name = source.raw(token);
        if let Some(variable) = self.variable(name, token) {
            return Some(self.instance(variable.written));
        }
        self.scopes_around(token)
            .find_map(|(id, reach)| self.member_type(&self.type_use(id), name, None, token, reach))
            .or_else(|| self.named_type(name))
    }

    /// Types a name after a dot. On a type: `class`, an SObject token, a
    /// `System.` or `Schema.` platform type or an inner type, then a member.
    /// Without a typed receiver, a qualified type name.
    fn evaluate_after_dot(&self, token: isize) -> Option<Value<'a>> {
        let source = &self.source;
        let name = source.raw(token);
        let before = source.before_dot(token);
        let Some(receiver) = self.evaluate(before) else {
            let chain = self.unhidden_chain(token)?;
            // Only an SObject has this, so its name need not be known.
            return if source.is_word(token, "sobjecttype") && chain.contains('.') {
                Some(self.instance("Schema.SObjectType"))
            } else {
                self.named_type(&chain)
            };
        };
        if receiver.is_type {
            if source.is_word(token, "class") {
                return Some(self.instance("System.Type"));
            }
            if let Some(token) = self.sobject_token(&receiver.of, name) {
                return Some(token);
            }
            let qualifier = receiver.of.written.as_str();
            // A platform qualifier rules out workspace classes of that name.
            if qualifier.eq_ignore_ascii_case("system") || qualifier.eq_ignore_ascii_case("schema")
            {
                return self.platform_qualified(qualifier, name);
            }
            let inner = self
                .declarations
                .resolve_one(&format!("{qualifier}.{name}"), receiver.of.file);
            if let Some(inner) = inner
                && !self.is_obscured_by_field(&receiver.of, name, token)
            {
                return Some(self.type_value(inner));
            }
        }
        self.member_type(&receiver.of, name, None, token, Reach::All)
            .or_else(|| self.member_type(&self.query_row(before)?, name, None, token, Reach::All))
    }

    /// A name as a type: one workspace type, or else a platform class or a
    /// known SObject.
    fn named_type(&self, name: &str) -> Option<Value<'a>> {
        match self.declarations.resolve(name, self.file).as_slice() {
            &[(id, _)] => Some(self.type_value(id)),
            [] => {
                let of = self.written_here(name);
                (is_platform_class(name) || self.is_sobject(&of))
                    .then_some(Value { of, is_type: true })
            }
            _ => None,
        }
    }

    /// `System.X` or `Schema.X`, which no workspace class can be.
    fn platform_qualified(&self, qualifier: &str, name: &str) -> Option<Value<'a>> {
        let full_name = format!("{qualifier}.{name}");
        let of = if is_platform_class(&full_name) {
            self.written_here(full_name)
        } else {
            Some(self.written_here(name)).filter(|object| self.is_sobject(object))?
        };
        Some(Value { of, is_type: true })
    }

    /// `Account.SObjectType`, `Account.Name` (a field token) and the like.
    fn sobject_token(&self, of: &TypeUse<'a>, name: &str) -> Option<Value<'a>> {
        if !self.is_sobject(of) {
            return None;
        }
        if name.eq_ignore_ascii_case("sobjecttype") {
            return Some(self.instance("Schema.SObjectType"));
        }
        let is_relationship = name.to_ascii_lowercase().ends_with("__r");
        (!is_relationship && self.schema.field_type(of, name).is_some())
            .then(|| self.instance("Schema.SObjectField"))
    }

    /// `X__mdt.getAll()` and custom setting accessors.
    fn sobject_static(&self, of: &TypeUse<'a>, name: &str) -> Option<Value<'a>> {
        if !is_sobject_name(&of.written) {
            return None;
        }
        let name = name.to_ascii_lowercase();
        if name == "getall" {
            return Some(self.instance(format!("Map<String,{}>", of.written)));
        }
        let is_metadata_type = of.written.to_ascii_lowercase().ends_with("__mdt");
        let is_single = name == "getinstance"
            || (!is_metadata_type && matches!(name.as_str(), "getvalues" | "getorgdefaults"));
        is_single.then(|| self.instance(&*of.written))
    }

    fn type_value(&self, id: TypeId) -> Value<'a> {
        Value {
            of: self.type_use(id),
            is_type: true,
        }
    }

    fn instance_of(&self, id: TypeId) -> Value<'a> {
        Value {
            of: self.type_use(id),
            is_type: false,
        }
    }

    fn instance(&self, written: impl Into<String>) -> Value<'a> {
        Value {
            of: self.written_here(written),
            is_type: false,
        }
    }

    /// Result type of a call whose name is the given token.
    fn call(&self, name: isize) -> Option<Value<'a>> {
        let source = &self.source;
        let arguments = self.arguments(name);
        let word = source.raw(name);
        if source.is(name - 1, b'.') {
            let receiver = self.evaluate(source.before_dot(name))?;
            let accessor = receiver
                .is_type
                .then(|| self.sobject_static(&receiver.of, word))
                .flatten();
            return accessor.or_else(|| {
                self.member_type(&receiver.of, word, arguments.as_deref(), name, Reach::All)
            });
        }
        self.scopes_around(name)
            .into_iter()
            .find_map(|(id, reach)| {
                self.member_type(&self.type_use(id), word, arguments.as_deref(), name, reach)
            })
    }

    /// Type of a member, from the workspace or metadata, and from the
    /// platform's members only when nothing was found. Overloads that disagree
    /// give no type rather than a guess.
    fn member_type(
        &self,
        of: &TypeUse<'a>,
        name: &str,
        arguments: Option<&[Option<Argument<'a>>]>,
        at: isize,
        reach: Reach,
    ) -> Option<Value<'a>> {
        let mut types: Vec<TypeUse<'a>> = Vec::new();
        for reference in self
            .members_named(of, name, arguments, at, reach)
            .references
        {
            let found = match reference {
                Reference::Member(member) => {
                    let item = self.declarations.member(member);
                    if item.key.kind == MemberKind::EnumValue {
                        self.type_use(member.owner)
                    } else {
                        TypeUse {
                            written: item
                                .value_type
                                .as_ref()
                                .map_or_else(String::new, |ty| ty.written.clone()),
                            file: self.declarations.file(member.owner),
                        }
                    }
                }
                Reference::Field { .. } => match self.schema.field_type(of, name) {
                    Some(written) if !written.is_empty() => TypeUse {
                        written,
                        file: of.file,
                    },
                    _ => continue,
                },
                Reference::Type(_) | Reference::Variable => continue,
            };
            if !types.contains(&found) {
                types.push(found);
            }
        }
        let of = match types.len() {
            0 => TypeUse {
                written: self.platform_type(of, name, arguments.is_some())?,
                file: of.file,
            },
            1 => types.pop()?,
            _ => return None,
        };
        Some(Value { of, is_type: false })
    }

    /// A member's type from built-in knowledge: collection methods first, then
    /// the platform's. A workspace type has only its own members, except that
    /// an exception class also has `Exception`'s methods.
    fn platform_type(&self, of: &TypeUse<'a>, name: &str, is_call: bool) -> Option<String> {
        if is_call && let Some(result) = collection_return(&of.written, name) {
            return Some(result);
        }
        let found = match self.targets(of).as_slice() {
            [] => platform_member(&of.written, name, is_call, self.is_sobject(of)),
            &[id] if is_call && is_exception(self.declarations, id) => {
                platform_member("Exception", name, true, false)
            }
            _ => None,
        };
        found.map(str::to_owned)
    }

    /// Whether a type is the platform's rather than the workspace's: a
    /// platform class or an SObject that no workspace type of the name hides.
    pub fn is_platform_type(&self, of: &TypeUse<'a>) -> bool {
        self.declarations.resolve(&of.written, of.file).is_empty()
            && (is_platform_class(&of.written) || self.is_sobject(of))
    }

    pub(super) fn is_sobject(&self, of: &TypeUse<'a>) -> bool {
        is_sobject_name(&of.written) || self.schema.is_object(of)
    }

    /// `new T(...)`, `new T[]{...}` or `new T{...}`; `open` is its bracket.
    fn construction(&self, open: isize) -> Option<Value<'a>> {
        let source = &self.source;
        // Back over `[]` pairs, then `<…>`, then a dotted name, to `new`.
        let mut cursor = open - 1;
        let mut suffix = String::new();
        while source.is(cursor, b']')
            && let Some(bracket) = source.pair(cursor)
        {
            suffix.push_str("[]");
            cursor = bracket - 1;
        }
        let last = cursor;
        if source.is(cursor, b'>') {
            cursor = source.before_type_arguments(cursor);
        }
        if !source.is(cursor, IDENT) {
            return None;
        }
        let first = source.chain_start(cursor);
        source
            .is_word(first - 1, "new")
            .then(|| self.instance(source.join(first, last) + &suffix))
    }

    /// Type of `( … )`: a cast's type, `String` for a concatenation with a
    /// string, or the type of a single postfix expression inside. `None` when
    /// other operators are involved.
    fn parenthesized(&self, open: isize, close: isize) -> Option<Value<'a>> {
        let source = &self.source;
        // `(Type) expression`: the cast decides, when a full type fills a pair.
        // `(a.b).c()` only looks like one: a cast is followed by an operand.
        if source.is(open + 1, b'(')
            && let Some(cast_end) = source.close(open + 1)
            && cast_end < close - 1
            && matches!(
                source.kind(cast_end + 1),
                IDENT | STRING | NUMBER | b'(' | b'['
            )
            && !source.is_word(cast_end + 1, "instanceof")
            && source.type_end(open + 2) == Some(cast_end)
        {
            return Some(self.instance(source.join(open + 2, cast_end - 1)));
        }
        if self.is_concatenation(open, close) {
            return Some(self.instance("String"));
        }
        // A lone postfix expression; operators at this level have mixed types.
        let mut at = open + 1;
        while at < close {
            match source.kind(at) {
                b'(' | b'[' | b'{' => at = source.close(at)?,
                IDENT if source.is_word(at, "instanceof") => return None,
                IDENT | b'.' | b'?' => {}
                _ => return None,
            }
            at += 1;
        }
        self.evaluate(close - 1)
    }

    /// `('a' + b + c)`: any string operand makes the whole sum a string.
    fn is_concatenation(&self, open: isize, close: isize) -> bool {
        let source = &self.source;
        let mut has_string = false;
        let mut has_plus = false;
        let mut at = open + 1;
        while at < close {
            match source.kind(at) {
                b'(' | b'[' | b'{' => match source.close(at) {
                    Some(end) => at = end,
                    None => return false,
                },
                b'+' => has_plus = true,
                // Not `'a'.length() + 1`, whose operand is a number.
                STRING => has_string |= !source.is(at + 1, b'.'),
                IDENT | NUMBER | b'.' => {}
                _ => return false,
            }
            at += 1;
        }
        has_string && has_plus
    }

    /// Type of the closed inline query opening at a token.
    fn query(&self, open: isize) -> Option<Value<'a>> {
        Some(match self.source.query_result(open)? {
            QueryResult::RowCount => self.instance("Integer"),
            QueryResult::Aggregate => self.instance("List<AggregateResult>"),
            QueryResult::Records(object) => {
                self.instance(format!("List<{}>", self.source.raw(object as isize)))
            }
        })
    }

    /// The row an inline query ending at a token yields: `[SELECT …].Field`
    /// reads a field of one record, while the query itself stays a list.
    pub(super) fn query_row(&self, end: isize) -> Option<TypeUse<'a>> {
        if !self.source.is(end, b']') {
            return None;
        }
        let open = self.source.pair(end)?;
        if !self.source.is_query_open(open) {
            return None;
        }
        let query = self.query(open)?;
        let row = self.written_here(element_type(&query.of.written)?);
        // `FROM` names an SObject, never an Apex class of the same name.
        self.is_sobject(&row).then_some(row)
    }
}

/// Whether a type directly extends or implements one named `…Exception`.
fn is_exception(declarations: &Declarations, id: TypeId) -> bool {
    declarations.item(id).super_types.iter().any(|super_type| {
        super_type
            .written
            .to_ascii_lowercase()
            .ends_with("exception")
    })
}

/// Type of a number literal from its suffix and decimal point.
fn number_type(literal: &str) -> &'static str {
    match literal.as_bytes().last() {
        Some(b'l' | b'L') => "Long",
        Some(b'd' | b'D') => "Double",
        _ if literal.contains('.') => "Decimal",
        _ => "Integer",
    }
}

/// What is between the outer angle brackets of a generic type with one of the
/// given names, optionally qualified with one of the namespaces.
fn type_arguments<'t>(written: &'t str, namespaces: &[&str], names: &[&str]) -> Option<&'t str> {
    let name_end = written.find('<')?;
    let name = written[..name_end].to_ascii_lowercase();
    let name = namespaces
        .iter()
        .find_map(|namespace| name.strip_prefix(namespace))
        .unwrap_or(&name);
    names
        .contains(&name)
        .then(|| written[name_end + 1..].strip_suffix('>'))
        .flatten()
        .filter(|arguments| !arguments.is_empty())
}

/// Element of a list, set, iterator or array; `None` for other types.
pub(in super::super) fn element_type(written: &str) -> Option<&str> {
    written.strip_suffix("[]").or_else(|| {
        type_arguments(
            written,
            &["system.", "database."],
            &["list", "set", "iterable", "iterator"],
        )
    })
}

/// Key and value types of a map, split at the top-level comma.
fn map_types(written: &str) -> Option<(&str, &str)> {
    let arguments = type_arguments(written, &["system."], &["map"])?;
    let mut depth = 0;
    for (index, byte) in arguments.bytes().enumerate() {
        match byte {
            b'<' => depth += 1,
            b'>' => depth -= 1,
            b',' if depth == 0 => return Some((&arguments[..index], &arguments[index + 1..])),
            _ => {}
        }
    }
    None
}

/// Result type of a collection method, or `None` when the type is not a
/// collection or the method is not known. `get`, `remove` and `next` return
/// the element on lists and iterators but not on sets.
fn collection_return(written: &str, method: &str) -> Option<String> {
    let method = method.to_ascii_lowercase();
    let element = element_type(written);
    let map = map_types(written);
    if element.is_none() && map.is_none() {
        return None;
    }
    if matches!(method.as_str(), "clone" | "deepclone") {
        return Some(written.to_owned());
    }
    if let Some((key, value)) = map {
        match method.as_str() {
            "get" | "remove" | "put" => return Some(value.to_owned()),
            "values" => return Some(format!("List<{value}>")),
            "keyset" => return Some(format!("Set<{key}>")),
            _ => {}
        }
    } else if let Some(element) = element {
        let is_set = written
            .get(..4)
            .is_some_and(|head| head.eq_ignore_ascii_case("set<"));
        match method.as_str() {
            "get" | "remove" | "next" if !is_set => return Some(element.to_owned()),
            "iterator" => return Some(format!("Iterator<{element}>")),
            _ => {}
        }
    }
    match method.as_str() {
        "size" => Some("Integer".to_owned()),
        "isempty" | "contains" | "containskey" | "hasnext" => Some("Boolean".to_owned()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{collection_return, element_type, map_types};

    #[test]
    fn reads_collection_types() {
        assert_eq!(element_type("List<Map<Id, A>>"), Some("Map<Id, A>"));
        assert_eq!(element_type("a.B[]"), Some("a.B"));
        assert_eq!(element_type("Map<Id,A>"), None);
        assert_eq!(map_types("Map<Map<Id,A>,B>"), Some(("Map<Id,A>", "B")));
        assert_eq!(collection_return("Set<Id>", "remove"), None);
        assert_eq!(
            collection_return("Map<Id,A>", "values").as_deref(),
            Some("List<A>")
        );
    }
}
