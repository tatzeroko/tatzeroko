//! What an editor offers while Apex is typed: completion and signature help.
//!
//! The syntax tree says what kind of thing goes at the position
//! ([`crate::positions`]); the resolver says which declarations fit there.
//! Items come in no particular order: how to sort names is the editor's.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::declarations::MemberRef;
use super::questions::{Declared, QuestionText, declared_member, is_static, with_resolver};
use super::resolver::{Fit, Reference, Resolver, element_type};
use super::schema::{Schema, SchemaObject, SchemaView};
use super::source::{IDENT, NUMBER, STRING, Source};
use super::{MemberItem, MemberKind, TypeId, TypeKind, Visibility, WorkspaceIndex};
use crate::positions::{
    CallSyntax, CompletionSyntax, PositionSyntax, Range, clause, position_syntax_utf16,
};

/// Words after which an expression or a statement starts.
const EXPRESSION_KEYWORDS: &[&str] = &["return", "throw", "else", "do"];

/// Where completion items apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CompletionContext {
    /// An object, or a child relationship, after `FROM`.
    SoqlObject,
    /// A field along a relationship path in a query.
    SoqlField,
    /// A field name of `new SObject(`.
    ConstructorField,
    /// A name in a query's bind.
    Bind,
    /// A member after `receiver.`.
    #[serde(rename = "apex-member")]
    Member,
    /// A name where an expression starts.
    #[serde(rename = "apex-name")]
    Name,
    /// A type after `new`.
    #[serde(rename = "apex-type")]
    Type,
}

/// What a completion item names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CompletionKind {
    /// An SObject.
    Object,
    /// A field or property.
    Field,
    /// A relationship between SObjects.
    Relationship,
    /// A local variable or parameter.
    Variable,
    /// A method.
    Method,
    /// A type.
    Type,
    /// An enum value.
    EnumValue,
}

/// One completion item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionItem {
    /// The text inserted.
    pub label: String,
    /// What it names.
    pub kind: CompletionKind,
    /// A field's or variable's type, a method's signature, a type's kind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The files of the types that declare what a type or member item names,
    /// one per overload's type, where the asking file's package directory
    /// neither owns nor declares that type: the host decides whether to show
    /// it. Empty when it owns or declares every one; the host shows those.
    ///
    /// Always empty for items that name no workspace Apex declaration:
    /// variables and parameters, which are the asking file's own text, and
    /// SObjects, their fields and relationships, which metadata visibility
    /// already decided (`named_items`, `field_items`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
}

/// Completion at a position.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    /// Where the items apply.
    pub context: CompletionContext,
    /// UTF-16 offset of the word being typed, which an item replaces.
    pub replace_offset: u32,
    /// UTF-16 length of the word up to the position.
    pub replace_length: u32,
    /// In no particular order.
    pub items: Vec<CompletionItem>,
    /// Set when the syntax was read but an object, or a step of a path, is not
    /// known. There are no items then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved: Option<String>,
}

/// One overload of a call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signature {
    /// `List<Contact> search(String query)`; a constructor has no result type.
    pub label: String,
    /// UTF-16 start and end of each parameter in `label`.
    pub parameters: Vec<Range>,
    /// The declaration.
    pub declared: Declared,
}

/// The overloads of the call around a position.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureHelp {
    /// In declaration order, the nearest type's first.
    pub signatures: Vec<Signature>,
    /// Index of the overload the arguments fit best.
    pub active_signature: u32,
    /// Index of the argument the position is in.
    pub active_parameter: u32,
}

impl WorkspaceIndex {
    /// Completion at an offset. `None` where the syntax does not decide the
    /// context, and after a receiver whose type is not decided.
    #[must_use]
    pub fn completion_at<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        offset: u32,
    ) -> Option<Completion> {
        let text = text.into();
        let syntax = syntax_at(text, offset)?;
        with_resolver(self, schema, file, text, |resolver, schema| {
            Completer {
                resolver,
                schema,
                offset,
            }
            .complete(&syntax)
        })
    }

    /// The overloads of the innermost call or `new T(` around an offset.
    /// `None` outside a call and when the callee is not the workspace's.
    ///
    /// The active one is the overload a closed call selects, when it is one;
    /// otherwise the one the arguments written so far fit best; otherwise the
    /// first with a parameter at the active position, or the first.
    #[must_use]
    pub fn signature_help_at<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        offset: u32,
    ) -> Option<SignatureHelp> {
        let text = text.into();
        let call = syntax_at(text, offset)?.call?;
        with_resolver(self, schema, file, text, |resolver, _| {
            signature_help(resolver, &call, offset)
        })
    }
}

