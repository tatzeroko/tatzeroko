//! Semantic declaration lowering checked against TypeScript's recorded Apex
//! facts. The recording includes names, kinds, signatures and UTF-16 offsets.

use std::fs;
use std::path::Path;

use tatzeroko_core::facts;
use tatzeroko_core::semantic::lower_declarations;

#[test]
fn declarations_preserve_the_typescript_recorded_contract() {
    let folder =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/native/conformance/apex");
    let mut compared = 0;

    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path
            .extension()
            .is_some_and(|extension| extension == "tokens" || extension == "facts")
        {
            continue;
        }

        let source_text = fs::read_to_string(&path).unwrap();
        let recorded = fs::read_to_string(format!("{}.facts", path.display())).unwrap();
        let extracted = facts::extract(&source_text);
        let lowered = lower_declarations(path.file_name().unwrap().to_str().unwrap(), &extracted);

        assert_types_match_recording(&lowered, &recorded, &path);
        assert_members_match_recording(&lowered, &recorded, &path);
        compared += 1;
    }

    assert!(
        compared > 0,
        "no recorded TypeScript fixtures were compared"
    );
}

fn assert_types_match_recording(
    lowered: &tatzeroko_core::semantic::LoweredDeclarations,
    recorded: &str,
    path: &Path,
) {
    let expected: Vec<_> = recorded
        .lines()
        .filter(|line| line.starts_with("type|"))
        .collect();
    assert_eq!(
        lowered.items.types.len(),
        expected.len(),
        "{}",
        path.display()
    );

    for (item, line) in lowered.items.types.iter().zip(expected) {
        let fields: Vec<_> = line.split('|').collect();
        assert!(
            item.key
                .qualified_name
                .last()
                .unwrap()
                .eq_ignore_ascii_case(fields[2]),
            "{}",
            path.display()
        );
        assert_eq!(type_kind(item.kind), fields[1], "{}", path.display());
        assert_eq!(
            lowered.positions.types.get(&item.key),
            Some(&fields[4].parse().unwrap()),
            "{}",
            path.display()
        );
        assert_eq!(
            item.super_types
                .iter()
                .map(|super_type| super_type.written.as_str())
                .collect::<Vec<_>>()
                .join(","),
            fields[8],
            "{}",
            path.display()
        );
    }
}

fn assert_members_match_recording(
    lowered: &tatzeroko_core::semantic::LoweredDeclarations,
    recorded: &str,
    path: &Path,
) {
    let expected: Vec<_> = recorded
        .lines()
        .filter(|line| line.starts_with("member|"))
        .collect();
    let actual: Vec<_> = lowered
        .items
        .types
        .iter()
        .flat_map(|item| item.members.iter())
        .collect();
    assert_eq!(actual.len(), expected.len(), "{}", path.display());

    for (member, line) in actual.into_iter().zip(expected) {
        let fields: Vec<_> = line.split('|').collect();
        assert!(
            member.key.name.eq_ignore_ascii_case(fields[2]),
            "{}",
            path.display()
        );
        assert_eq!(
            member_kind(member.key.kind),
            fields[1],
            "{}",
            path.display()
        );
        assert_eq!(
            member
                .value_type
                .as_ref()
                .map_or("", |ty| ty.written.as_str()),
            fields[3],
            "{}",
            path.display()
        );
        assert_eq!(
            lowered
                .positions
                .members
                .get(&member.key)
                .map(|place| place.offset),
            Some(fields[4].parse().unwrap()),
            "{}",
            path.display()
        );
    }
}

fn type_kind(kind: tatzeroko_core::semantic::TypeKind) -> &'static str {
    match kind {
        tatzeroko_core::semantic::TypeKind::Class => "class",
        tatzeroko_core::semantic::TypeKind::Interface => "interface",
        tatzeroko_core::semantic::TypeKind::Enum => "enum",
        tatzeroko_core::semantic::TypeKind::Trigger => "trigger",
    }
}

fn member_kind(kind: tatzeroko_core::semantic::MemberKind) -> &'static str {
    match kind {
        tatzeroko_core::semantic::MemberKind::Method => "method",
        tatzeroko_core::semantic::MemberKind::Constructor => "constructor",
        tatzeroko_core::semantic::MemberKind::Field => "field",
        tatzeroko_core::semantic::MemberKind::Property => "property",
        tatzeroko_core::semantic::MemberKind::EnumValue => "enumValue",
    }
}
