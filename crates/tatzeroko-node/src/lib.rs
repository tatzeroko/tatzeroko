//! Node-API binding of `tatzeroko-core`: a thin layer that converts values
//! and nothing else.
// napi-rs generates the unsafe glue between Node-API and these functions.
#![allow(unsafe_code)]

use napi::bindgen_prelude::{Uint8Array, Uint32Array};
use napi::{Error, JsString, Result, Status};
use napi_derive::napi;
use tatzeroko_core::lexer;

/// Tokens in the shape of core's `Tokens`: typed arrays the addon hands over
/// without copying, and `docs` as triples.
#[napi(object)]
pub struct LexedTokens {
    /// How many tokens there are; the arrays are exactly this long.
    pub count: u32,
    /// Each token's kind.
    pub kind: Uint8Array,
    /// Each token's start, in UTF-16 code units.
    pub start: Uint32Array,
    /// Each token's end, exclusive.
    pub end: Uint32Array,
    /// Block comments as `[next token, start, end]` triples.
    pub docs: Vec<u32>,
}

/// Tokenizes Apex source as core's `tokenize` does. The string is read as
/// UTF-16, as JavaScript holds it, so offsets need no conversion.
///
/// # Errors
///
/// When the value is not a string, or is 2³² code units or longer.
#[napi]
pub fn tokenize(text: JsString) -> Result<LexedTokens> {
    let utf16 = text.into_utf16()?;
    // napi-rs keeps the NUL terminator Node-API writes after the string;
    // it is not part of the text.
    let units = match utf16.as_slice().split_last() {
        Some((0, text)) => text,
        _ => utf16.as_slice(),
    };
    if u32::try_from(units.len()).is_err() {
        return Err(Error::new(Status::InvalidArg, "text too long"));
    }
    let tokens = lexer::tokenize(units);
    Ok(LexedTokens {
        count: tokens.len() as u32,
        kind: Uint8Array::new(tokens.kind),
        start: Uint32Array::new(tokens.start),
        end: Uint32Array::new(tokens.end),
        docs: tokens.docs,
    })
}
