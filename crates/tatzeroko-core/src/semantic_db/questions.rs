//! What an editor asks about names in Apex: what one stands for, where a
//! declaration is used, and which declarations a call may reach.
//!
//! Every question takes the file's text, which must be the one last indexed
//! for the file, and offsets in UTF-16 code units. Answers name declarations
//! by file and offset. What Salesforce metadata declares is named by object
//! and field, for the host to place.

use std::cell::OnceCell;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::callers::Window;
use super::declarations::{Declarations, MemberRef, has, is_overridable, platform_name};
use super::hierarchy::runs_below;
use super::labels::{LabelUse, LabelUses, label_use_at, label_uses_in};
use super::resolver::{Reference, Resolver};
use super::schema::{Schema, SchemaView};
use super::source::{Lexed, Source};
use super::{MemberKind, TypeId, WorkspaceIndex, normalize_path};
use crate::facts::{self, Facts};
use crate::positions::soql::{SoqlPlace, has_select_before, soql_place};
use crate::syntax::{Document, Tree};

/// A type or member of the workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Declared {
    /// Normalized path of the declaring file.
    pub file: String,
    /// UTF-16 offset of the name.
    pub offset: u32,
    /// The name as declared.
    pub name: String,
    /// The declaring type's name, for a member; the enclosing type's, for an
    /// inner type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// Whether the declaration, or its declaring type, is an inner type.
    pub is_inner: bool,
    /// What a member is; `None` for a type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member: Option<DeclaredMember>,
}

/// What a question about a member's uses needs beyond its place.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredMember {
    /// Declaration category.
    pub kind: MemberKind,
    /// Annotation names as written.
    pub annotations: Vec<String>,
}

/// What a name in Apex stands for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ApexName {
    /// A type or member of the workspace.
    Declared(Declared),
    /// A field of an SObject, or a child relationship written as one.
    Field {
        /// The object, as code in `file` names it.
        object: String,
        /// Where the object is named from.
        file: String,
        /// The field as written.
        field: String,
    },
    /// An SObject that a query reads.
    Object {
        /// Its name as written.
        name: String,
    },
    /// A child relationship that a subquery reads.
    Relationship {
        /// The parent object as written.
        parent: String,
        /// The relationship as written.
        relationship: String,
    },
}

/// What the name at one place stands for.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamesAt {
    /// Several when the name is ambiguous; empty when it is unresolved.
    pub names: Vec<ApexName>,
    /// Whether the place is in an inline query, outside its binds.
    pub is_soql: bool,
    /// The custom label named there, when nothing else is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<LabelUse>,
}

/// One place that spells a name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Occurrence {
    /// UTF-16 offset of the name.
    pub offset: u32,
    /// What it stands for there.
    pub names: Vec<ApexName>,
    /// The constructors a `new T(`, `this(` or `super(` here may run. Empty
    /// for any other place, and when looking for uses of a type.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub constructors: Vec<ApexName>,
    /// When it stands for nothing known, its receiver's type as the platform
    /// names it, in lower case.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receiver: Option<String>,
    /// Whether it could still be a declaration of that name.
    pub is_undecided: bool,
    /// Whether its only candidate is a method whose parameter list is
    /// unfinished: listed in `names`, but not decided by the files.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_incomplete: bool,
    /// Whether it is in a query, after a step the schema does not lead
    /// through, so that the files do not decide what it stands for. `names`
    /// holds what the Apex rules read there.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_unfollowed: bool,
}

/// How a use of another declaration reaches the one asked about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Relation {
    /// A call through a supertype, which may run the declaration.
    MayDispatch,
    /// A use of a declaration that overrides it.
    Override,
}

/// A declaration related to another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Related {
    /// Normalized path of the declaring file.
    pub file: String,
    /// UTF-16 offset of the name.
    pub offset: u32,
    /// How its uses reach the declaration asked about.
    pub relation: Relation,
}

/// Declarations whose calls can reach some others, or the reverse.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relations {
    /// Each related declaration.
    pub related: Vec<Related>,
    /// Platform types, in lower case, through which they may be called.
    pub platform_types: Vec<String>,
    /// False when a type outside the workspace may declare them too.
    pub is_complete: bool,
}

