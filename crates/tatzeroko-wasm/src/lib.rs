//! WebAssembly binding of `tatzeroko-core`, built with wasm-bindgen: a thin
//! layer that converts values and nothing else.
// wasm-bindgen generates the unsafe glue between JavaScript and these functions.
#![allow(unsafe_code)]

use tatzeroko_core::lexer;
use wasm_bindgen::prelude::wasm_bindgen;

/// Tokens in the shape of core's `Tokens`; each getter copies its array out
/// of WebAssembly memory once.
#[wasm_bindgen]
pub struct LexedTokens {
    tokens: lexer::Tokens,
}

#[wasm_bindgen]
impl LexedTokens {
    /// How many tokens there are.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn count(&self) -> u32 {
        self.tokens.len() as u32
    }

    /// Each token's kind.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn kind(&self) -> Vec<u8> {
        self.tokens.kind.clone()
    }

    /// Each token's start, in UTF-16 code units.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn start(&self) -> Vec<u32> {
        self.tokens.start.clone()
    }

    /// Each token's end, exclusive.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn end(&self) -> Vec<u32> {
        self.tokens.end.clone()
    }

    /// Block comments as `[next token, start, end]` triples.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn docs(&self) -> Vec<u32> {
        self.tokens.docs.clone()
    }
}

/// Tokenizes Apex source as core's `tokenize` does, with offsets in UTF-16
/// code units as JavaScript counts them.
///
/// wasm-bindgen passes the string as UTF-8, replacing a lone surrogate with
/// U+FFFD. Both are one code unit and tokenize alike, so offsets and kinds
/// are those of the original string.
#[wasm_bindgen]
#[must_use]
pub fn tokenize(text: &str) -> LexedTokens {
    LexedTokens {
        tokens: lexer::tokenize_str(text),
    }
}
