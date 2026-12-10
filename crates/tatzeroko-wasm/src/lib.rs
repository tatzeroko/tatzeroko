//! WebAssembly binding of `tatzeroko-core`, built with wasm-bindgen: a thin
//! layer that converts values and nothing else.
// wasm-bindgen generates the unsafe glue between JavaScript and these functions.
#![allow(unsafe_code)]

use serde::Serialize;
use tatzeroko_core::{batch, facts, lexer};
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

/// An annotation as written: its arguments are the trimmed text inside its parentheses.
#[derive(Serialize)]
struct JsAnnotation<'a> {
    name: &'a str,
    args: &'a str,
}

/// A parameter: its name and its type, whitespace removed.
#[derive(Serialize)]
struct JsParam<'a> {
    name: &'a str,
    #[serde(rename = "type")]
    type_name: &'a str,
}

/// A member in the shape of core's `ApexMember`, without `exposed`.
#[derive(Serialize)]
struct JsMember<'a> {
    kind: &'static str,
    name: &'a str,
    #[serde(rename = "type")]
    type_name: &'a str,
    params: Vec<JsParam<'a>>,
    modifiers: &'a [String],
    annotations: Vec<JsAnnotation<'a>>,
    offset: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    doc: Option<[u32; 2]>,
}

/// A type in the shape of core's `ApexType`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsType<'a> {
    kind: &'static str,
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    outer: Option<&'a str>,
    modifiers: &'a [String],
    annotations: Vec<JsAnnotation<'a>>,
    super_types: &'a [String],
    members: Vec<JsMember<'a>>,
    offset: u32,
    end: u32,
}

/// One file's facts: its types, and its identifiers lower case and unique in order of first appearance.
#[derive(Serialize)]
struct JsFacts<'a> {
    types: Vec<JsType<'a>>,
    identifiers: &'a [String],
}

fn annotations(list: &[facts::Annotation]) -> Vec<JsAnnotation<'_>> {
    list.iter()
        .map(|a| JsAnnotation {
            name: &a.name,
            args: &a.args,
        })
        .collect()
}

fn to_js(extracted: &facts::Facts) -> JsFacts<'_> {
    JsFacts {
        types: extracted
            .types
            .iter()
            .map(|t| JsType {
                kind: t.kind.as_str(),
                name: &t.name,
                outer: t.outer.as_deref(),
                modifiers: &t.modifiers,
                annotations: annotations(&t.annotations),
                super_types: &t.super_types,
                members: t
                    .members
                    .iter()
                    .map(|m| JsMember {
                        kind: m.kind.as_str(),
                        name: &m.name,
                        type_name: &m.type_name,
                        params: m
                            .params
                            .iter()
                            .map(|p| JsParam {
                                name: &p.name,
                                type_name: &p.type_name,
                            })
                            .collect(),
                        modifiers: &m.modifiers,
                        annotations: annotations(&m.annotations),
                        offset: m.offset,
                        doc: m.doc.map(|(start, end)| [start, end]),
                    })
                    .collect(),
                offset: t.offset,
                end: t.end,
            })
            .collect(),
        identifiers: &extracted.identifiers,
    }
}

/// The facts of one file as JSON, in the shape of core's `extractApexFacts`
/// before interning, with offsets in UTF-16 code units.
///
/// # Panics
///
/// Never: the value holds only strings, numbers and arrays, which always serialize.
#[wasm_bindgen(js_name = extractFacts)]
#[must_use]
pub fn extract_facts(text: &str) -> String {
    serde_json::to_string(&to_js(&facts::extract(text))).expect("facts serialize")
}

/// A batch of files' facts, encoded as `tatzeroko_core::batch` describes;
/// each getter copies its value out of WebAssembly memory once.
#[wasm_bindgen]
pub struct EncodedFacts {
    encoded: batch::Encoded,
}

#[wasm_bindgen]
impl EncodedFacts {
    /// Every distinct string, concatenated.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn text(&self) -> String {
        self.encoded.text.clone()
    }

    /// Each string's length in UTF-16 code units.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn lengths(&self) -> Vec<u32> {
        self.encoded.lengths.clone()
    }

    /// The files' facts, referring to strings by index.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn data(&self) -> Vec<u32> {
        self.encoded.data.clone()
    }
}

/// The facts of every text, in order, extracted one after another: this
/// build has no threads.
#[wasm_bindgen(js_name = extractEncodedFacts)]
#[must_use]
// wasm-bindgen passes a JavaScript array of strings only as an owned `Vec`.
#[allow(clippy::needless_pass_by_value)]
pub fn extract_encoded_facts(texts: Vec<String>) -> EncodedFacts {
    let references: Vec<&str> = texts.iter().map(String::as_str).collect();
    EncodedFacts {
        encoded: batch::extract_encoded(&references),
    }
}
