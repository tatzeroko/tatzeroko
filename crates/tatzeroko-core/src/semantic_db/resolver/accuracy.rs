//! How much of a real workspace the resolver resolves, and where its answers
//! contradict valid code. `scripts/accuracy.mjs` scans the workspaces, runs
//! this and holds the counts to their limits.
use std::collections::BTreeMap;
use std::env;
use std::fs;

use serde::Deserialize;

use super::super::questions::with_resolver;
use super::super::{
    MemberKind, NoSchema, Schema, SchemaObject, TypeId, WorkspaceIndex, WorkspaceLayout,
};
use super::{IDENT, Reference, Resolver};

/// Members every type or exception has, which no source declares.
const BUILT_IN: &[&str] = &[
    "tostring",
    "equals",
    "hashcode",
    "clone",
    "name",
    "ordinal",
    "values",
    "valueof",
    "getmessage",
    "class",
    "this",
    "adderror",
    "gettypename",
    "getstacktracestring",
    "getcause",
    "getlinenumber",
    "setmessage",
    "initcause",
];

/// A scanned workspace, as `scripts/accuracy.mjs` writes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scanned {
    layout: WorkspaceLayout,
    /// Apex files, each with the index of the objects its project sees.
    files: BTreeMap<String, usize>,
    views: Vec<ObjectView>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectView {
    /// By name in lower case.
    objects: BTreeMap<String, SchemaObject>,
    /// By `parent.relationship` in lower case.
    child_relationships: BTreeMap<String, String>,
}

impl Schema for Scanned {
    fn object(&self, name: &str, file: &str) -> Option<SchemaObject> {
        let view = &self.views[*self.files.get(file)?];
        view.objects.get(&name.to_ascii_lowercase()).cloned()
    }

    fn child_relationship(&self, parent: &str, relationship: &str, file: &str) -> Option<String> {
        let view = &self.views[*self.files.get(file)?];
        let key = format!("{parent}.{relationship}").to_ascii_lowercase();
        view.child_relationships.get(&key).cloned()
    }

    // Resolving a name asks for one object, never for all of them.
    fn object_names(&self, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn child_relationship_names(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }
}

/// Counts names after a dot: those resolved to a member, and those whose
/// receiver is one type with every supertype known that has no such member.
/// Valid code holds none of the latter.
fn member_accesses(resolver: &Resolver) -> (usize, usize) {
    let (mut found, mut contradictions) = (0, 0);
    let source = &resolver.source;
    for token in 1..source.len().cast_signed() {
        if !source.is(token, IDENT) || !source.is(token - 1, b'.') {
            continue;
        }
        let answer = resolver.resolve(token);
        match (answer.references.first(), &answer.receiver) {
            (Some(Reference::Member(_)), _) => found += 1,
            (None, Some(receiver)) if !receiver.written.ends_with("[]") => {
                let declarations = resolver.declarations;
                let targets = declarations.resolve(&receiver.written, receiver.file);
                let is_known = matches!(targets.as_slice(), [(id, _)]
                    if declarations.ancestors(*id).is_complete());
                if is_known && !source.is_any_word(token, BUILT_IN) {
                    contradictions += 1;
                }
            }
            _ => {}
        }
    }
    (found, contradictions)
}

/// Counts bare names that spell a member of a type around them and resolve
/// to a member or a variable.
fn bare_names(resolver: &Resolver) -> usize {
    let source = &resolver.source;
    let declarations = resolver.declarations;
    let types: &[TypeId] = declarations.types_in(resolver.file);
    let is_member = |token: isize| {
        let is_called = source.is(token + 1, b'(');
        let at = source.start(token);
        types.iter().any(|&id| {
            declarations.type_offset(id) < at
                && at < declarations.type_end(id)
                && declarations.members(id).any(|member| {
                    let item = declarations.member(member);
                    let kind = item.key.kind;
                    source.is_word(token, &item.name)
                        && (kind == MemberKind::Method) == is_called
                        && !matches!(kind, MemberKind::Constructor | MemberKind::EnumValue)
                })
        })
    };
    (0..source.len().cast_signed())
        .filter(|&token| source.is(token, IDENT) && !source.is(token - 1, b'.'))
        .filter(|&token| {
            // `Name = value` in a constructor's arguments is a field.
            !(source.is(token + 1, b'=')
                && (source.is(token - 1, b'(') || source.is(token - 1, b',')))
        })
        .filter(|&token| {
            is_member(token)
                && resolver.resolve(token).references.iter().any(|reference| {
                    matches!(reference, Reference::Member(_) | Reference::Variable)
                })
        })
        .count()
}

/// Counts names in `extends` and `implements` clauses resolved to anything but
/// a type. Only types can stand there.
fn supertype_members(resolver: &Resolver) -> usize {
    let source = &resolver.source;
    let (mut in_clause, mut found) = (false, 0);
    for token in 0..source.len().cast_signed() {
        if source.is(token, b'{') {
            in_clause = false;
        } else if source.is_any_word(token, &["extends", "implements"]) {
            in_clause = true;
        } else if in_clause && source.is(token, IDENT) {
            let references = resolver.resolve(token).references;
            found += usize::from(
                references
                    .iter()
                    .any(|reference| !matches!(reference, Reference::Type(_))),
            );
        }
    }
    found
}

#[test]
#[ignore = "measures the workspace TATZEROKO_ACCURACY names; run by scripts/accuracy.mjs"]
fn accuracy() {
    let path = env::var("TATZEROKO_ACCURACY").expect("a scanned workspace");
    let scanned: Scanned =
        serde_json::from_str(&fs::read_to_string(path).expect("readable")).expect("as scanned");
    let texts: Vec<(&str, String)> = scanned
        .files
        .keys()
        .map(|file| {
            let text = fs::read_to_string(file).expect("a scanned file");
            (file.as_str(), text)
        })
        .collect();
    let index = WorkspaceIndex::from_files(
        scanned.layout.clone(),
        texts.iter().map(|(file, text)| (*file, text.as_str())),
    );

    let (mut resolved, mut contradictions, mut bare, mut supertypes) = (0, 0, 0, 0);
    for (file, text) in &texts {
        // Members are counted from Apex alone.
        let (members, wrong) =
            with_resolver(&index, &NoSchema, file, text.into(), |resolver, _| {
                member_accesses(resolver)
            });
        resolved += members;
        contradictions += wrong;
        bare += with_resolver(&index, &scanned, file, text.into(), |resolver, _| {
            bare_names(resolver)
        });
        supertypes += with_resolver(&index, &scanned, file, text.into(), |resolver, _| {
            supertype_members(resolver)
        });
    }
    println!(
        "ACCURACY {}",
        serde_json::json!({
            "contradictions": contradictions,
            "resolved": resolved,
            "bareNames": bare,
            "supertypeMembers": supertypes,
        })
    );
}