/// The syntax at an offset, or `None` past the end of the text.
fn syntax_at(text: QuestionText, offset: u32) -> Option<PositionSyntax> {
    text.with_document(offset, |document, _| {
        position_syntax_utf16(document, offset)
    })
}

/// One completion question.
struct Completer<'q, 'a> {
    resolver: &'q Resolver<'a>,
    schema: &'q SchemaView<'a>,
    offset: u32,
}

impl Completer<'_, '_> {
    fn complete(&self, syntax: &PositionSyntax) -> Option<Completion> {
        match &syntax.completion {
            CompletionSyntax::SoqlObject {
                is_relationship,
                outer_object,
            } => Some(self.query_objects(*is_relationship, *outer_object)),
            CompletionSyntax::SoqlField {
                clause,
                object,
                relationship_of,
            } => self.query_fields(*clause, (*object)?, *relationship_of),
            CompletionSyntax::Argument => match self.constructed_object(syntax.call.as_ref()?) {
                Constructed::Object(object) => {
                    // `new Child__c(Parent__r = parent)` sets the relationship:
                    // both kinds.
                    Some(self.answer(CompletionContext::ConstructorField, field_items(&object)))
                }
                Constructed::Class => self.names(syntax.is_in_bind),
                Constructed::Unknown => None,
            },
            CompletionSyntax::Statement => self.names(syntax.is_in_bind),
            CompletionSyntax::Member { receiver } => {
                let source = self.source();
                let last = source.last_before(receiver.1);
                // The receiver's last token, as these tokens have it.
                if last < 0 || source.end(last) != receiver.1 {
                    return None;
                }
                let items = self.members_after(last)?;
                Some(self.answer(CompletionContext::Member, items))
            }
            CompletionSyntax::None => None,
        }
    }

