//! Outgoing calls: what the code of one declaration calls, and how far the
//! files decide each target.
//!
//! A call's static target, the declaration its name resolves to, is
//! confirmed, also when it is abstract or a method of an interface. Where
//! the call may dispatch further down, to declarations that override that
//! target below the receiver's static type, those are possible, through it.
//! A call whose overloads the files do not choose between is ambiguous, one
//! whose only candidate is unfinished is incomplete, and one that names
//! nothing in the workspace is unresolved and stays listed. Offsets are
//! UTF-16 code units.
//!
//! Implicit calls are never listed: triggers fired by DML, platform
//! callbacks, property accessors, `this(…)` and `super(…)` chaining, a
//! class's implicit constructor, and `Type.forName`.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::declarations::{Declarations, MemberRef, has, is_overridable};
use super::items::Item;
use super::questions::{QuestionText, with_resolver};
use super::resolver::{Reference, Resolver, TypeUse};
use super::schema::Schema;
use super::{MemberKind, SymbolKey, TypeId, TypeKind, WorkspaceIndex};
use crate::semantic::Span;

/// How far the files decide that a call reaches a declaration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CallClass {
    /// The call's static target.
    Confirmed,
    /// A declaration the call may dispatch to at run time, through its
    /// static target; or one whose unfinished parameter list, read so far,
    /// would make it one.
    Possible,
    /// The call's only candidate, whose parameter list is unfinished.
    Incomplete,
}

/// A declaration that calls reach, and where they are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Callee {
    /// The declaration called.
    pub item: Item,
    /// How far the files decide it.
    pub class: CallClass,
    /// For a possible callee, the static target the calls resolve to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<Item>,
    /// Offsets of the called names, in text order.
    pub sites: Vec<u32>,
}

/// A call whose candidates the files do not choose between.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AmbiguousCall {
    /// Offset of the called name.
    pub site: u32,
    /// Every candidate.
    pub candidates: Vec<Item>,
}

/// A call that names nothing the workspace declares.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UnresolvedCall {
    /// Offset of the called name.
    pub site: u32,
    /// The name as written: a method's, or for `new T(` the type's.
    pub written: String,
}

/// What a declaration's code calls.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct CallsFrom {
    /// Confirmed, possible and incomplete callees, in the order their first
    /// call is written; a callee reached in two ways is listed for each.
    pub items: Vec<Callee>,
    /// Calls of several candidates, in text order.
    pub ambiguous: Vec<AmbiguousCall>,
    /// Calls that resolved to nothing, in text order.
    pub unresolved: Vec<UnresolvedCall>,
    /// Platform types, as written, whose members unresolved calls call;
    /// sorted, each once.
    pub outside: Vec<String>,
    /// False when calls may be missing: the declaration's text has a syntax
    /// error, or a call may dispatch to a type the files do not show to be
    /// below its receiver's type, or to a method whose parameter list is
    /// unfinished. Unresolved calls are listed, so they leave it true.
    pub complete: bool,
}

impl WorkspaceIndex {
    /// What the code of the declaration a key names calls: a method's,
    /// constructor's or field's own range; for a type, what lies outside
    /// its members and inner types, such as initializer blocks and a
    /// trigger's body. `None` when no declaration has the key, or when
    /// `text` is not the text last indexed for its file.
    #[must_use]
    pub fn calls_from<'t>(
        &self,
        schema: &dyn Schema,
        key: &SymbolKey,
        text: impl Into<QuestionText<'t>>,
    ) -> Option<CallsFrom> {
        let text = text.into();
        let (owner, member) = self.declaration_of(key)?;
        let file = &self.record(owner)?.file;
        if !self.holds_text(file, text.text()) {
            return None;
        }
        Some(with_resolver(self, schema, file, text, |resolver, _| {
            let body = Body::of(resolver.declarations, owner, member);
            let mut calls = Calls::new(self, resolver);
            for token in body.tokens(resolver) {
                calls.read(token);
            }
            let mut answer = calls.finish();
            answer.complete &= !text.has_syntax_error_between(body.span.start, body.span.end);
            answer
        }))
    }
}

