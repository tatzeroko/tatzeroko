//! Tatzeroko's language core in Rust.
//!
//! Pure computation over text: it knows nothing of Node.js, WebAssembly,
//! editors or Salesforce authentication. The bindings in `tatzeroko-node` and
//! `tatzeroko-wasm` are thin layers over it, so both run one implementation.

pub mod documents;
pub mod facts;
pub mod lexer;
pub mod positions;
#[cfg(feature = "parallel")]
pub mod runtime;
pub mod semantic;
pub mod semantic_db;
pub mod syntax;
