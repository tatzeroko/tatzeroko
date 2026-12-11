//! Node-API binding of `tatzeroko-core`: a thin layer that converts values
//! and nothing else.
// napi-rs generates the unsafe glue between Node-API and these functions.
#![allow(unsafe_code)]

use napi::bindgen_prelude::{Uint8Array, Uint32Array};
use napi::{Error, JsString, Result, Status};
use napi_derive::napi;
use tatzeroko_core::{batch, facts, lexer};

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

/// An annotation, as core's `ApexAnnotation`.
#[napi(object)]
pub struct JsAnnotation {
    /// The name after `@`.
    pub name: String,
    /// The trimmed text inside its parentheses.
    pub args: String,
}

/// A parameter, as core's `ApexParam`.
#[napi(object)]
pub struct JsParam {
    /// Its name.
    pub name: String,
    /// Its type as written.
    #[napi(js_name = "type")]
    pub type_name: String,
}

/// A member, as core's `ApexMember` before exposure.
#[napi(object)]
pub struct JsMember {
    /// `method`, `constructor`, `field`, `property` or `enumValue`.
    pub kind: String,
    /// Its name.
    pub name: String,
    /// Its declared type.
    #[napi(js_name = "type")]
    pub type_name: String,
    /// Its parameters.
    pub params: Vec<JsParam>,
    /// Lower-case modifiers.
    pub modifiers: Vec<String>,
    /// Its annotations.
    pub annotations: Vec<JsAnnotation>,
    /// Offset of the name, in UTF-16 code units.
    pub offset: u32,
    /// The doc comment's range, when there is one.
    pub doc: Option<Vec<u32>>,
}

/// A type, as core's `ApexType`.
#[napi(object)]
pub struct JsType {
    /// `class`, `interface`, `enum` or `trigger`.
    pub kind: String,
    /// Its name.
    pub name: String,
    /// The enclosing type's name.
    pub outer: Option<String>,
    /// Lower-case modifiers.
    pub modifiers: Vec<String>,
    /// Its annotations.
    pub annotations: Vec<JsAnnotation>,
    /// `extends` and `implements` types, or a trigger's object.
    pub super_types: Vec<String>,
    /// Its members.
    pub members: Vec<JsMember>,
    /// Offset of the name.
    pub offset: u32,
    /// End of its last token.
    pub end: u32,
}

/// One file's facts: its types, and its identifiers lower case and unique in order of first appearance.
#[napi(object)]
pub struct JsFacts {
    /// Its types, outer before inner.
    pub types: Vec<JsType>,
    /// Its identifiers.
    pub identifiers: Vec<String>,
}

fn annotations(list: Vec<facts::Annotation>) -> Vec<JsAnnotation> {
    list.into_iter()
        .map(|a| JsAnnotation {
            name: a.name,
            args: a.args,
        })
        .collect()
}

fn to_js(extracted: facts::Facts) -> JsFacts {
    JsFacts {
        types: extracted
            .types
            .into_iter()
            .map(|t| JsType {
                kind: t.kind.as_str().to_string(),
                name: t.name,
                outer: t.outer,
                modifiers: t.modifiers,
                annotations: annotations(t.annotations),
                super_types: t.super_types,
                members: t
                    .members
                    .into_iter()
                    .map(|m| JsMember {
                        kind: m.kind.as_str().to_string(),
                        name: m.name,
                        type_name: m.type_name,
                        params: m
                            .params
                            .into_iter()
                            .map(|p| JsParam {
                                name: p.name,
                                type_name: p.type_name,
                            })
                            .collect(),
                        modifiers: m.modifiers,
                        annotations: annotations(m.annotations),
                        offset: m.offset,
                        doc: m.doc.map(|(start, end)| vec![start, end]),
                    })
                    .collect(),
                offset: t.offset,
                end: t.end,
            })
            .collect(),
        identifiers: extracted.identifiers,
    }
}

/// Refuses a text whose offsets would not fit in 32 bits.
fn check_length(text: &str) -> Result<()> {
    if u32::try_from(text.len()).is_err() {
        return Err(Error::new(Status::InvalidArg, "text too long"));
    }
    Ok(())
}

