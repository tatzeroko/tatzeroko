//! Properties every tokenization holds, on arbitrary UTF-16 input: lone
//! surrogates and unterminated literals included.

use proptest::prelude::*;
use tatzeroko_core::lexer::{kind, tokenize};

/// Mostly Apex-like code units, so that literals and comments occur often,
/// with arbitrary units (lone surrogates among them) mixed in.
fn source() -> impl Strategy<Value = Vec<u16>> {
    let apex = prop::sample::select(
        "ab_$09 .\n'\\/*<>=(){};é"
            .encode_utf16()
            .collect::<Vec<u16>>(),
    );
    prop::collection::vec(prop_oneof![8 => apex, 1 => any::<u16>()], 0..400)
}

proptest! {
    #[test]
    fn tokens_are_ordered_disjoint_and_inside_the_text(text in source()) {
        let tokens = tokenize(&text);
        let mut previous_end = 0;
        for i in 0..tokens.len() {
            let (start, end) = (tokens.start[i] as usize, tokens.end[i] as usize);
            prop_assert!(previous_end <= start && start < end && end <= text.len());
            prop_assert!(tokens.kind[i] != kind::EOF);
            previous_end = end;
        }
    }

    #[test]
    fn comments_fall_between_tokens(text in source()) {
        let tokens = tokenize(&text);
        prop_assert_eq!(tokens.docs.len() % 3, 0);
        for doc in tokens.docs.chunks(3) {
            let (next, start, end) = (doc[0] as usize, doc[1], doc[2]);
            prop_assert!(start < end && end as usize <= text.len());
            prop_assert!(next <= tokens.len());
            if next > 0 {
                prop_assert!(tokens.end[next - 1] <= start);
            }
            if next < tokens.len() {
                prop_assert!(end <= tokens.start[next]);
            }
        }
    }

    #[test]
    fn everything_outside_tokens_and_comments_is_space_or_a_line_comment(text in source()) {
        // Tokens and block comments cover every unit but whitespace and `//` comments.
        let tokens = tokenize(&text);
        let mut covered = vec![false; text.len()];
        for i in 0..tokens.len() {
            covered[tokens.start[i] as usize..tokens.end[i] as usize].fill(true);
        }
        for doc in tokens.docs.chunks(3) {
            covered[doc[1] as usize..doc[2] as usize].fill(true);
        }
        let mut in_line_comment = false;
        for (i, &unit) in text.iter().enumerate() {
            if covered[i] {
                in_line_comment = false;
                continue;
            }
            if unit == u16::from(b'\n') {
                in_line_comment = false;
            } else if unit == u16::from(b'/') && text.get(i + 1) == Some(&u16::from(b'/')) {
                in_line_comment = true;
            }
            prop_assert!(
                in_line_comment || unit <= 32 || unit == 0xfeff || unit == 0xa0,
                "unit {:#x} at {} is in no token",
                unit,
                i
            );
        }
    }

    #[test]
    fn is_deterministic(text in source()) {
        prop_assert_eq!(tokenize(&text), tokenize(&text));
    }
}
