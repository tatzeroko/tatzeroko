//! Incoming calls: the calls of one method or constructor in one file, each
//! with the declaration whose code makes it and how far the files decide
//! that it reaches the callee.
//!
//! A host asks one file at a time, so that a search over many files can stop
//! between them, and passes the callee's override family, which `relations`
//! answers once, to every file. A call that resolves to the callee alone is
//! confirmed. A call that resolves to a declaration the callee overrides or
//! implements, on a receiver whose type may hold the callee's class, may
//! dispatch to it: possible, through that declaration. A call that may mean
//! the callee or another is ambiguous, and one whose only candidate is the
//! unfinished callee is incomplete. A call of an override of the callee is
//! not a call of the callee and is left out. Offsets are UTF-16 code units.

use serde::Serialize;

use super::declarations::{Declarations, MemberRef};
use super::items::Item;
use super::questions::{QuestionText, Related, Relation, member_at, with_resolver};
use super::resolver::{Reference, Resolver};
use super::schema::Schema;
use super::{MemberKind, SymbolKey, TypeId, WorkspaceIndex, normalize_path};
use crate::semantic::Span;

/// How far the files decide that a call reaches the callee.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CallerClass {
    /// The call resolves to the callee.
    Confirmed,
    /// The call may dispatch to the callee at run time, through `via`.
    Possible,
    /// The call may mean the callee or another declaration.
    Ambiguous,
    /// The files do not yet say: see [`Unsettled`].
    Incomplete,
}

/// Why a call is incomplete.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Unsettled {
    /// The callee is the call's only candidate, and its parameter list is
    /// unfinished.
    Unfinished,
    /// The parser reported a syntax error in the type around the call, so
    /// the declaration it is attributed to may not be the one that makes it.
    Unreadable,
}

/// What a possible call goes through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Via {
    /// A declaration of the workspace that the callee overrides or
    /// implements.
    Declared(Box<Item>),
    /// A member of a platform type the callee's class extends or implements,
    /// as written at the call: the receiver's type and the member's name.
    Platform(String),
}

/// One call of the callee.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CallerSite {
    /// Offset of the called name.
    pub offset: u32,
    /// How far the files decide it.
    pub class: CallerClass,
    /// For a possible call, what it resolves to statically.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<Via>,
    /// For an incomplete call, why.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Unsettled>,
    /// The declaration whose code makes the call: the innermost member whose
    /// range holds it, or else the innermost type, for initializer blocks
    /// and a trigger's body.
    pub caller: Item,
}

/// The calls of a callee in one file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct IncomingCalls {
    /// In text order.
    pub sites: Vec<CallerSite>,
}

impl WorkspaceIndex {
    /// The calls of the method or constructor a key names in one file, read
    /// from `text`. `family` is what `relations` answered for the callee;
    /// its `MayDispatch` members are those a call may reach the callee
    /// through, and `platform_types` the platform types, as `relations`
    /// spells them, that it may be called through. Nothing is listed for a
    /// key of another declaration. `None` when no declaration has the key,
    /// or when `text` is not the text last indexed for `file`, whose
    /// declarations' offsets would be read against another text.
    #[must_use]
    pub fn incoming_calls_in<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        callee: &SymbolKey,
        family: &[Related],
        platform_types: &[String],
    ) -> Option<IncomingCalls> {
        let text = text.into();
        let (owner, member) = self.declaration_of(callee)?;
        if !self.holds_text(file, text.text()) {
            return None;
        }
        let Some(index) = member else {
            return Some(IncomingCalls::default());
        };
        let callee = MemberRef { owner, index };
        Some(with_resolver(self, schema, file, text, |resolver, _| {
            let declarations = resolver.declarations;
            let item = declarations.member(callee);
            if !matches!(item.key.kind, MemberKind::Method | MemberKind::Constructor) {
                return IncomingCalls::default();
            }
            let dispatchers: Vec<MemberRef> = family
                .iter()
                .filter(|related| related.relation == Relation::MayDispatch)
                .filter_map(|related| {
                    member_at(declarations, &normalize_path(&related.file), related.offset)
                })
                .collect();
            let search = Search {
                index: self,
                resolver,
                callee,
                is_constructor: item.key.kind == MemberKind::Constructor,
                dispatchers,
                platform_types,
                callers: Callers::of(self, declarations, resolver.file),
            };
            IncomingCalls {
                sites: resolver
                    .occurrences(&item.name)
                    .filter_map(|token| search.site(token))
                    .collect(),
            }
        }))
    }
}

/// One file's search for the calls of a callee.
struct Search<'i, 'r, 'a, 'p> {
    index: &'i WorkspaceIndex,
    resolver: &'r Resolver<'a>,
    callee: MemberRef,
    is_constructor: bool,
    /// Declarations a call may reach the callee through.
    dispatchers: Vec<MemberRef>,
    platform_types: &'p [String],
    callers: Callers,
}