    fn source(&self) -> &Source<'_> {
        &self.resolver.source
    }

    fn file(&self) -> &str {
        self.resolver.file
    }

    /// Where the word being typed starts; the position itself without one.
    fn word_start(&self) -> u32 {
        let source = self.source();
        let before = source.last_before(self.offset);
        if source.is(before, IDENT) && source.end(before) >= self.offset {
            source.start(before)
        } else {
            self.offset
        }
    }

    fn answer(&self, context: CompletionContext, items: Vec<CompletionItem>) -> Completion {
        let start = self.word_start();
        Completion {
            context,
            replace_offset: start,
            replace_length: self.offset - start,
            items,
            unresolved: None,
        }
    }

    fn unresolved(&self, context: CompletionContext, what: impl Into<String>) -> Completion {
        Completion {
            unresolved: Some(what.into()),
            ..self.answer(context, Vec::new())
        }
    }

    fn text_of(&self, (start, end): Range) -> &str {
        self.source().slice(start, end)
    }

    /// What goes after `FROM`.
    fn query_objects(&self, is_relationship: bool, outer_object: Option<Range>) -> Completion {
        const CONTEXT: CompletionContext = CompletionContext::SoqlObject;
        let host = self.schema.host;
        if !is_relationship {
            let names = host.object_names(self.file());
            return self.answer(CONTEXT, named_items(names, CompletionKind::Object));
        }
        let Some(parent) = outer_object.map(|range| self.text_of(range)) else {
            return self.unresolved(CONTEXT, "the outer query's object");
        };
        let Some(view) = self.schema.object(parent, self.file()) else {
            return self.unresolved(CONTEXT, parent);
        };
        let names = host.child_relationship_names(&view.name, self.file());
        self.answer(CONTEXT, named_items(names, CompletionKind::Relationship))
    }

    /// Fields of a query's object, along the path written before the word.
    fn query_fields(
        &self,
        clause: u8,
        object: Range,
        relationship_of: Option<Range>,
    ) -> Option<Completion> {
        const CONTEXT: CompletionContext = CompletionContext::SoqlField;
        let has_fields = matches!(
            clause,
            clause::SELECT | clause::WHERE | clause::GROUP_BY | clause::HAVING | clause::ORDER_BY
        );
        if !has_fields {
            return None;
        }
        let mut name = self.text_of(object).to_owned();
        if let Some(parent) = relationship_of {
            // `(SELECT … FROM Children__r)`: the relationship's child object.
            let parent = self.text_of(parent);
            let child = self
                .schema
                .host
                .child_relationship(parent, &name, self.file());
            let Some(child) = child else {
                return Some(self.unresolved(CONTEXT, format!("{parent}.{name}")));
            };
            name = child;
        }
        let Some(mut view) = self.schema.object(&name, self.file()) else {
            return Some(self.unresolved(CONTEXT, name));
        };
        for step in self.path_before_word() {
            let next = view
                .field(step)
                .and_then(|field| self.schema.target(field, self.file()));
            let Some(next) = next else {
                return Some(self.unresolved(CONTEXT, format!("{}.{step}", view.name)));
            };
            view = next;
        }
        Some(self.answer(CONTEXT, field_items(&view)))
    }

    /// `a.b.` before the word being typed: the names of the path, in order.
    fn path_before_word(&self) -> Vec<&str> {
        let source = self.source();
        let mut path = Vec::new();
        let mut dot = source.last_before(self.word_start());
        while source.is(dot, b'.') && source.is(dot - 1, IDENT) {
            path.push(source.raw(dot - 1));
            dot -= 2;
        }
        path.reverse();
        path
    }

    /// What `new T(` makes, where a field name of an SObject could go.
    fn constructed_object(&self, call: &CallSyntax) -> Constructed {
        let source = self.source();
        // Only right after `(` or `,`, not after `=`.
        let before = source.last_before(self.word_start());
        if !call.is_new
            || !matches!(source.kind(before), b'(' | b',')
            || source.end(before) > self.offset
        {
            return Constructed::Class;
        }
        // An Apex class's constructor, or a collection's, takes expressions.
        let Some(written) = call.type_range.map(|range| self.text_of(range)) else {
            return Constructed::Class;
        };
        let declarations = self.resolver.declarations;
        if !declarations.resolve(written, self.file()).is_empty() {
            return Constructed::Class;
        }
        // An unknown type may be the platform's (`new Http(`): whether a field
        // name or an expression goes here is then not decided.
        self.schema
            .object(written, self.file())
            .map_or(Constructed::Unknown, Constructed::Object)
    }

    /// Names where an expression starts: types only right after `new`. `None`
    /// right after a name, literal or bracket that ends an expression.
    fn names(&self, is_in_bind: bool) -> Option<Completion> {
        let source = self.source();
        let before = source.last_before(self.word_start());
        if source.is_word(before, "new") {
            return Some(self.answer(CompletionContext::Type, self.type_items()));
        }
        let starts_expression = match source.kind(before) {
            IDENT => source.is_any_word(before, EXPRESSION_KEYWORDS),
            NUMBER | STRING | b')' | b']' => false,
            _ => true,
        };
        if !starts_expression {
            return None;
        }
        let context = if is_in_bind {
            CompletionContext::Bind
        } else {
            CompletionContext::Name
        };
        Some(self.answer(context, self.name_items()))
    }

    /// Members after `receiver.`: static ones and inner types when it names a
    /// type, instance ones when it is a value, and an SObject's fields. `None`
    /// when its type is not decided, a collection or the platform's.
    fn members_after(&self, receiver_end: isize) -> Option<Vec<CompletionItem>> {
        let declarations = self.resolver.declarations;
        let receiver = self.resolver.evaluate(receiver_end)?;
        if element_type(&receiver.of.written).is_some() {
            return None;
        }
        let target = match declarations
            .resolve(&receiver.of.written, receiver.of.file)
            .as_slice()
        {
            &[(id, _)] => id,
            [] => {
                let object = self.schema.object(&receiver.of.written, receiver.of.file)?;
                return Some(field_items(&object));
            }
            _ => return None,
        };
        let from = self.resolver.enclosing(self.offset);
        let mut members = declarations.members_of(target);
        members.retain(|&member| {
            is_listed(declarations.member(member))
                && is_static(declarations, member) == receiver.is_type
                && self.resolver.is_accessible(&from, member)
        });
        let mut items = self.member_items(&members);
        if receiver.is_type {
            let inner = declarations.types_in(declarations.file(target));
            items.extend(
                inner
                    .iter()
                    .filter(|&&id| declarations.enclosing(id) == Some(target))
                    .map(|&id| {
                        let item = declarations.item(id);
                        type_item(item.name.clone(), item.kind, self.file_to_decide(id))
                    }),
            );
        }
        Some(items)
    }

    /// Variables in scope, members of the enclosing types and the types the
    /// file can name. A nearer name hides a farther one spelled alike. Inner
    /// classes have no outer instance, so outer types give static members only.
    fn name_items(&self) -> Vec<CompletionItem> {
        let declarations = self.resolver.declarations;
        let mut items: Vec<CompletionItem> = self
            .resolver
            .variables_at(self.offset)
            .into_iter()
            .map(|variable| CompletionItem {
                label: variable.name,
                kind: CompletionKind::Variable,
                detail: Some(variable.written),
                files: Vec::new(),
            })
            .collect();
        let mut seen: HashSet<String> = items
            .iter()
            .map(|item| item.label.to_ascii_lowercase())
            .collect();

        let around = self.resolver.enclosing(self.offset);
        let mut only_static = self.resolver.is_static_at(self.offset);
        for &id in &around {
            let mut members = declarations.members_of(id);
            members.retain(|&member| {
                is_listed(declarations.member(member))
                    && (!only_static || is_static(declarations, member))
                    && self.resolver.is_accessible(&around, member)
            });
            only_static = true;
            for item in self.member_items(&members) {
                if seen.insert(item.label.to_ascii_lowercase()) {
                    items.push(item);
                }
            }
        }
        items.extend(
            self.type_items()
                .into_iter()
                .filter(|item| !seen.contains(&item.label.to_ascii_lowercase())),
        );
        items
    }

    /// The types code in the file can name.
    fn type_items(&self) -> Vec<CompletionItem> {
        let declarations = self.resolver.declarations;
        let mut seen = HashSet::new();
        declarations
            .types_named_from(self.file())
            .into_iter()
            .filter(|(label, _)| seen.insert(label.to_ascii_lowercase()))
            .map(|(label, id)| {
                type_item(label, declarations.item(id).kind, self.file_to_decide(id))
            })
            .collect()
    }

    /// The file of a type the asking file's package directory neither owns
    /// nor declares, so the host decides whether to show it; `None` for one it
    /// does. The host's boundary is the project, which includes every type
    /// that is `Own` or `Declared` here, so leaving those out changes nothing
    /// it would decide.
    fn file_to_decide(&self, id: TypeId) -> Option<&str> {
        let declarations = self.resolver.declarations;
        let from = declarations.index.owner_of(self.file());
        match declarations.visibility(from, id) {
            Some(Visibility::Own | Visibility::Declared) => None,
            Some(Visibility::Undeclared) | None => Some(declarations.file(id)),
        }
    }

    /// One item per name: overloads share it, and the detail counts them.
    fn member_items(&self, members: &[MemberRef]) -> Vec<CompletionItem> {
        let declarations = self.resolver.declarations;
        let mut firsts: Vec<(&MemberItem, usize, Vec<String>)> = Vec::new();
        let mut by_name: HashMap<&str, usize> = HashMap::new();
        let mut to_decide: HashMap<TypeId, Option<&str>> = HashMap::new();
        for &member in members {
            let item = declarations.member(member);
            let file = *to_decide
                .entry(member.owner)
                .or_insert_with(|| self.file_to_decide(member.owner));
            let files = if let Some(&first) = by_name.get(item.key.name.as_str()) {
                let (_, others, files) = &mut firsts[first];
                *others += 1;
                files
            } else {
                by_name.insert(&item.key.name, firsts.len());
                firsts.push((item, 0, Vec::new()));
                &mut firsts.last_mut().expect("just pushed").2
            };
            if let Some(file) = file
                && !files.iter().any(|known| known == file)
            {
                files.push(file.to_owned());
            }
        }
        firsts
            .into_iter()
            .map(|(item, others, files)| {
                let more = match others {
                    0 => String::new(),
                    1 => " (+1 overload)".to_owned(),
                    _ => format!(" (+{others} overloads)"),
                };
                CompletionItem {
                    label: item.name.clone(),
                    kind: match item.key.kind {
                        MemberKind::Method => CompletionKind::Method,
                        MemberKind::EnumValue => CompletionKind::EnumValue,
                        _ => CompletionKind::Field,
                    },
                    detail: Some(describe(item).0 + &more),
                    files,
                }
            })
            .collect()
    }
}

