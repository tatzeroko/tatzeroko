//! Facts of many files in one call, encoded so that a batch crosses a binding
//! as one string and two arrays of numbers rather than as an object per value.
//!
//! Files are extracted independently, in parallel with the `parallel`
//! feature, and merged in input order, so an encoding depends only on its
//! input.
//!
//! # Encoding
//!
//! `strings` holds every distinct string of the batch once. `text` is their
//! concatenation and `lengths` their lengths in UTF-16 code units, so that
//! JavaScript can slice them out whatever characters they hold. `data` refers
//! to them by index and holds, file after file:
//!
//! ```text
//! file:   type count, identifier count, identifiers…, types…
//! type:   kind, name, outer, offset, end, modifiers, annotations, super types, member count, members…
//! member: kind, name, type, offset, doc, modifiers, annotations, parameter count, (name, type)…
//! ```
//!
//! - A list is its length, then its entries; an annotation is two entries,
//!   its name and its arguments.
//! - `outer` is a string index plus one, or 0 for none.
//! - `doc` is 0, or 1 followed by its start and end.
//! - Kinds are the positions of [`TYPE_KINDS`] and [`MEMBER_KINDS`].

use std::collections::HashMap;

use rustc_hash::FxBuildHasher;

use crate::facts::{self, Annotation, Facts, MemberKind, TypeKind};

/// Type kinds in the order their codes count.
pub const TYPE_KINDS: [TypeKind; 4] = [
    TypeKind::Class,
    TypeKind::Interface,
    TypeKind::Enum,
    TypeKind::Trigger,
];

/// Member kinds in the order their codes count.
pub const MEMBER_KINDS: [MemberKind; 5] = [
    MemberKind::Method,
    MemberKind::Constructor,
    MemberKind::Field,
    MemberKind::Property,
    MemberKind::EnumValue,
];

/// The facts of a batch of files, encoded as the module describes.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Encoded {
    /// Every distinct string, concatenated.
    pub text: String,
    /// Each string's length in UTF-16 code units.
    pub lengths: Vec<u32>,
    /// The files' facts, referring to strings by index.
    pub data: Vec<u32>,
}

/// Extracts every file's facts, in parallel with the `parallel` feature, on
/// the current Rayon pool; results are in input order.
#[must_use]
pub fn extract_all(texts: &[&str]) -> Vec<Facts> {
    #[cfg(feature = "parallel")]
    {
        use rayon::prelude::*;
        texts.par_iter().map(|text| facts::extract(text)).collect()
    }
    #[cfg(not(feature = "parallel"))]
    {
        texts.iter().map(|text| facts::extract(text)).collect()
    }
}

/// Encodes files' facts in order.
#[must_use]
pub fn encode(files: &[Facts]) -> Encoded {
    let mut encoder = Encoder::default();
    for file in files {
        encoder.file(file);
    }
    encoder.encoded
}

/// Extracts and encodes a batch of files.
#[must_use]
pub fn extract_encoded(texts: &[&str]) -> Encoded {
    encode(&extract_all(texts))
}

#[derive(Default)]
struct Encoder<'a> {
    indexes: HashMap<&'a str, u32, FxBuildHasher>,
    encoded: Encoded,
}

impl<'a> Encoder<'a> {
    fn string(&mut self, value: &'a str) -> u32 {
        if let Some(&index) = self.indexes.get(value) {
            return index;
        }
        let index = self.encoded.lengths.len() as u32;
        let length = if value.is_ascii() {
            value.len()
        } else {
            value.encode_utf16().count()
        };
        self.encoded.text.push_str(value);
        self.encoded.lengths.push(length as u32);
        self.indexes.insert(value, index);
        index
    }

    fn strings(&mut self, values: &'a [String]) {
        self.encoded.data.push(values.len() as u32);
        for value in values {
            let index = self.string(value);
            self.encoded.data.push(index);
        }
    }

    fn annotations(&mut self, annotations: &'a [Annotation]) {
        self.encoded.data.push(annotations.len() as u32);
        for annotation in annotations {
            let name = self.string(&annotation.name);
            let args = self.string(&annotation.args);
            self.encoded.data.extend([name, args]);
        }
    }

    fn file(&mut self, file: &'a Facts) {
        self.encoded.data.push(file.types.len() as u32);
        self.strings(&file.identifiers);
        for t in &file.types {
            let kind = TYPE_KINDS
                .iter()
                .position(|&kind| kind == t.kind)
                .unwrap_or_default() as u32;
            let name = self.string(&t.name);
            let outer = t.outer.as_deref().map_or(0, |outer| self.string(outer) + 1);
            self.encoded
                .data
                .extend([kind, name, outer, t.offset, t.end]);
            self.strings(&t.modifiers);
            self.annotations(&t.annotations);
            self.strings(&t.super_types);
            self.encoded.data.push(t.members.len() as u32);
            for m in &t.members {
                let kind = MEMBER_KINDS
                    .iter()
                    .position(|&kind| kind == m.kind)
                    .unwrap_or_default() as u32;
                let name = self.string(&m.name);
                let type_name = self.string(&m.type_name);
                self.encoded.data.extend([kind, name, type_name, m.offset]);
                match m.doc {
                    Some((start, end)) => self.encoded.data.extend([1, start, end]),
                    None => self.encoded.data.push(0),
                }
                self.strings(&m.modifiers);
                self.annotations(&m.annotations);
                self.encoded.data.push(m.params.len() as u32);
                for p in &m.params {
                    let name = self.string(&p.name);
                    let type_name = self.string(&p.type_name);
                    self.encoded.data.extend([name, type_name]);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_each_distinct_string_once_and_in_input_order() {
        let texts = [
            "class A { Integer a; }",
            "class B extends A { /** d */ @Label('😀 é') void m(A a) {} }",
        ];
        let encoded = extract_encoded(&texts);
        // Split in UTF-16 code units, as JavaScript does.
        let units: Vec<u16> = encoded.text.encode_utf16().collect();
        let mut strings = Vec::new();
        let mut at = 0;
        for &length in &encoded.lengths {
            strings.push(String::from_utf16(&units[at..at + length as usize]).unwrap());
            at += length as usize;
        }
        assert_eq!(at, units.len());
        let unique: std::collections::HashSet<_> = strings.iter().collect();
        assert_eq!(unique.len(), strings.len());
        assert_eq!(&strings[..3], ["class", "a", "integer"]);
        assert!(strings.contains(&"'😀 é'".to_string()));
        assert_eq!(
            encoded,
            encode(
                &texts
                    .iter()
                    .map(|text| facts::extract(text))
                    .collect::<Vec<_>>()
            )
        );
    }
}