/// The text whose calls a declaration makes: its range, without the ranges
/// of the declarations inside it.
struct Body {
    span: Span,
    inner: Vec<Span>,
}

impl Body {
    fn of(declarations: &Declarations, owner: TypeId, member: Option<usize>) -> Self {
        if let Some(index) = member {
            return Self {
                span: declarations.member_place(MemberRef { owner, index }).span,
                inner: Vec::new(),
            };
        }
        let members = declarations
            .members(owner)
            .map(|member| declarations.member_place(member).span);
        let inner_types = declarations
            .types_in(declarations.file(owner))
            .iter()
            .filter(|&&id| declarations.enclosing(id) == Some(owner))
            .map(|&id| declarations.type_span(id));
        Self {
            span: declarations.type_span(owner),
            inner: members.chain(inner_types).collect(),
        }
    }

    /// The tokens of the body, in text order.
    fn tokens<'r>(&'r self, resolver: &'r Resolver) -> impl Iterator<Item = isize> + 'r {
        let starts = &resolver.source.tokens().start;
        let first = starts.partition_point(|&start| start < self.span.start);
        let end = starts.partition_point(|&start| start < self.span.end);
        (first..end)
            .map(|token| token as isize)
            .filter(move |&token| {
                let start = resolver.source.start(token);
                !self
                    .inner
                    .iter()
                    .any(|inner| inner.start <= start && start < inner.end)
            })
    }
}

/// The answer as it is gathered, one call at a time.
struct Calls<'i, 'r, 'a> {
    index: &'i WorkspaceIndex,
    resolver: &'r Resolver<'a>,
    answer: CallsFrom,
    /// Each callee's place in `answer.items`, by target, class and `via`.
    listed: HashMap<(MemberRef, CallClass, Option<MemberRef>), usize>,
    /// Types the files may place below others without the index listing
    /// them there, read on the first call that may dispatch.
    unlisted: Option<Unlisted>,
}

impl<'i, 'r, 'a> Calls<'i, 'r, 'a> {
    fn new(index: &'i WorkspaceIndex, resolver: &'r Resolver<'a>) -> Self {
        Self {
            index,
            resolver,
            answer: CallsFrom {
                complete: true,
                ..CallsFrom::default()
            },
            listed: HashMap::new(),
            unlisted: None,
        }
    }

    /// Records the call whose called name is a token, if it names one.
    fn read(&mut self, token: isize) {
        let resolver = self.resolver;
        let source = &resolver.source;
        if !resolver.is_call_site(token) {
            return;
        }
        let site = source.start(token);
        if source.is_word(source.chain_start(token) - 1, "new") {
            self.read_construction(token, site);
            return;
        }

        let found = resolver.resolve(token);
        let targets: Vec<MemberRef> = found
            .references
            .iter()
            .filter_map(|reference| match reference {
                Reference::Member(member) => Some(*member),
                _ => None,
            })
            .collect();
        match targets.as_slice() {
            [] => {
                let receiver = found
                    .receiver
                    .filter(|receiver| resolver.is_platform_type(receiver));
                if let Some(receiver) = receiver {
                    self.answer.outside.push(receiver.written);
                }
                self.unresolved(site, source.raw(token));
            }
            &[target] if resolver.declarations.member(target).incomplete => {
                self.list(target, CallClass::Incomplete, None, site);
            }
            &[target] => {
                self.list(target, CallClass::Confirmed, None, site);
                if let Some(receiver) = self.dispatching_receiver(token, target) {
                    self.list_dispatch(target, receiver, site);
                }
            }
            _ => self.ambiguous(site, &targets),
        }
    }

    /// Records `new T(…)`: its constructor, unless `T` declares none and is
    /// constructed implicitly.
    fn read_construction(&mut self, token: isize, site: u32) {
        let resolver = self.resolver;
        let source = &resolver.source;
        let Some((owner, constructors)) = resolver.constructors_called(token) else {
            let constructed = TypeUse {
                written: source.join(source.chain_start(token), token),
                file: resolver.file,
            };
            self.unresolved(site, &constructed.written);
            if resolver.is_platform_type(&constructed) {
                self.answer.outside.push(constructed.written);
            }
            return;
        };
        match constructors.as_slice() {
            [] => {
                let declares_constructor = resolver.declarations.members(owner).any(|member| {
                    resolver.declarations.member(member).key.kind == MemberKind::Constructor
                });
                if declares_constructor {
                    self.unresolved(site, source.raw(token));
                }
            }
            &[constructor] if resolver.declarations.member(constructor).incomplete => {
                self.list(constructor, CallClass::Incomplete, None, site);
            }
            &[constructor] => self.list(constructor, CallClass::Confirmed, None, site),
            _ => self.ambiguous(site, &constructors),
        }
    }

