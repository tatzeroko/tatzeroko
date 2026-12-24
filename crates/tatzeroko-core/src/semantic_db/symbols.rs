//! Workspace symbols: the declarations of every indexed Apex file whose
//! simple name matches a query, and a symbol looked up again by its key.
//!
//! The answer reads the index only, never a text, and claims syntax only:
//! every symbol is a declaration the files make. Every project of the layout
//! is listed, each symbol with the project, namespace and package directory
//! its file belongs to: a query is asked from no file, so no project
//! boundary applies, and [`super::WorkspaceLayout::cross_project_apex`],
//! which decides what names resolve to, changes nothing here. A path is
//! indexed once and belongs to its innermost project and package directory,
//! so nested projects and overlapping package directories list each
//! declaration once. Org schemas never reach the index,
//! so they are never listed. Offsets are UTF-16 code units.

use std::collections::BinaryHeap;

use serde::{Deserialize, Serialize};

use super::outline::SymbolKind;
use super::{MemberItem, MemberKind, TypeId, TypeKey, TypeKind, WorkspaceIndex};

/// What identifies a symbol across requests: its type by file and path of
/// lower-case names, and a member by kind, lower-case name and ordinal among
/// those of that kind and name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolKey {
    /// The declaring file's normalized path.
    pub file: String,
    /// Lower-case type names, the outermost first.
    pub path: Vec<String>,
    /// The member, for a member's symbol.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<MemberSymbolKey>,
}

/// A member's part of a [`SymbolKey`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberSymbolKey {
    /// What the member is.
    pub kind: MemberKind,
    /// Lower-case name.
    pub name: String,
    /// Zero-based among the type's members of this kind and name, in source
    /// order: an overload inserted before moves it.
    pub ordinal: u32,
    /// Parameter types as written, for methods and constructors, so that a
    /// moved ordinal is noticed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<String>>,
}

/// One declaration of the workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbol {
    /// Its identity, to look it up again.
    pub key: SymbolKey,
    /// What it declares; a trigger is `trigger`.
    pub kind: SymbolKind,
    /// Its name as written.
    pub name: String,
    /// The names as written of the types around it, the outermost first,
    /// joined by `.`: the declaring type for a member, the enclosing types
    /// for an inner type. Absent for a top-level type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// The root of the project its file belongs to; absent outside every
    /// project.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The project's namespace; empty for none and outside every project.
    pub namespace: String,
    /// The root of the package directory its file belongs to; absent outside
    /// every package directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_directory: Option<String>,
    /// The declaring file's normalized path.
    pub file: String,
    /// Offset of the name in the text indexed for `file`.
    pub name_offset: u32,
}

/// The symbols matching a query.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct WorkspaceSymbols {
    /// Best first: see [`WorkspaceIndex::workspace_symbols`].
    pub items: Vec<WorkspaceSymbol>,
    /// False when the limit left matching symbols out.
    pub complete: bool,
}

/// How well a name matches a query, best first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Rank {
    /// The whole name, case ignored.
    Exact,
    /// The start of the name.
    Prefix,
    /// Runs of the name that each start a word: `AccSer`, `as` for
    /// `AccountService`.
    WordStarts,
    /// Characters of the name in order.
    Subsequence,
}

/// A matching declaration while the best are chosen: the type, and the
/// member's index in it for a member.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Candidate {
    rank: Rank,
    /// Position of its project's root among the roots in order; files
    /// outside every project come last.
    project: usize,
    /// Position in key order, each type before its members in source order.
    order: usize,
    owner: TypeId,
    member: Option<usize>,
}

impl WorkspaceIndex {
    /// The declarations whose simple name matches `query`, at most `limit`.
    ///
    /// A name matches when the query's characters, case ignored and white
    /// space dropped, occur in it in order. Exact names come first, then
    /// prefixes, then names whose matched runs each start a word, then any
    /// other. Equal ranks are ordered by project root, then by type key
    /// (file, then type path), each type before its members in source order.
    /// An empty query matches every declaration. The order depends on the
    /// declarations alone, never on the order of edits.
    #[must_use]
    pub fn workspace_symbols(&self, query: &str, limit: usize) -> WorkspaceSymbols {
        let matcher = Matcher::new(query);
        let project_order = self.project_order();
        // The worst kept on top, so that a better candidate replaces it.
        let mut best: BinaryHeap<Candidate> = BinaryHeap::with_capacity(limit.min(1024) + 1);
        let mut found = 0usize;
        let mut order = 0usize;
        let mut consider = |candidate: Candidate| {
            found += 1;
            if best.len() < limit {
                best.push(candidate);
            } else if best.peek().is_some_and(|worst| candidate < *worst) {
                best.pop();
                best.push(candidate);
            }
        };

        let mut scratch = Scratch::default();
        for &owner in self.type_ids.values() {
            let Some(record) = self.record(owner) else {
                continue;
            };
            let project = record
                .owner
                .project
                .map_or(usize::MAX, |project| project_order[project]);
            let names = std::iter::once((None, &record.item.name)).chain(
                record
                    .item
                    .members
                    .iter()
                    .enumerate()
                    .map(|(index, member)| (Some(index), &member.name)),
            );
            for (member, name) in names {
                if let Some(rank) = matcher.rank(name, &mut scratch) {
                    consider(Candidate {
                        rank,
                        project,
                        order,
                        owner,
                        member,
                    });
                }
                order += 1;
            }
        }

        let items: Vec<_> = best
            .into_sorted_vec()
            .into_iter()
            .filter_map(|candidate| self.symbol(candidate.owner, candidate.member))
            .collect();
        WorkspaceSymbols {
            complete: found == items.len(),
            items,
        }
    }