/// The text of the file a question is about. One an editor has open comes
/// with its syntax tree, its tokens and its facts, which are then not read
/// again.
#[derive(Clone, Copy)]
pub struct QuestionText<'t> {
    text: &'t str,
    kept: Option<Kept<'t>>,
}

/// What the store keeps of an open document, all read from its one text.
/// Its tokens are read on first use, by a question that resolves names,
/// and kept until the document changes.
#[derive(Clone, Copy)]
struct Kept<'t> {
    document: &'t Document,
    lexed: &'t OnceLock<Lexed>,
    facts: &'t Facts,
}

impl<'t> From<&'t str> for QuestionText<'t> {
    fn from(text: &'t str) -> Self {
        Self { text, kept: None }
    }
}

impl<'t> From<&'t String> for QuestionText<'t> {
    fn from(text: &'t String) -> Self {
        text.as_str().into()
    }
}

impl<'t> QuestionText<'t> {
    /// An open document's text. `facts` must be read from its text and tree,
    /// and `lexed`, once set, from its text.
    pub(crate) fn kept(
        document: &'t Document,
        lexed: &'t OnceLock<Lexed>,
        facts: &'t Facts,
    ) -> Self {
        Self {
            text: &document.text,
            kept: Some(Kept {
                document,
                lexed,
                facts,
            }),
        }
    }

    /// The text itself.
    pub(super) fn text(self) -> &'t str {
        self.text
    }

    pub(super) fn source(self) -> Source<'t> {
        match self.kept {
            Some(kept) => Source::read(self.text, kept.lexed.get_or_init(|| Lexed::new(self.text))),
            None => Source::new(self.text),
        }
    }

    /// The text's facts and syntax tree: those kept, or read now.
    pub(super) fn with_facts<R>(self, read: impl FnOnce(&Facts, &Tree) -> R) -> R {
        if let Some(kept) = self.kept {
            return read(kept.facts, &kept.document.tree);
        }
        let document = Document::open(self.text.to_owned());
        let facts = facts::extract_from(&document.text, &document.tree, &document.utf16);
        read(&facts, &document.tree)
    }

    /// Whether the parser reported a syntax error between two UTF-16
    /// offsets, both included, or at the end of the text when `end` is
    /// where its last token ends, as for a declaration left unclosed: there
    /// the parser may have read the text otherwise than it was meant. An
    /// open document's kept tree is read; any other text is parsed.
    pub(super) fn has_syntax_error_between(self, start: u32, end: u32) -> bool {
        let parsed;
        let document = if let Some(kept) = self.kept {
            kept.document
        } else {
            parsed = Document::open(self.text.to_owned());
            &parsed
        };
        document
            .tree
            .has_error_between(document.utf16.to_byte(start), document.utf16.to_byte(end))
    }

    /// The text parsed, and the byte offset of a UTF-16 offset in it; `None`
    /// past its end.
    pub(super) fn with_document<R>(
        self,
        offset: u32,
        read: impl FnOnce(&Document, u32) -> R,
    ) -> Option<R> {
        let parsed;
        let document = if let Some(kept) = self.kept {
            kept.document
        } else {
            parsed = Document::open(self.text.to_owned());
            &parsed
        };
        (offset <= document.utf16.len_utf16())
            .then(|| read(document, document.utf16.to_byte(offset)))
    }
}

/// Runs a question with a resolver for one file's text.
pub(super) fn with_resolver<R>(
    index: &WorkspaceIndex,
    schema: &dyn Schema,
    file: &str,
    text: QuestionText,
    question: impl FnOnce(&Resolver, &SchemaView) -> R,
) -> R {
    let declarations = Declarations::new(index);
    let schema = SchemaView::new(index, schema);
    let file = normalize_path(file);
    question(&Resolver::new(&declarations, &schema, &file, text), &schema)
}

/// A window of the places in a file that spell a name.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct OccurrencesWindow {
    /// In text order.
    pub occurrences: Vec<Occurrence>,
    /// Where the next window starts; absent after the last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<u32>,
}

