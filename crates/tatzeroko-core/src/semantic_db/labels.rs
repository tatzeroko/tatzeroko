//! Custom labels that Apex reads: `Label.Name`, `System.Label.Name`,
//! `Label.get('ns', 'Name')`, and `$Label.Name` in strings that become
//! Visualforce. Which definition a use means is for the host, which reads the
//! label metadata.

use serde::Serialize;

use super::source::{IDENT, STRING, Source};

/// A place in Apex that names a custom label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelUse {
    /// The namespace written with the label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// The label's name as written.
    pub name: String,
    /// UTF-16 offset of the name.
    pub offset: u32,
    /// False where the syntax alone cannot tell a label from something else.
    pub is_certain: bool,
}

/// The labels one Apex text reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelUses {
    /// Places that name a label.
    pub uses: Vec<LabelUse>,
    /// Offsets of `Label.get(…)` calls whose arguments are not literals.
    pub dynamic: Vec<u32>,
}

/// Finds every label an Apex text reads.
#[must_use]
pub fn label_uses(text: &str) -> LabelUses {
    label_uses_in(&Source::new(text))
}

pub(super) fn label_uses_in(source: &Source) -> LabelUses {
    let mut found = LabelUses::default();
    for token in 0..source.len() as isize {
        if source.is(token, STRING) {
            // `'{!$Label.Name}'` is evaluated later.
            markup_labels(source.raw(token), source.start(token), &mut found.uses);
        } else if source.is_word(token, "label")
            && source.is(token + 1, b'.')
            && source.is(token + 2, IDENT)
            // `x.Label.Name` is a field of something else, unless x is System.
            && (!source.is(token - 1, b'.') || source.is_word(token - 2, "system"))
        {
            read_label(source, token, &mut found);
        }
    }
    found
}

/// Reads the label that `Label` at a token, followed by `.` and a name, names.
fn read_label(source: &Source, label: isize, found: &mut LabelUses) {
    let name = label + 2;
    if source.is(name + 1, b'(') {
        if source.is_any_word(name, &["get", "translationexists"]) {
            match named_by_arguments(source, name + 2) {
                Some(named) => found.uses.push(named),
                None => found.dynamic.push(source.start(label)),
            }
        }
        return;
    }
    // `Label.ns.Name` names a packaged label, but `Label.Name.trim()` calls a
    // method of the label's text: the syntax alone cannot always tell.
    let is_packaged =
        source.is(name + 1, b'.') && source.is(name + 2, IDENT) && !source.is(name + 3, b'(');
    let written = if is_packaged { name + 2 } else { name };
    found.uses.push(LabelUse {
        namespace: is_packaged.then(|| source.raw(name).to_owned()),
        name: source.raw(written).to_owned(),
        offset: source.start(written),
        is_certain: !is_packaged,
    });
}

/// The label that literal arguments `'namespace', 'Name'` name. The name must
/// be the whole argument: `'Prefix' + suffix` is computed.
fn named_by_arguments(source: &Source, first: isize) -> Option<LabelUse> {
    // An unterminated literal names nothing, and may end inside a character.
    let literal = |token: isize| {
        source
            .is(token, STRING)
            .then(|| source.raw(token).strip_prefix('\'')?.strip_suffix('\''))
            .flatten()
    };
    let namespace = literal(first)?;
    if !source.is(first + 1, b',') || !matches!(source.kind(first + 3), b')' | b',') {
        return None;
    }
    let name = literal(first + 2)?;
    (!name.is_empty() && name.bytes().all(is_word_byte)).then(|| LabelUse {
        // An empty namespace means the default one.
        namespace: (!namespace.is_empty()).then(|| namespace.to_owned()),
        name: name.to_owned(),
        offset: source.start(first + 2) + 1,
        is_certain: true,
    })
}

/// `$Label.Name` and `$Label.ns.Name` in a string starting at `start`.
fn markup_labels(text: &str, start: u32, uses: &mut Vec<LabelUse>) {
    const PREFIX: &str = "$Label.";
    let word_at = |from: usize| {
        let length = text.as_bytes()[from..]
            .iter()
            .take_while(|&&byte| is_word_byte(byte))
            .count();
        &text[from..from + length]
    };
    for (at, _) in text.match_indices(PREFIX) {
        let first = at + PREFIX.len();
        let word = word_at(first);
        if word.is_empty() {
            continue;
        }
        let after = first + word.len();
        let second = if text.as_bytes().get(after) == Some(&b'.') {
            word_at(after + 1)
        } else {
            ""
        };
        let (namespace, name, name_at) = if second.is_empty() {
            (None, word, first)
        } else {
            (Some(word.to_owned()), second, after + 1)
        };
        uses.push(LabelUse {
            namespace,
            name: name.to_owned(),
            offset: start + text[..name_at].encode_utf16().count() as u32,
            is_certain: false,
        });
    }
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

#[cfg(test)]
mod tests {
    use super::label_uses;

    #[test]
    fn finds_labels_by_name_by_literal_argument_and_in_markup() {
        let text = "a = Label.One; b = System.Label.ns.Two; c = x.Label.No; \
                    d = Label.get('', 'Three'); e = Label.get('ns', 'F' + x); \
                    f = '{!$Label.c.Four}'; g = Label.Five.trim();";
        let found = label_uses(text);
        let named: Vec<_> = found
            .uses
            .iter()
            .map(|label| {
                let end = label.offset as usize + label.name.len();
                assert_eq!(&text[label.offset as usize..end], label.name);
                (
                    label.namespace.as_deref(),
                    label.name.as_str(),
                    label.is_certain,
                )
            })
            .collect();
        assert_eq!(
            named,
            [
                (None, "One", true),
                (Some("ns"), "Two", false),
                (None, "Three", true),
                (Some("c"), "Four", false),
                (None, "Five", true),
            ]
        );
        assert_eq!(found.dynamic, [text.find("Label.get('ns'").unwrap() as u32]);
    }

    #[test]
    fn an_unterminated_literal_names_no_label() {
        for text in [
            "x Label.get('é",
            "x Label.get('', 'é",
            "x Label.get('",
            "x Label.get('', '",
        ] {
            assert!(label_uses(text).uses.is_empty(), "{text}");
        }
    }
}
