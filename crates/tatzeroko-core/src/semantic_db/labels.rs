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
    read_labels(source, 0..source.len() as isize, &mut found);
    found
}

/// How many tokens after the token that starts a label use its name can be:
/// `Label.get('ns', 'Name')` puts it six tokens after `Label`.
const LONGEST_USE: isize = 6;

/// The first label use whose name holds a UTF-16 offset, its end included,
/// as the first such use of [`label_uses_in`] but read near the offset only.
///
/// Every name a use reports lies inside one token, at most [`LONGEST_USE`]
/// tokens after the token where the use starts: identifiers are ASCII, so a
/// name's length in bytes is its length in UTF-16 units. A use whose name
/// holds the offset therefore starts no earlier than [`LONGEST_USE`] tokens
/// before the first token that ends at or after the offset, and no later
/// than the last token that starts at or before it.
pub(super) fn label_use_at(source: &Source, offset: u32) -> Option<LabelUse> {
    let tokens = source.tokens();
    let first = tokens.end.partition_point(|&end| end < offset) as isize;
    let last = tokens.start.partition_point(|&start| start <= offset) as isize;
    let mut found = LabelUses::default();
    read_labels(source, (first - LONGEST_USE).max(0)..last, &mut found);
    found
        .uses
        .into_iter()
        .find(|label| label.offset <= offset && offset <= label.offset + label.name.len() as u32)
}

/// Adds the label uses that start at `tokens`, in order.
fn read_labels(source: &Source, tokens: std::ops::Range<isize>, found: &mut LabelUses) {
    for token in tokens {
        if source.is(token, STRING) {
            // `'{!$Label.Name}'` is evaluated later.
            markup_labels(source.raw(token), source.start(token), &mut found.uses);
        } else if source.is_word(token, "label")
            && source.is(token + 1, b'.')
            && source.is(token + 2, IDENT)
            // `x.Label.Name` is a field of something else, unless x is System.
            && (!source.is(token - 1, b'.') || source.is_word(token - 2, "system"))
        {
            read_label(source, token, found);
        }
    }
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
    use super::{Source, label_use_at, label_uses, label_uses_in};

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

    /// The label at every UTF-16 offset is the first use of the whole text's
    /// whose name holds it, in every form, beside other code, and after
    /// characters outside ASCII and the Basic Multilingual Plane.
    #[test]
    fn the_label_at_an_offset_is_the_first_whole_text_use_holding_it() {
        let texts = [
            "",
            "Label",
            "Label.",
            "a = Label.One; b = System.Label.ns.Two; c = x.Label.No; \
             d = Label.get('', 'Three'); e = Label.get('ns', 'F' + x); \
             f = '{!$Label.c.Four} {!$Label.Six}'; g = Label.Five.trim();",
            "/* 😀 é */ String s = 'ü' + Label.Seven; t = Label.translationExists('ns','Eight', 'de');",
            "x = Label.get('a', 'B')Label.C; y = Label . D; z = System . Label . E;",
            "m(Label.get(\n'ns',\n'Nine'\n)); Label.get('', 'é'); Label.get('",
        ];
        let mut compared = 0;
        for text in texts {
            let source = Source::new(text);
            let all = label_uses_in(&source).uses;
            for offset in 0..=text.encode_utf16().count() as u32 {
                let expected = all
                    .iter()
                    .find(|label| {
                        label.offset <= offset && offset <= label.offset + label.name.len() as u32
                    })
                    .cloned();
                assert_eq!(
                    label_use_at(&source, offset),
                    expected,
                    "{text:?} at {offset}"
                );
                compared += 1;
            }
        }
        assert!(compared > 300, "{compared}");
    }
}