/// A page of the files that mention an identifier, in path order.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesPage {
    /// In path order.
    pub files: Vec<String>,
    /// More files follow the last one.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub has_more: bool,
}

/// What a search for a name is after, which decides the places worth reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sought {
    /// A field, property or other member.
    Member,
    /// A type.
    Type,
    /// A method or constructor: only calls use one, so a query's own words
    /// are not read.
    Call,
}

impl From<bool> for Sought {
    /// Whether uses of a type are looked for.
    fn from(is_type: bool) -> Self {
        if is_type { Self::Type } else { Self::Member }
    }
}

impl WorkspaceIndex {
    /// What the name at an offset stands for.
    #[must_use]
    pub fn names_at<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        offset: u32,
    ) -> NamesAt {
        let text = text.into();
        with_resolver(self, schema, file, text, |resolver, schema| {
            if let Some(place) = query_place(text, offset) {
                return NamesAt {
                    names: name_in_query(schema, resolver.file, place)
                        .ok()
                        .flatten()
                        .into_iter()
                        .collect(),
                    is_soql: true,
                    label: None,
                };
            }
            let names = apex_names(resolver, resolver.at(offset).references);
            // `Label` is the platform's unless the workspace declares one.
            let label = (names.is_empty() && reads_labels(resolver))
                .then(|| label_use_at(&resolver.source, offset))
                .flatten();
            NamesAt {
                names,
                is_soql: false,
                label,
            }
        })
    }

    /// Every place in a file that spells a name, with what it stands for
    /// there. `sought` says what is looked for; places that cannot be a use
    /// of it may be left out. `None` when
    /// `text` is not the text last indexed for the file, such as a file read
    /// from disk after it changed and before it is indexed again: its
    /// declarations' offsets would be read against another text.
    #[must_use]
    pub fn occurrences<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        name: &str,
        sought: impl Into<Sought>,
    ) -> Option<Vec<Occurrence>> {
        self.occurrences_in_window(schema, file, text, name, sought, None)
            .map(|found| found.occurrences)
    }

    /// [`Self::occurrences`] over a window of the places that spell the
    /// name, or over all of them without one. The windows of a file, each
    /// from the `next` the one before answered, list together what one
    /// question without a window lists.
    #[must_use]
    pub fn occurrences_in_window<'t>(
        &self,
        schema: &dyn Schema,
        file: &str,
        text: impl Into<QuestionText<'t>>,
        name: &str,
        sought: impl Into<Sought>,
        window: Option<Window>,
    ) -> Option<OccurrencesWindow> {
        let text = text.into();
        if !self.holds_text(file, text.text) {
            return None;
        }
        let sought = sought.into();
        let is_type = sought == Sought::Type;
        Some(with_resolver(
            self,
            schema,
            file,
            text,
            |resolver, schema| {
                // Parsed only for a name a query may hold: the query alone
                // where it can be, as a file may be searched in many windows.
                let parsed = OnceCell::new();
                let mut last_query: Option<(u32, Document)> = None;
                let mut query_name = |token: isize| {
                    if !resolver.source.may_be_soql(token) {
                        return None;
                    }
                    let alone = match text.kept {
                        Some(_) => None,
                        None => resolver.source.closed_query_at(token),
                    };
                    let (document, start) = match alone {
                        Some((start, query)) => {
                            // Places come in text order, so one query is enough.
                            if last_query.as_ref().is_none_or(|(at, _)| *at != start) {
                                last_query = Some((start, Document::open(query.to_owned())));
                            }
                            (&last_query.as_ref()?.1, start)
                        }
                        None => match text.kept {
                            Some(kept) => (kept.document, 0),
                            None => (
                                parsed.get_or_init(|| Document::open(text.text.to_owned())),
                                0,
                            ),
                        },
                    };
                    // Just inside the name, where its place is not in doubt.
                    let offset = document
                        .utf16
                        .to_byte(resolver.source.start(token) - start + 1);
                    let place = soql_place(document, offset)?;
                    Some(name_in_query(schema, resolver.file, place))
                };
                let tokens: Vec<isize> = resolver
                    .occurrences(name)
                    // Left out before anything is read: reading a query parses
                    // it and asks the schema.
                    .filter(|&token| {
                        sought != Sought::Call || !resolver.source.is_soql_outside_binds(token)
                    })
                    .collect();
                let (from, to) =
                    window.map_or((0, tokens.len()), |window| window.range(tokens.len()));
                let occurrences = tokens[from..to]
                    .iter()
                    .map(|&token| {
                        // A query's words mean what they do to go-to-definition.
                        // Past a relationship the schema does not describe, the
                        // Apex rules still read `Object.Field`, undecided.
                        let found = query_name(token);
                        if let Some(Ok(name)) = found {
                            return Occurrence {
                                offset: resolver.source.start(token),
                                names: name.into_iter().collect(),
                                constructors: Vec::new(),
                                receiver: None,
                                is_undecided: false,
                                is_incomplete: false,
                                is_unfollowed: false,
                            };
                        }
                        resolved_occurrence(resolver, token, is_type, found.is_some())
                    })
                    .collect();
                let next = (window.is_some() && to < tokens.len())
                    .then(|| u32::try_from(to).ok())
                    .flatten();
                OccurrencesWindow { occurrences, next }
            },
        ))
    }

    /// The custom labels a file's text reads; none where the workspace
    /// declares a type named `Label`. `None` when `text` is not the text last
    /// indexed for the file, as for [`Self::occurrences`].
    #[must_use]
    pub fn label_uses<'t>(
        &self,
        file: &str,
        text: impl Into<QuestionText<'t>>,
    ) -> Option<LabelUses> {
        let text = text.into();
        if !self.holds_text(file, text.text) {
            return None;
        }
        Some(with_resolver(
            self,
            &super::schema::NoSchema,
            file,
            text,
            |resolver, _| {
                if reads_labels(resolver) {
                    label_uses_in(&resolver.source)
                } else {
                    LabelUses::default()
                }
            },
        ))
    }

    /// Files that mention an identifier, in path order.
    #[must_use]
    pub fn files_mentioning(&self, identifier: &str) -> Vec<String> {
        Declarations::new(self)
            .files_mentioning(identifier)
            .into_iter()
            .map(str::to_owned)
            .collect()
    }

    /// A page of [`Self::files_mentioning`]: the first `limit` files whose
    /// paths sort after `after`. The pages from no `after`, each after the
    /// last file of the one before, until one says no more follow, list
    /// what `files_mentioning` lists.
    #[must_use]
    pub fn files_mentioning_page(
        &self,
        identifier: &str,
        after: Option<&str>,
        limit: usize,
    ) -> FilesPage {
        let (files, has_more) =
            Declarations::new(self).files_mentioning_after(identifier, after, limit);
        FilesPage {
            files: files.into_iter().map(str::to_owned).collect(),
            has_more,
        }
    }

    /// The declarations a call to any of some members may reach instead: a
    /// supertype's method may dispatch to it, a subtype's overrides it, and
    /// so does an interface's method that a class below inherits it for,
    /// or a superclass's method that a class below the interface inherits
    /// for the interface's. Members
    /// are given by file and offset; anything else there has no relations.
    #[must_use]
    pub fn relations<'t>(&self, members: impl IntoIterator<Item = (&'t str, u32)>) -> Relations {
        let declarations = Declarations::new(self);
        let mut found = Relations {
            is_complete: true,
            ..Relations::default()
        };
        for (file, offset) in members {
            let Some(member) = member_at(&declarations, &normalize_path(file), offset) else {
                continue;
            };
            let item = declarations.member(member);
            if item.key.kind == MemberKind::Method && is_overridable(item) {
                found
                    .platform_types
                    .extend(declarations.ancestors(member.owner).outside.iter().cloned());
            }
            let family = declarations.override_family(member);
            found.is_complete &= family.complete;
            for other in family.members {
                if other == member {
                    continue;
                }
                let inherits = |below, above| declarations.is_subtype(below, above) == Some(true);
                // A class below may also inherit one member for the other's
                // signature, as for an interface it implements.
                let relation = if inherits(member.owner, other.owner)
                    || runs_below(&declarations, other, member)
                {
                    Relation::MayDispatch
                } else if inherits(other.owner, member.owner)
                    || runs_below(&declarations, member, other)
                {
                    Relation::Override
                } else {
                    // A sibling that shares a base, whose calls never arrive.
                    continue;
                };
                found.related.push(Related {
                    file: declarations.file(other.owner).to_owned(),
                    offset: declarations.member_offset(other),
                    relation,
                });
            }
        }
        found.platform_types.sort_unstable();
        found.platform_types.dedup();
        found
    }

    /// The types a written name may mean from a file, best candidates only;
    /// several when it is ambiguous.
    #[must_use]
    pub fn types_named(&self, reference: &str, from_file: &str) -> Vec<Declared> {
        let declarations = Declarations::new(self);
        declarations
            .resolve(reference, &normalize_path(from_file))
            .into_iter()
            .map(|(id, _)| declared_type(&declarations, id))
            .collect()
    }

    /// Methods of a name that a type, written as from a file, has or inherits.
    #[must_use]
    pub fn methods_named(&self, owner: &str, name: &str, from_file: &str) -> Vec<Declared> {
        let declarations = Declarations::new(self);
        declarations
            .resolve(owner, &normalize_path(from_file))
            .into_iter()
            .filter(|&(id, _)| declarations.enclosing(id).is_none())
            .flat_map(|(id, _)| declarations.resolve_member(id, name))
            .filter(|&member| declarations.member(member).key.kind == MemberKind::Method)
            .map(|member| declared_member(&declarations, member))
            .collect()
    }
}