/// What goes in the arguments of a call.
enum Constructed {
    /// Field names of this object.
    Object(std::rc::Rc<SchemaObject>),
    /// Expressions.
    Class,
    /// Not decided.
    Unknown,
}

/// Constructors are reached with `new`, not by name.
fn is_listed(member: &MemberItem) -> bool {
    member.key.kind != MemberKind::Constructor
}

fn named_items(names: Vec<String>, kind: CompletionKind) -> Vec<CompletionItem> {
    names
        .into_iter()
        .map(|label| CompletionItem {
            label,
            kind,
            detail: None,
            files: Vec::new(),
        })
        .collect()
}

fn type_item(label: String, kind: TypeKind, file_to_decide: Option<&str>) -> CompletionItem {
    let detail = match kind {
        TypeKind::Class => "class",
        TypeKind::Interface => "interface",
        TypeKind::Enum => "enum",
        TypeKind::Trigger => "trigger",
    };
    CompletionItem {
        label,
        kind: CompletionKind::Type,
        detail: Some(detail.to_owned()),
        files: file_to_decide.into_iter().map(str::to_owned).collect(),
    }
}

/// An object's fields, and the relationship of each custom lookup.
fn field_items(object: &SchemaObject) -> Vec<CompletionItem> {
    let mut items = Vec::new();
    for field in &object.fields {
        let written = if field.metadata_type.is_empty() {
            field.apex_type.as_deref().unwrap_or_default()
        } else {
            &field.metadata_type
        };
        let detail = match (field.is_from_org, written) {
            (true, "") => Some("(org schema)".to_owned()),
            (true, written) => Some(format!("{written} (org schema)")),
            (false, "") if field.apex_type.is_none() => None,
            (false, written) => Some(written.to_owned()),
        };
        items.push(CompletionItem {
            label: field.name.clone(),
            kind: CompletionKind::Field,
            detail,
            files: Vec::new(),
        });
        // An org snapshot lists the relationship itself.
        if let Some(target) = &field.reference_to
            && field.name.to_ascii_lowercase().ends_with("__c")
        {
            let relationship = format!("{}r", &field.name[..field.name.len() - 1]);
            if object.declared(&relationship).is_none() {
                items.push(CompletionItem {
                    label: relationship,
                    kind: CompletionKind::Relationship,
                    detail: Some(target.clone()),
                    files: Vec::new(),
                });
            }
        }
    }
    items
}

