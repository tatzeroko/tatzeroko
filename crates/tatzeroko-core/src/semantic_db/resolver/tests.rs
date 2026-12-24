//! What the resolver makes of expressions, scopes and overloads. The cases
//! in `tests/data/resolver.json` were recorded from the TypeScript engine
//! this one replaced, by the tests that specified it; `|` marks the name
//! asked about.
use std::collections::BTreeMap;

use serde::Deserialize;

use super::super::questions::with_resolver;
use super::super::{
    PackageUnit, ProjectSpec, Schema, SchemaObject, WorkspaceIndex, WorkspaceLayout,
};
use super::{Reference, Resolver};
use crate::semantic::MemberItem;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    files: BTreeMap<String, String>,
    objects: Vec<SchemaObject>,
    child_relationships: BTreeMap<String, String>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    ask: String,
    file: String,
    text: String,
    answer: serde_json::Value,
}

impl Schema for Data {
    fn object(&self, name: &str, _: &str) -> Option<SchemaObject> {
        let mut objects = self.objects.iter();
        objects
            .find(|object| object.name.eq_ignore_ascii_case(name))
            .cloned()
    }

    fn child_relationship(&self, parent: &str, relationship: &str, _: &str) -> Option<String> {
        let key = format!("{parent}.{relationship}").to_ascii_lowercase();
        self.child_relationships.get(&key).cloned()
    }

    fn object_names(&self, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn child_relationship_names(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }
}

fn path(file: &str) -> String {
    format!("/w/app/classes/{file}")
}

fn layout() -> WorkspaceLayout {
    WorkspaceLayout {
        projects: vec![ProjectSpec {
            root: "/w".into(),
            namespace: String::new(),
            units: vec![PackageUnit {
                root: "/w/app".into(),
                ..PackageUnit::default()
            }],
        }],
        cross_project_apex: false,
    }
}

fn index(files: &BTreeMap<String, String>) -> WorkspaceIndex {
    let files: Vec<_> = files
        .iter()
        .map(|(file, text)| (path(file), text.as_str()))
        .collect();
    WorkspaceIndex::from_files(
        layout(),
        files.iter().map(|(file, text)| (file.as_str(), *text)),
    )
}

/// `method Base.run(Integer)`, `variable Svc`, `field Order__c.Total__c`.
fn describe(resolver: &Resolver, reference: &Reference, offset: u32) -> String {
    let declarations = resolver.declarations;
    match reference {
        Reference::Type(id) => format!("type {}", declarations.item(*id).name),
        Reference::Member(member) => {
            let item: &MemberItem = declarations.member(*member);
            let kind = format!("{:?}", item.key.kind).to_ascii_lowercase();
            let owner = &declarations.item(member.owner).name;
            let params: Vec<_> = item
                .params
                .iter()
                .map(|(_, of)| of.written.as_str())
                .collect();
            let params = match kind.as_str() {
                "method" => format!("({})", params.join(", ")),
                _ => String::new(),
            };
            format!("{kind} {owner}.{}{params}", item.name)
        }
        Reference::Field { object, name } => format!("field {}.{name}", object.written),
        Reference::Variable => {
            let token = resolver.source.identifier_at(offset).expect("a name");
            let name = resolver.source.name(token).to_ascii_lowercase();
            let variable = resolver.variable(&name, token).expect("a variable");
            format!("variable {}", variable.written)
        }
    }
}

fn ask(resolver: &Resolver, question: &str, offset: u32) -> serde_json::Value {
    let source = &resolver.source;
    match question {
        "value" => {
            let name = source.starting_at(offset).expect("a name at the cursor");
            let value = resolver.evaluate(source.before_dot(name));
            value
                .map(|value| {
                    let suffix = if value.is_type { " (a type)" } else { "" };
                    format!("{}{suffix}", value.of.written)
                })
                .into()
        }
        "references" => {
            let references = resolver.at(offset).references;
            let mut described: Vec<_> = references
                .iter()
                .map(|reference| describe(resolver, reference, offset))
                .collect();
            described.sort();
            described.into()
        }
        "variables" => {
            let mut variables: Vec<_> = resolver
                .variables_at(offset)
                .into_iter()
                .map(|variable| format!("{} {}", variable.name, variable.written))
                .collect();
            variables.sort();
            variables.into()
        }
        "undecided" => {
            let name = source.starting_at(offset).expect("a name at the cursor");
            resolver.is_undecided(name, false).into()
        }
        other => panic!("no such question: {other}"),
    }
}

#[test]
fn answers_as_the_engine_it_replaced() {
    let data: Data = serde_json::from_str(include_str!("../../../tests/data/resolver.json"))
        .expect("the recorded cases");
    let mut wrong = Vec::new();
    for case in &data.cases {
        let offset = u32::try_from(case.text.find('|').expect("a cursor")).expect("short");
        let text = case.text.replacen('|', "", 1);
        let mut files = data.files.clone();
        files.insert(case.file.clone(), text.clone());
        let index = index(&files);
        let answer = with_resolver(
            &index,
            &data,
            &path(&case.file),
            (&text).into(),
            |resolver, _| ask(resolver, &case.ask, offset),
        );
        if answer != case.answer {
            wrong.push(format!(
                "{}: {} of {:?}\n  gave {answer}, not {}",
                case.name, case.ask, case.text, case.answer
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} wrong:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}