fn reads_labels(resolver: &Resolver) -> bool {
    resolver
        .declarations
        .resolve("Label", resolver.file)
        .is_empty()
}

pub(super) fn member_at(declarations: &Declarations, file: &str, offset: u32) -> Option<MemberRef> {
    declarations
        .types_in(file)
        .iter()
        .flat_map(|&id| declarations.members(id))
        .find(|&member| declarations.member_offset(member) == offset)
}

fn declared_type(declarations: &Declarations, id: TypeId) -> Declared {
    let owner = declarations.outer_name(id).map(str::to_owned);
    Declared {
        file: declarations.file(id).to_owned(),
        offset: declarations.type_offset(id),
        name: declarations.item(id).name.clone(),
        is_inner: owner.is_some(),
        owner,
        member: None,
    }
}

pub(super) fn declared_member(declarations: &Declarations, member: MemberRef) -> Declared {
    let item = declarations.member(member);
    Declared {
        file: declarations.file(member.owner).to_owned(),
        offset: declarations.member_offset(member),
        name: item.name.clone(),
        owner: Some(declarations.item(member.owner).name.clone()),
        is_inner: declarations.enclosing(member.owner).is_some(),
        member: Some(DeclaredMember {
            kind: item.key.kind,
            annotations: item
                .annotations
                .iter()
                .map(|(name, _)| name.clone())
                .collect(),
        }),
    }
}