    /// The symbol a key names now, with its current offset; `None` when no
    /// declaration has the key any more. When the key's ordinal now names a
    /// member of other parameter types, as after an overload was inserted
    /// before it, the one member of its kind and name with the key's
    /// parameter types is meant; with none or several, `None`. Parameter
    /// types compare without ASCII case, as Apex compares type names. Members
    /// of the same signature, which Apex rejects, are told apart only by
    /// their ordinal.
    #[must_use]
    pub fn workspace_symbol(&self, key: &SymbolKey) -> Option<WorkspaceSymbol> {
        let (owner, member) = self.declaration_of(key)?;
        self.symbol(owner, member)
    }

    /// The type a key names, and the index of the member it names in that
    /// type for a member's key: see [`Self::workspace_symbol`].
    pub(super) fn declaration_of(&self, key: &SymbolKey) -> Option<(TypeId, Option<usize>)> {
        let type_key = TypeKey::new(super::normalize_path(&key.file), key.path.clone());
        let owner = *self.type_ids.get(&type_key)?;
        let Some(wanted) = &key.member else {
            return Some((owner, None));
        };
        let members = &self.record(owner)?.item.members;
        let same_name = || {
            members.iter().enumerate().filter(|(_, member)| {
                member.key.kind == wanted.kind && member.key.name == wanted.name
            })
        };
        let has_parameters = |member: &MemberItem| {
            same_parameters(parameters(member).as_deref(), wanted.parameters.as_deref())
        };
        let at_ordinal = same_name()
            .find(|(_, member)| member.key.ordinal == wanted.ordinal)
            .filter(|(_, member)| has_parameters(member));
        if let Some((index, _)) = at_ordinal {
            return Some((owner, Some(index)));
        }
        let mut fitting = same_name().filter(|(_, member)| has_parameters(member));
        let (index, _) = fitting.next()?;
        if fitting.next().is_some() {
            return None;
        }
        Some((owner, Some(index)))
    }

    /// For each project of the layout, the position of its root among the
    /// roots in order; equal roots keep the layout's order.
    fn project_order(&self) -> Vec<usize> {
        let projects = &self.layout.projects;
        let mut by_root: Vec<usize> = (0..projects.len()).collect();
        by_root.sort_by(|&left, &right| projects[left].root.cmp(&projects[right].root));
        let mut order = vec![0; projects.len()];
        for (position, project) in by_root.into_iter().enumerate() {
            order[project] = position;
        }
        order
    }

    /// The symbol of a type, or of one of its members. `None` only if the
    /// index lacks the declaration's offset, which lowering always records.
    pub(super) fn symbol(&self, owner: TypeId, member: Option<usize>) -> Option<WorkspaceSymbol> {
        let record = self.record(owner)?;
        let item = &record.item;
        let positions = &self.files.get(&record.file)?.positions;
        let path = &item.key.qualified_name;
        // The written names of the enclosing types, then of the type itself.
        let mut around: Vec<&str> = (1..path.len())
            .map(|depth| self.written_name(&item.key.file, &path[..depth]))
            .collect::<Option<_>>()?;

        let (key, kind, name, name_offset) = match member {
            None => (
                SymbolKey {
                    file: item.key.file.clone(),
                    path: path.clone(),
                    member: None,
                },
                type_symbol_kind(item.kind),
                &item.name,
                *positions.types.get(&item.key)?,
            ),
            Some(index) => {
                let member = item.members.get(index)?;
                around.push(&item.name);
                (
                    SymbolKey {
                        file: item.key.file.clone(),
                        path: path.clone(),
                        member: Some(MemberSymbolKey {
                            kind: member.key.kind,
                            name: member.key.name.clone(),
                            ordinal: member.key.ordinal,
                            parameters: parameters(member),
                        }),
                    },
                    member_symbol_kind(member.key.kind),
                    &member.name,
                    positions.members.get(&member.key)?.offset,
                )
            }
        };

        let project = record
            .owner
            .project
            .map(|project| &self.layout.projects[project]);
        Some(WorkspaceSymbol {
            key,
            kind,
            name: name.clone(),
            container: (!around.is_empty()).then(|| around.join(".")),
            project: project.map(|project| project.root.clone()),
            namespace: project.map_or_default(|project| project.namespace.clone()),
            package_directory: record
                .owner
                .unit
                .map(|(project, unit)| self.layout.projects[project].units[unit].root.clone()),
            file: item.key.file.clone(),
            name_offset,
        })
    }