    /// The static type of the receiver a call to `target` may dispatch on:
    /// the type of `receiver.` before it, or the enclosing type that has
    /// the method for a bare call. `None` when the call cannot dispatch:
    /// the target is not overridable, or the call is on `super`.
    fn dispatching_receiver(&self, token: isize, target: MemberRef) -> Option<TypeId> {
        let resolver = self.resolver;
        let declarations = resolver.declarations;
        let source = &resolver.source;
        if !is_overridable(declarations.member(target)) {
            return None;
        }
        if !source.is(token - 1, b'.') {
            return resolver
                .enclosing(source.start(token))
                .into_iter()
                .find(|&id| declarations.is_subtype(id, target.owner) == Some(true));
        }
        let before = source.before_dot(token);
        if source.is_word(before, "super") && !source.is(before - 1, b'.') {
            return None;
        }
        let receiver = resolver.evaluate(before)?;
        if receiver.is_type {
            return None;
        }
        declarations.resolve_one(&receiver.of.written, receiver.of.file)
    }

    /// Lists as possible, through `target`, what a call of it on an instance
    /// of `receiver` may run instead: in each class below `receiver`, the
    /// nearest declaration of its signature that has a body, and each method
    /// of its name there whose unfinished parameter list, read so far,
    /// matches the target's first parameters.
    fn list_dispatch(&mut self, target: MemberRef, receiver: TypeId, site: u32) {
        let declarations = self.resolver.declarations;
        let item = declarations.member(target);
        let Some(signature) = declarations.signature(target) else {
            return;
        };
        let mut below = declarations.descendants(receiver);
        below.sort_by(|&left, &right| {
            declarations
                .item(left)
                .key
                .cmp(&declarations.item(right).key)
        });

        let mut is_complete = true;
        let mut possible = Vec::new();
        for &id in &below {
            if declarations.item(id).kind == TypeKind::Interface {
                continue;
            }
            let runs = declarations
                .resolve_member(id, &item.name)
                .into_iter()
                .find(|&member| {
                    is_overridable(declarations.member(member))
                        && declarations.signature(member).as_ref() == Some(&signature)
                });
            if let Some(runs) = runs
                && runs != target
                && !is_abstract(declarations, runs)
            {
                possible.push(runs);
            }
            for member in declarations.members(id) {
                let candidate = declarations.member(member);
                if !candidate.incomplete
                    || !is_overridable(candidate)
                    || !candidate.name.eq_ignore_ascii_case(&item.name)
                {
                    continue;
                }
                // It may yet take any parameters, so calls may be missed.
                is_complete = false;
                if parameters_begin(declarations, member, target) {
                    possible.push(member);
                }
            }
        }
        let mut seen = HashSet::new();
        for member in possible {
            if seen.insert(member) {
                self.list(member, CallClass::Possible, Some(target), site);
            }
        }

        let known: HashSet<TypeId> = below.iter().copied().chain([receiver]).collect();
        let index = self.index;
        is_complete &= !self
            .unlisted
            .get_or_insert_with(|| Unlisted::of(index, declarations))
            .may_be_below(index, declarations, &known);
        self.answer.complete &= is_complete;
    }

    fn list(&mut self, target: MemberRef, class: CallClass, via: Option<MemberRef>, site: u32) {
        if let Some(&at) = self.listed.get(&(target, class, via)) {
            self.answer.items[at].sites.push(site);
            return;
        }
        let Some(item) = self.index.member_item(target) else {
            return;
        };
        let via_item = via.and_then(|via| self.index.member_item(via));
        self.listed
            .insert((target, class, via), self.answer.items.len());
        self.answer.items.push(Callee {
            item,
            class,
            via: via_item,
            sites: vec![site],
        });
    }