/// What a place stands for under the Apex rules. `is_unfollowed` says a query
/// was read there but not followed, which leaves an unresolved name open.
fn resolved_occurrence(
    resolver: &Resolver,
    token: isize,
    is_type: bool,
    is_unfollowed: bool,
) -> Occurrence {
    let answer = resolver.resolve(token);
    let is_undecided =
        answer.references.is_empty() && (is_unfollowed || resolver.is_undecided(token, is_type));
    let constructors = if is_type {
        Vec::new()
    } else {
        resolver.constructors_at(token)
    };
    // One candidate that is unfinished is not decided either.
    let is_unfinished = |member: &MemberRef| resolver.declarations.member(*member).incomplete;
    let is_incomplete = matches!(
        answer.references.as_slice(),
        [Reference::Member(member)] if is_unfinished(member)
    ) || matches!(
        constructors.as_slice(),
        [member] if is_unfinished(member)
    );
    Occurrence {
        offset: resolver.source.start(token),
        names: apex_names(resolver, answer.references),
        constructors: apex_names(
            resolver,
            constructors.into_iter().map(Reference::Member).collect(),
        ),
        receiver: answer
            .receiver
            .map(|receiver| platform_name(&receiver.written)),
        is_undecided,
        is_incomplete,
        is_unfollowed,
    }
}