    /// The name as written of the type a file declares at a path.
    fn written_name(&self, file: &str, path: &[String]) -> Option<&str> {
        let key = TypeKey::new(file, path.to_vec());
        Some(&self.record(*self.type_ids.get(&key)?)?.item.name)
    }
}

/// Whether two lists of written parameter types name the same types, ASCII
/// case aside.
fn same_parameters(left: Option<&[String]>, right: Option<&[String]>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| left.eq_ignore_ascii_case(right))
        }
        _ => false,
    }
}

/// The parameter types as written of a method or constructor.
fn parameters(member: &MemberItem) -> Option<Vec<String>> {
    matches!(
        member.key.kind,
        MemberKind::Method | MemberKind::Constructor
    )
    .then(|| {
        member
            .params
            .iter()
            .map(|(_, ty)| ty.written.clone())
            .collect()
    })
}

fn type_symbol_kind(kind: TypeKind) -> SymbolKind {
    match kind {
        TypeKind::Class => SymbolKind::Class,
        TypeKind::Interface => SymbolKind::Interface,
        TypeKind::Enum => SymbolKind::Enum,
        TypeKind::Trigger => SymbolKind::Trigger,
    }
}

fn member_symbol_kind(kind: MemberKind) -> SymbolKind {
    match kind {
        MemberKind::Method => SymbolKind::Method,
        MemberKind::Constructor => SymbolKind::Constructor,
        MemberKind::Field => SymbolKind::Field,
        MemberKind::Property => SymbolKind::Property,
        MemberKind::EnumValue => SymbolKind::EnumValue,
    }
}

/// A query, folded once for every name it is matched against.
struct Matcher {
    /// The query's characters with ASCII letters in lower case and white
    /// space dropped; other letters keep their case.
    query: Vec<char>,
}

/// Buffers that matching reuses from one name to the next.
#[derive(Default)]
struct Scratch {
    name: Vec<char>,
    starts: Vec<bool>,
    previous: Vec<bool>,
    current: Vec<bool>,
}

impl Matcher {
    fn new(query: &str) -> Self {
        Self {
            query: query
                .chars()
                .filter(|c| !c.is_whitespace())
                .map(|c| c.to_ascii_lowercase())
                .collect(),
        }
    }

    /// How well a name matches; `None` when it does not. Every name matches
    /// the empty query, all alike.
    fn rank(&self, name: &str, scratch: &mut Scratch) -> Option<Rank> {
        let query = self.query.as_slice();
        let folded = || name.chars().map(|c| c.to_ascii_lowercase());
        let mut rest = folded();
        if query.iter().all(|&wanted| rest.next() == Some(wanted)) {
            return Some(if rest.next().is_none() {
                Rank::Exact
            } else {
                Rank::Prefix
            });
        }
        let mut rest = folded();
        if !query.iter().all(|&wanted| rest.any(|c| c == wanted)) {
            return None;
        }
        Some(if matches_word_starts(query, name, scratch) {
            Rank::WordStarts
        } else {
            Rank::Subsequence
        })
    }
}

/// Whether the query is the name's characters in runs that each start at a
/// word start. `query` is folded; the name is folded here.
///
/// `previous[p]` says whether the query up to its last character matched
/// can end at `p`, one query character at a time: a character continues the
/// run of the one before, or starts a word after it.
fn matches_word_starts(query: &[char], name: &str, scratch: &mut Scratch) -> bool {
    let Scratch {
        name: chars,
        starts: is_start,
        previous,
        current,
    } = scratch;
    chars.clear();
    chars.extend(name.chars());
    let length = chars.len();
    is_start.clear();
    is_start.extend((0..length).map(|at| is_word_start(chars, at)));
    let equals = |at: usize, wanted: char| chars[at].to_ascii_lowercase() == wanted;

    previous.clear();
    previous.extend((0..length).map(|at| is_start[at] && equals(at, query[0])));
    for &wanted in &query[1..] {
        current.clear();
        let mut has_earlier = false;
        for at in 0..length {
            let continues = at > 0 && previous[at - 1];
            current.push(equals(at, wanted) && (continues || (is_start[at] && has_earlier)));
            has_earlier |= previous[at];
        }
        std::mem::swap(previous, current);
    }
    previous.iter().any(|&ends| ends)
}

/// Whether a word starts at a character of a name: the first, one after
/// `_`, a capital after a small letter or digit, the last capital of a run
/// before a small letter (`R` in `HTTPRequest`), or the first digit of a
/// number.
fn is_word_start(name: &[char], at: usize) -> bool {
    let Some(before) = at.checked_sub(1).map(|before| name[before]) else {
        return true;
    };
    let here = name[at];
    if here == '_' {
        return false;
    }
    before == '_'
        || (here.is_ascii_uppercase() && (before.is_ascii_lowercase() || before.is_ascii_digit()))
        || (here.is_ascii_uppercase()
            && before.is_ascii_uppercase()
            && name.get(at + 1).is_some_and(char::is_ascii_lowercase))
        || (here.is_ascii_digit() && !before.is_ascii_digit())
}

#[cfg(test)]
mod tests;