    fn ambiguous(&mut self, site: u32, candidates: &[MemberRef]) {
        let candidates = candidates
            .iter()
            .filter_map(|&member| self.index.member_item(member))
            .collect();
        self.answer
            .ambiguous
            .push(AmbiguousCall { site, candidates });
    }

    fn unresolved(&mut self, site: u32, written: &str) {
        self.answer.unresolved.push(UnresolvedCall {
            site,
            written: written.to_owned(),
        });
    }

    fn finish(mut self) -> CallsFrom {
        self.answer.outside.sort_unstable();
        self.answer.outside.dedup();
        self.answer
    }
}

/// Whether a member is declared `abstract` or is a method of an interface:
/// it has no body for a call to run.
fn is_abstract(declarations: &Declarations, member: MemberRef) -> bool {
    has(&declarations.member(member).modifiers, "abstract")
        || declarations.item(member.owner).kind == TypeKind::Interface
}

/// Whether the parameters read so far of a member with an unfinished list
/// are, in canonical spelling, the first parameters of `target`: partial
/// evidence that it is being written to override it.
fn parameters_begin(declarations: &Declarations, member: MemberRef, target: MemberRef) -> bool {
    let canonical = |member: MemberRef| {
        let file = declarations.file(member.owner);
        declarations
            .member(member)
            .params
            .iter()
            .map(|(_, written)| declarations.canonical_type(&written.written, file))
            .collect::<Vec<_>>()
    };
    let (read, wanted) = (canonical(member), canonical(target));
    read.len() <= wanted.len() && wanted.starts_with(&read)
}

/// Types whose place below others the index does not list: those with a
/// list of supertypes cut off, and those that write a supertype that may
/// mean several types.
struct Unlisted {
    /// Types with a cut `extends` clause or list of interfaces.
    cut: Vec<TypeId>,
    /// Each type that writes an ambiguous supertype, with its candidates.
    maybe_below: Vec<(TypeId, Vec<TypeId>)>,
}

impl Unlisted {
    fn of(index: &WorkspaceIndex, declarations: &Declarations) -> Self {
        let mut unlisted = Self {
            cut: Vec::new(),
            maybe_below: Vec::new(),
        };
        for &id in index.type_ids.values() {
            let item = declarations.item(id);
            // A trigger's supertype is its object, which it does not extend.
            if item.kind == TypeKind::Trigger {
                continue;
            }
            if item.incomplete_superclass || item.incomplete_interfaces {
                unlisted.cut.push(id);
            }
            for super_type in &item.super_types {
                let candidates = declarations.resolve(&super_type.written, declarations.file(id));
                if candidates.len() > 1 {
                    let candidates = candidates.into_iter().map(|(candidate, _)| candidate);
                    unlisted.maybe_below.push((id, candidates.collect()));
                }
            }
        }
        unlisted
    }

    /// Whether a type outside `known` may be below one of `known`, which
    /// holds a type and every type known to be below it: it writes a
    /// supertype that may mean one of them, or it can see one of them and
    /// has a cut list that may yet name it, an `extends` clause for a
    /// class, a list of interfaces for an interface.
    fn may_be_below(
        &self,
        index: &WorkspaceIndex,
        declarations: &Declarations,
        known: &HashSet<TypeId>,
    ) -> bool {
        let maybe_named = self.maybe_below.iter().any(|(id, candidates)| {
            !known.contains(id) && candidates.iter().any(|candidate| known.contains(candidate))
        });
        maybe_named
            || self
                .cut
                .iter()
                .filter(|id| !known.contains(id))
                .any(|&cut| {
                    let item = declarations.item(cut);
                    let from = index.owner_of(declarations.file(cut));
                    known.iter().any(|&target| {
                        let may_name = match declarations.item(target).kind {
                            TypeKind::Class => item.incomplete_superclass,
                            TypeKind::Interface => item.incomplete_interfaces,
                            TypeKind::Enum | TypeKind::Trigger => false,
                        };
                        may_name && declarations.visibility(from, target).is_some()
                    })
                })
    }
}

#[cfg(test)]
mod tests;