/// A member as `Type name(Type parameter, …)`, a field as its type alone, with
/// the UTF-16 range of each parameter. An unfinished parameter list ends in
/// `…`.
pub(super) fn describe(member: &MemberItem) -> (String, Vec<Range>) {
    let written = member
        .value_type
        .as_ref()
        .map_or("", |ty| ty.written.as_str());
    let mut label = match member.key.kind {
        MemberKind::Method => format!("{written} {}(", member.name),
        MemberKind::Constructor => format!("{}(", member.name),
        _ => return (written.to_owned(), Vec::new()),
    };
    let mut parameters = Vec::new();
    for (index, (name, ty)) in member.params.iter().enumerate() {
        if index > 0 {
            label.push_str(", ");
        }
        let start = label.encode_utf16().count() as u32;
        label.push_str(&ty.written);
        label.push(' ');
        label.push_str(name);
        parameters.push((start, label.encode_utf16().count() as u32));
    }
    if member.incomplete {
        // Parameters may follow those read.
        label.push_str(if member.params.is_empty() {
            "…"
        } else {
            ", …"
        });
    }
    label.push(')');
    (label, parameters)
}

fn signature_help(resolver: &Resolver, call: &CallSyntax, offset: u32) -> Option<SignatureHelp> {
    let source = &resolver.source;
    // The name's and the `(`'s tokens, as these tokens have them.
    let name = source.starting_at(call.name.0)?;
    let open = source.starting_at(call.open)?;
    if source.end(name) != call.name.1 {
        return None;
    }
    let declarations = resolver.declarations;
    let mut targets = resolver.call_targets(name, call.is_new)?;
    if !call.is_new && !source.is(name - 1, b'.') && resolver.is_static_at(offset) {
        // No instance to call the others on.
        targets.retain(|&target| is_static(declarations, target));
    }
    if targets.is_empty() {
        return None;
    }

    let selected = || {
        if !call.is_closed || call.is_new {
            return None;
        }
        match resolver.resolve(name).references.as_slice() {
            [Reference::Member(only)] => targets.iter().position(|target| target == only),
            _ => None,
        }
    };
    let preferred = || {
        let arguments = resolver.arguments_before(open, offset);
        let fits: Vec<Fit> = targets
            .iter()
            .map(|&target| resolver.fits_arguments(target, &arguments))
            .collect();
        let first = |wanted: Fit| fits.iter().position(|&fit| fit == wanted);
        first(Fit::Exact).or_else(|| first(Fit::Maybe))
    };
    let first_with_parameter = || {
        targets.iter().position(|&target| {
            declarations.member(target).params.len() > call.active_parameter as usize
        })
    };
    let active = selected()
        .or_else(preferred)
        .or_else(first_with_parameter)
        .unwrap_or(0);
    Some(SignatureHelp {
        signatures: targets
            .iter()
            .map(|&target| {
                let (label, parameters) = describe(declarations.member(target));
                Signature {
                    label,
                    parameters,
                    declared: declared_member(declarations, target),
                }
            })
            .collect(),
        active_signature: active as u32,
        active_parameter: call.active_parameter,
    })
}