fn apex_names(resolver: &Resolver, references: Vec<Reference>) -> Vec<ApexName> {
    references
        .into_iter()
        .filter_map(|reference| match reference {
            Reference::Type(id) => {
                Some(ApexName::Declared(declared_type(resolver.declarations, id)))
            }
            Reference::Member(member) => Some(ApexName::Declared(declared_member(
                resolver.declarations,
                member,
            ))),
            Reference::Field { object, name } => Some(ApexName::Field {
                object: object.written,
                file: object.file.to_owned(),
                field: name,
            }),
            // Editors' own answers cover variables.
            Reference::Variable => None,
        })
        .collect()
}

/// The place in an inline query at an offset. The text is parsed only when a
/// query may hold the offset: a `select` word starts at or before it, as
/// [`soql_place`] requires of a query, or the text may hold a search.
pub(super) fn query_place(text: QuestionText, offset: u32) -> Option<SoqlPlace> {
    if text.kept.is_none()
        && !has_select_before(text.text, byte_bound(text.text, offset))
        && !may_search(text.text)
    {
        return None;
    }
    text.with_document(offset, soql_place).flatten()
}

/// Whether a text may hold a SOSL search: a `[` whose first word is `find`.
fn may_search(text: &str) -> bool {
    text.split('[').skip(1).any(|after| {
        after
            .trim_start()
            .get(..4)
            .is_some_and(|word| word.eq_ignore_ascii_case("find"))
    })
}

/// The byte offset of a UTF-16 offset, or of the end of the character it is
/// inside: never before the byte offset [`soql_place`] is given.
fn byte_bound(text: &str, offset: u32) -> u32 {
    let mut units = 0;
    for (byte, character) in text.char_indices() {
        if units >= offset {
            return byte as u32;
        }
        units += character.len_utf16() as u32;
    }
    text.len() as u32
}

/// A relationship step of a query that the schema does not lead through,
/// so that what the names after it stand for is not decided.
struct UnknownPath;

/// What a place in a query names, or `None` when the schema has no such
/// name there.
fn name_in_query(
    schema: &SchemaView,
    file: &str,
    place: SoqlPlace,
) -> Result<Option<ApexName>, UnknownPath> {
    let name = match place {
        SoqlPlace::Other => return Ok(None),
        SoqlPlace::Object { object } => ApexName::Object { name: object },
        SoqlPlace::Relationship {
            parent,
            relationship,
        } => ApexName::Relationship {
            parent,
            relationship,
        },
        SoqlPlace::Field {
            object,
            path,
            segment,
            parent,
        } => {
            // In a subquery, the path starts from the relationship's object.
            let mut current = match parent {
                Some(parent) => schema
                    .host
                    .child_relationship(&parent, &object, file)
                    .ok_or(UnknownPath)?,
                None => object,
            };
            let Some((last, steps)) = path
                .get(..=segment as usize)
                .and_then(<[String]>::split_last)
            else {
                return Ok(None);
            };
            for step in steps {
                let view = schema.object(&current, file).ok_or(UnknownPath)?;
                let field = view.field(step).ok_or(UnknownPath)?;
                current.clone_from(&schema.target(field, file).ok_or(UnknownPath)?.name);
            }
            if schema
                .object(&current, file)
                .is_none_or(|view| view.field(last).is_none())
            {
                return Ok(None);
            }
            ApexName::Field {
                object: current,
                file: file.to_owned(),
                field: last.clone(),
            }
        }
    };
    Ok(Some(name))
}

/// Whether a member is reached through its type: static ones and enum values.
pub(super) fn is_static(declarations: &Declarations, member: MemberRef) -> bool {
    let item = declarations.member(member);
    item.key.kind == MemberKind::EnumValue || has(&item.modifiers, "static")
}
