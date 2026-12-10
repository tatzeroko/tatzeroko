//! Both lexers on arbitrary text: the lossless one gives the text back, and
//! the core-compatible one keeps its tokens ordered and inside the text.
#![no_main]

use libfuzzer_sys::fuzz_target;
use tatzeroko_core::{lexer, syntax};

fuzz_target!(|text: &str| {
    let lexed = syntax::lexer::lex(text);
    let rebuilt: String = (0..lexed.len())
        .map(|i| {
            let (start, end) = lexed.range(i);
            &text[start as usize..end as usize]
        })
        .collect();
    assert_eq!(rebuilt, text);

    let units: Vec<u16> = text.encode_utf16().collect();
    let tokens = lexer::tokenize(&units);
    let mut previous = 0;
    for i in 0..tokens.len() {
        assert!(previous <= tokens.start[i] && tokens.start[i] < tokens.end[i]);
        assert!(tokens.end[i] as usize <= units.len());
        previous = tokens.end[i];
    }
});
