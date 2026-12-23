//! An edit applied incrementally gives the tree a full parse of the result
//! gives, diagnostics included.
#![no_main]

use libfuzzer_sys::fuzz_target;
use tatzeroko_core::documents::same_tree;
use tatzeroko_core::syntax::incremental::edit;
use tatzeroko_core::syntax::{Document, parse_tree};

fuzz_target!(|input: (&str, u16, u8, &str)| {
    let (text, at, length, insert) = input;
    let mut doc = Document::open(text.to_string());
    let mut start = usize::from(at) % (text.len() + 1);
    while !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (start + usize::from(length % 8)).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    edit(&mut doc, start as u32, end as u32, insert);
    let fresh = parse_tree(&doc.text);
    assert!(same_tree(&doc.tree, &fresh), "{:?}", doc.text);
});