impl Search<'_, '_, '_, '_> {
    /// The call whose called name is a token, if it may reach the callee.
    fn site(&self, token: isize) -> Option<CallerSite> {
        let resolver = self.resolver;
        let source = &resolver.source;
        if !resolver.is_call_site(token) {
            return None;
        }
        let is_constructed = source.is_word(source.chain_start(token) - 1, "new");
        if is_constructed != self.is_constructor {
            return None;
        }
        let (class, via) = if is_constructed {
            let (_, constructors) = resolver.constructors_called(token)?;
            self.classify(&constructors)?
        } else {
            self.classify_call(token)?
        };
        let offset = source.start(token);
        let (caller, is_unreadable) = self.callers.at(self.index, offset)?;
        // Only a possible call goes through `via`: an unreadable one may
        // not even be the caller's.
        let (class, via, reason) = if is_unreadable {
            (CallerClass::Incomplete, None, Some(Unsettled::Unreadable))
        } else if class == CallerClass::Incomplete {
            (class, via, Some(Unsettled::Unfinished))
        } else {
            (class, via, None)
        };
        Some(CallerSite {
            offset,
            class,
            via,
            reason,
            caller,
        })
    }

    /// A method call: by what it resolves to, or by a platform receiver.
    fn classify_call(&self, token: isize) -> Option<(CallerClass, Option<Via>)> {
        let resolver = self.resolver;
        let found = resolver.resolve(token);
        let targets: Vec<MemberRef> = found
            .references
            .iter()
            .filter_map(|reference| match reference {
                Reference::Member(member) => Some(*member),
                _ => None,
            })
            .collect();
        if let Some(classified) = self.classify(&targets) {
            return Some(classified);
        }
        if let &[target] = targets.as_slice() {
            return self.through_dispatcher(token, target);
        }
        if !targets.is_empty() {
            return None;
        }
        // A call of a platform type the callee's class extends or implements.
        let receiver = found.receiver?;
        let platform = super::declarations::platform_name(&receiver.written);
        self.platform_types.contains(&platform).then(|| {
            let via = format!("{}.{}", receiver.written, resolver.source.raw(token));
            (CallerClass::Possible, Some(Via::Platform(via)))
        })
    }

    /// The class of a call by its candidates, when the callee is among them.
    fn classify(&self, candidates: &[MemberRef]) -> Option<(CallerClass, Option<Via>)> {
        if !candidates.contains(&self.callee) {
            return None;
        }
        let class = match candidates {
            [_] if self.resolver.declarations.member(self.callee).incomplete => {
                CallerClass::Incomplete
            }
            [_] => CallerClass::Confirmed,
            _ => CallerClass::Ambiguous,
        };
        Some((class, None))
    }

    /// A call of a declaration the callee overrides or implements, which
    /// may dispatch to the callee: on any receiver but `super`, whose
    /// static type the callee's class may be below.
    fn through_dispatcher(
        &self,
        token: isize,
        target: MemberRef,
    ) -> Option<(CallerClass, Option<Via>)> {
        let resolver = self.resolver;
        let declarations = resolver.declarations;
        let source = &resolver.source;
        if !self.dispatchers.contains(&target) {
            return None;
        }
        let receiver = if source.is(token - 1, b'.') {
            let before = source.before_dot(token);
            if source.is_word(before, "super") && !source.is(before - 1, b'.') {
                return None;
            }
            let value = resolver.evaluate(before);
            value.and_then(|value| declarations.resolve_one(&value.of.written, value.of.file))
        } else {
            resolver
                .enclosing(source.start(token))
                .into_iter()
                .find(|&id| declarations.is_subtype(id, target.owner) == Some(true))
        };
        // A receiver of unknown type may hold anything the target is in.
        if let Some(receiver) = receiver
            && declarations.is_subtype(self.callee.owner, receiver) == Some(false)
        {
            return None;
        }
        let via = self.index.member_item(target)?;
        Some((CallerClass::Possible, Some(Via::Declared(Box::new(via)))))
    }
}

/// The declarations of one file, to attribute a call to the one whose code
/// makes it.
struct Callers {
    /// Each type with its range, its members' ranges and whether it is
    /// unreadable.
    types: Vec<(TypeId, Span, Vec<Span>, bool)>,
}

impl Callers {
    fn of(index: &WorkspaceIndex, declarations: &Declarations, file: &str) -> Self {
        let unreadable = index
            .files
            .get(file)
            .map(|state| &state.positions.unreadable);
        let types = declarations
            .types_in(file)
            .iter()
            .map(|&id| {
                let members = declarations
                    .members(id)
                    .map(|member| declarations.member_place(member).span)
                    .collect();
                let is_unreadable =
                    unreadable.is_some_and(|keys| keys.contains(&declarations.item(id).key));
                (id, declarations.type_span(id), members, is_unreadable)
            })
            .collect();
        Self { types }
    }

    /// The caller of a call at an offset, and whether a type around it is
    /// unreadable: recovery in an outer type may misplace an inner one too.
    /// `None` outside every type.
    fn at(&self, index: &WorkspaceIndex, offset: u32) -> Option<(Item, bool)> {
        let holds = |span: &Span| span.start <= offset && offset < span.end;
        let around = || self.types.iter().filter(|(_, span, _, _)| holds(span));
        let is_unreadable = around().any(|(_, _, _, is_unreadable)| *is_unreadable);
        let (id, _, members, _) = around().max_by_key(|(_, span, _, _)| span.start)?;
        let caller = match members.iter().position(holds) {
            Some(member) => index.member_item(MemberRef {
                owner: *id,
                index: member,
            }),
            None => index.type_item(*id),
        }?;
        Some((caller, is_unreadable))
    }
}

#[cfg(test)]
mod tests;
