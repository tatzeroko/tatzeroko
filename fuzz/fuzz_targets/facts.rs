//! Parsing and facts on arbitrary text: lossless, deterministic, and every
//! name is where its offset says.
#![no_main]

use libfuzzer_sys::fuzz_target;
use tatzeroko_core::facts;
use tatzeroko_core::syntax::parse_tree;

fuzz_target!(|text: &str| {
    assert_eq!(parse_tree(text).rebuild(text), text);
    let extracted = facts::extract(text);
    assert_eq!(extracted, facts::extract(text));
    let units: Vec<u16> = text.encode_utf16().collect();
    for t in &extracted.types {
        let end = t.offset as usize + t.name.encode_utf16().count();
        assert_eq!(String::from_utf16_lossy(&units[t.offset as usize..end]), t.name);
        assert!(t.end as usize <= units.len());
    }
});
