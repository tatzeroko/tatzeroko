//! Properties of facts on arbitrary text: Apex-like fragments in any order,
//! so that declarations, damaged ones included, occur often.

use proptest::prelude::*;
use tatzeroko_core::facts::extract;

fn source() -> impl Strategy<Value = String> {
    let fragments = prop::sample::select(vec![
        "class ",
        "interface ",
        "enum ",
        "trigger ",
        " on ",
        "C",
        "x",
        "Integer ",
        "List<",
        ">",
        ",",
        "(",
        ")",
        "{",
        "}",
        ";",
        "=",
        "@A",
        "(b=1)",
        "public ",
        "static ",
        "with sharing ",
        "/** d */",
        "// c\n",
        "'s'",
        "\n",
        " ",
        "é",
        "😀",
        "get;",
        "set;",
        "extends ",
        "implements ",
        "[]",
        ".",
    ]);
    prop::collection::vec(fragments, 0..120).prop_map(|parts| parts.concat())
}

proptest! {
    #[test]
    fn offsets_lie_inside_the_text_and_names_are_where_they_say(text in source()) {
        let utf16: Vec<u16> = text.encode_utf16().collect();
        let name_at = |offset: u32, name: &str| {
            let end = offset as usize + name.encode_utf16().count();
            end <= utf16.len() && String::from_utf16_lossy(&utf16[offset as usize..end]) == name
        };
        for t in extract(&text).types {
            prop_assert!(name_at(t.offset, &t.name), "{} at {}", t.name, t.offset);
            prop_assert!(t.offset < t.end && t.end as usize <= utf16.len());
            for m in &t.members {
                prop_assert!(name_at(m.offset, &m.name), "{} at {}", m.name, m.offset);
                if let Some((start, end)) = m.doc {
                    prop_assert!(start < end && end <= m.offset);
                }
            }
        }
    }

    #[test]
    fn declaration_ranges_hold_their_names_and_members_in_order(text in source()) {
        let length = text.encode_utf16().count() as u32;
        let types = extract(&text).types;
        for t in &types {
            let name_end = t.offset + t.name.encode_utf16().count() as u32;
            prop_assert!(t.start <= t.offset && name_end <= t.end && t.end <= length);
            let mut previous_end = t.start;
            for m in &t.members {
                let name_end = m.offset + m.name.encode_utf16().count() as u32;
                prop_assert!(m.start <= m.offset && name_end <= m.end, "{} range", m.name);
                prop_assert!(previous_end <= m.start && m.end <= t.end, "{} in order", m.name);
                if let Some((_, doc_end)) = m.doc {
                    prop_assert!(doc_end <= m.start, "{} doc outside", m.name);
                }
                previous_end = m.end;
            }
            // An inner type lies inside the type that holds it.
            if t.outer.is_some() {
                prop_assert!(types.iter().any(|o| o.start < t.start && t.end <= o.end));
            }
        }
    }

    #[test]
    fn is_deterministic(text in source()) {
        prop_assert_eq!(extract(&text), extract(&text));
    }

    #[test]
    fn identifiers_are_lower_case_and_unique(text in source()) {
        let ids = extract(&text).identifiers;
        let unique: std::collections::HashSet<&String> = ids.iter().collect();
        prop_assert_eq!(unique.len(), ids.len());
        prop_assert!(ids.iter().all(|id| *id == id.to_ascii_lowercase()));
    }
}