/// The facts of one file, as core's `extractApexFacts` gives them before
/// interning: for conformance tests, not for indexing a workspace.
///
/// # Errors
///
/// When the text is 4 GiB or longer.
#[napi]
// napi-rs converts a JavaScript string into an owned `String`.
#[allow(clippy::needless_pass_by_value)]
pub fn extract_facts(text: String) -> Result<JsFacts> {
    check_length(&text)?;
    Ok(to_js(facts::extract(&text)))
}

/// A batch of files' facts, encoded as `tatzeroko_core::batch` describes.
#[napi(object)]
pub struct EncodedFacts {
    /// Every distinct string, concatenated.
    pub text: String,
    /// Each string's length in UTF-16 code units.
    pub lengths: Uint32Array,
    /// The files' facts, referring to strings by index.
    pub data: Uint32Array,
}

/// Extracts facts of many files at once on its own threads.
///
/// Its threads never outlive it. Rayon's pool only signals its threads to
/// stop when dropped, so the extractor starts them itself and joins them when
/// it is disposed or finalized. A thread still running after the addon is
/// unloaded crashes the process: Node unloads an addon when the worker thread
/// that loaded it ends, and Windows then unmaps its code (an access violation
/// at exit, 0xC0000005).
#[napi]
pub struct FactsExtractor {
    pool: Option<rayon::ThreadPool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

#[napi]
impl FactsExtractor {
    /// An extractor with this many threads, or Rayon's default (one per
    /// core) when it is 0 or absent.
    ///
    /// # Errors
    ///
    /// When the threads cannot be started.
    #[napi(constructor)]
    pub fn new(threads: Option<u32>) -> Result<Self> {
        let mut handles = Vec::new();
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads.unwrap_or(0) as usize)
            .spawn_handler(|thread| {
                let handle = std::thread::Builder::new()
                    .name(format!("tatzeroko-facts-{}", thread.index()))
                    .spawn(|| thread.run())?;
                handles.push(handle);
                Ok(())
            })
            .build();
        let mut extractor = FactsExtractor {
            pool: None,
            threads: handles,
        };
        match pool {
            Ok(pool) => {
                extractor.pool = Some(pool);
                Ok(extractor)
            }
            // Dropping the extractor joins the threads that did start.
            Err(error) => Err(Error::new(Status::GenericFailure, error.to_string())),
        }
    }

    /// How many threads it extracts on; 0 once disposed.
    #[napi(getter)]
    #[must_use]
    pub fn threads(&self) -> u32 {
        self.pool
            .as_ref()
            .map_or(0, |pool| pool.current_num_threads() as u32)
    }

    /// Stops its threads and waits for them to end. Further extraction
    /// fails; disposing again does nothing.
    #[napi]
    pub fn dispose(&mut self) {
        // Dropping the pool tells its threads to stop once they are idle;
        // extraction blocks the caller, so none is running here.
        drop(self.pool.take());
        for thread in self.threads.drain(..) {
            // A thread that panicked has ended all the same.
            let _ = thread.join();
        }
    }

    /// The facts of every text, in order. Blocks the calling thread until
    /// the batch is done; callers bound the work by the batch's size.
    ///
    /// # Errors
    ///
    /// When a text is 4 GiB or longer, or the extractor is disposed.
    #[napi]
    // napi-rs converts a JavaScript array into an owned `Vec`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn extract(&self, texts: Vec<String>) -> Result<EncodedFacts> {
        for text in &texts {
            check_length(text)?;
        }
        let Some(pool) = &self.pool else {
            return Err(Error::new(
                Status::GenericFailure,
                "the extractor is disposed".to_owned(),
            ));
        };
        let references: Vec<&str> = texts.iter().map(String::as_str).collect();
        let encoded = pool.install(|| batch::extract_encoded(&references));
        Ok(EncodedFacts {
            text: encoded.text,
            lengths: Uint32Array::new(encoded.lengths),
            data: Uint32Array::new(encoded.data),
        })
    }
}

/// Node finalizes an extractor when it is collected and when its environment
/// (the process's or a worker thread's) ends, before unloading the addon.
impl Drop for FactsExtractor {
    fn drop(&mut self) {
        self.dispose();
    }
}
