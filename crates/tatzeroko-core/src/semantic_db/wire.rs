//! Questions and answers as JSON, for hosts across a language boundary: both
//! bindings pass them on unread, so every build answers alike.

use std::cell::RefCell;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::callers::Window;
use super::outline::document_symbols;
use super::questions::Sought;
use super::schema::{Schema, SchemaObject};
use super::{QuestionText, Related, SymbolKey, WorkspaceIndex};

/// A question, by the name of the method that answers it. The text it is
/// about, if any, is passed beside it.
#[derive(Debug)]
enum Question {
    NamesAt {
        file: String,
        offset: u32,
    },
    /// With `limit`, only that many of the places from the `from`th, and
    /// the answer's `next` says where the next window starts.
    Occurrences {
        file: String,
        name: String,
        is_type: bool,
        is_call: bool,
        from: u32,
        limit: Option<u32>,
    },
    LabelUses {
        file: String,
    },
    /// Without `limit`, every file; with it, a page of the files whose
    /// paths sort after `after`.
    FilesMentioning {
        name: String,
        after: Option<String>,
        limit: Option<u32>,
    },
    Relations {
        members: Vec<Place>,
    },
    TypesNamed {
        reference: String,
        from_file: String,
    },
    MethodsNamed {
        owner: String,
        name: String,
        from_file: String,
    },
    CompletionAt {
        file: String,
        offset: u32,
    },
    SignatureHelpAt {
        file: String,
        offset: u32,
    },
    ImportableMethods {
        project_root: String,
    },
    ResolveDeclarationTypes {
        from_file: String,
        reference: String,
    },
    /// Asked with `file`, which names the open document whose kept text the
    /// host may pass; the answer reads only the text.
    DocumentSymbols {},
    /// Every project's declarations whose name matches `query`, at most
    /// `limit`: a `u32`, so that both builds take the same limits.
    WorkspaceSymbols {
        query: String,
        limit: u32,
    },
    /// A symbol by the key a `workspaceSymbols` answer gave it.
    WorkspaceSymbol {
        key: SymbolKey,
    },
    /// The declarations the name at `offset` in the text beside stands for.
    ItemsAt {
        file: String,
        offset: u32,
    },
    /// A declaration by the key an item gave it.
    ItemOf {
        key: SymbolKey,
    },
    /// What the code of the declaration a key names calls, read from the
    /// text beside, which must be the one last indexed for the key's file.
    CallsFrom {
        key: SymbolKey,
    },
    /// The calls in `file`, whose text is beside, of the method or
    /// constructor `callee` names; `family` and `platformTypes` are what
    /// `relations` answered for it. With `limit`, only that many of the
    /// name's occurrences from the `from`th are read, and the answer's
    /// `next` says where the next window starts.
    IncomingCallsIn {
        file: String,
        callee: SymbolKey,
        family: Vec<Related>,
        platform_types: Vec<String>,
        from: u32,
        limit: Option<u32>,
    },
    /// The types the type a key names directly extends or implements.
    Supertypes {
        key: SymbolKey,
    },
    /// The types that directly extend or implement the type a key names.
    Subtypes {
        key: SymbolKey,
    },
    /// The implementations of the type, method or property the name at
    /// `offset` in the text beside stands for.
    ImplementationsAt {
        file: String,
        offset: u32,
    },
    /// Whether the text beside is the one last indexed for `file`.
    HoldsText {
        file: String,
    },
    Memory,
}

#[derive(Debug, Deserialize)]
struct Place {
    file: String,
    offset: u32,
}

/// The names of the kinds of question, in the order of [`Question`].
const KINDS: &[&str] = &[
    "namesAt",
    "occurrences",
    "labelUses",
    "filesMentioning",
    "relations",
    "typesNamed",
    "methodsNamed",
    "completionAt",
    "signatureHelpAt",
    "importableMethods",
    "resolveDeclarationTypes",
    "documentSymbols",
    "workspaceSymbols",
    "workspaceSymbol",
    "itemsAt",
    "itemOf",
    "callsFrom",
    "incomingCallsIn",
    "supertypes",
    "subtypes",
    "implementationsAt",
    "holdsText",
    "memory",
];

/// Reads a question: its `kind` first, then the fields of that kind's shape.
///
/// Not a derived internally tagged `Deserialize`: that derive decodes every
/// kind in one function, which LTO makes larger with each kind. V8
/// recompiles a function this hot with its optimizing compiler, whose
/// memory grows faster than the function, and that compilation sets the
/// WebAssembly build's peak RSS. One small reader per shape keeps every
/// function small; `packages/native/test/wasm-size.test.ts` guards it.
///
/// Questions read, and refusals given, are those of the derive, which
/// `wire/tests.rs` keeps as the reference, except that a question written
/// as a JSON array instead of an object is refused.
#[allow(
    clippy::too_many_lines,
    reason = "one arm for each kind of question, as in `answer`"
)]
fn read_question(json: &str) -> serde_json::Result<Question> {
    use shapes as s;
    let Head(kind) = serde_json::from_str(json)?;
    Ok(match kind {
        "namesAt" => read(json).map(|s::At { file, offset }| Question::NamesAt { file, offset })?,
        "occurrences" => {
            let s::Occurrences {
                file,
                name,
                is_type,
                is_call,
                from,
                limit,
            } = read(json)?;
            Question::Occurrences {
                file,
                name,
                is_type,
                is_call,
                from,
                limit,
            }
        }
        "labelUses" => read(json).map(|s::InFile { file }| Question::LabelUses { file })?,
        "filesMentioning" => read(json).map(|s::FilesMentioning { name, after, limit }| {
            Question::FilesMentioning { name, after, limit }
        })?,
        "relations" => {
            read(json).map(|s::Relations { members }| Question::Relations { members })?
        }
        "typesNamed" => {
            let s::Reference {
                reference,
                from_file,
            } = read(json)?;
            Question::TypesNamed {
                reference,
                from_file,
            }
        }
        "methodsNamed" => {
            let s::MethodsNamed {
                owner,
                name,
                from_file,
            } = read(json)?;
            Question::MethodsNamed {
                owner,
                name,
                from_file,
            }
        }
        "completionAt" => {
            read(json).map(|s::At { file, offset }| Question::CompletionAt { file, offset })?
        }
        "signatureHelpAt" => {
            read(json).map(|s::At { file, offset }| Question::SignatureHelpAt { file, offset })?
        }
        "importableMethods" => read(json)
            .map(|s::ProjectRoot { project_root }| Question::ImportableMethods { project_root })?,
        "resolveDeclarationTypes" => {
            let s::Reference {
                reference,
                from_file,
            } = read(json)?;
            Question::ResolveDeclarationTypes {
                reference,
                from_file,
            }
        }
        "documentSymbols" => Question::DocumentSymbols {},
        "workspaceSymbols" => {
            read(json).map(
                |s::WorkspaceSymbols { query, limit }| Question::WorkspaceSymbols { query, limit },
            )?
        }
        "workspaceSymbol" => {
            read(json).map(|s::Keyed { key }| Question::WorkspaceSymbol { key })?
        }
        "itemsAt" => read(json).map(|s::At { file, offset }| Question::ItemsAt { file, offset })?,
        "itemOf" => read(json).map(|s::Keyed { key }| Question::ItemOf { key })?,
        "callsFrom" => read(json).map(|s::Keyed { key }| Question::CallsFrom { key })?,
        "incomingCallsIn" => {
            let s::IncomingCallsIn {
                file,
                callee,
                family,
                platform_types,
                from,
                limit,
            } = read(json)?;
            Question::IncomingCallsIn {
                file,
                callee,
                family,
                platform_types,
                from,
                limit,
            }
        }
        "supertypes" => read(json).map(|s::Keyed { key }| Question::Supertypes { key })?,
        "subtypes" => read(json).map(|s::Keyed { key }| Question::Subtypes { key })?,
        "implementationsAt" => {
            read(json).map(|s::At { file, offset }| Question::ImplementationsAt { file, offset })?
        }
        "holdsText" => read(json).map(|s::InFile { file }| Question::HoldsText { file })?,
        "memory" => Question::Memory,
        _ => return Err(serde::de::Error::unknown_variant(kind, KINDS)),
    })
}

/// Reads the fields of one shape, in a function of its own for each, so
/// that no single function decodes them all.
///
/// The derive decoded fields from content it had buffered, so their errors
/// had no position; this removes the position `serde_json` gives them. The
/// text has been read whole by [`Head`] already, so only such errors remain.
#[inline(never)]
fn read<T: DeserializeOwned>(json: &str) -> serde_json::Result<T> {
    serde_json::from_str(json).map_err(|error| {
        let message = error.to_string();
        let position = format!(" at line {} column {}", error.line(), error.column());
        serde::de::Error::custom(message.strip_suffix(&position).unwrap_or(&message))
    })
}

/// A question's `kind`, one of [`KINDS`], read from the whole text with its
/// other fields skipped, and refused as the derive refused it.
struct Head(&'static str);

impl<'de> Deserialize<'de> for Head {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(HeadVisitor)
    }
}

struct HeadVisitor;

impl<'de> serde::de::Visitor<'de> for HeadVisitor {
    type Value = Head;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("internally tagged enum Question")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Head, A::Error> {
        let mut kind = None;
        while let Some(field) = map.next_key::<HeadField>()? {
            match field {
                HeadField::Kind if kind.is_some() => {
                    return Err(serde::de::Error::duplicate_field("kind"));
                }
                HeadField::Kind => kind = Some(map.next_value::<KindName>()?.0),
                HeadField::Other => {
                    map.next_value::<serde::de::IgnoredAny>()?;
                }
            }
        }
        kind.map(Head)
            .ok_or_else(|| serde::de::Error::missing_field("kind"))
    }
}

#[derive(Deserialize)]
#[serde(field_identifier, rename_all = "lowercase")]
enum HeadField {
    Kind,
    #[serde(other)]
    Other,
}

/// A name in [`KINDS`].
struct KindName(&'static str);

impl<'de> Deserialize<'de> for KindName {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_identifier(KindNameVisitor)
    }
}

struct KindNameVisitor;

impl serde::de::Visitor<'_> for KindNameVisitor {
    type Value = KindName;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("variant identifier")
    }

    fn visit_str<E: serde::de::Error>(self, name: &str) -> Result<KindName, E> {
        KINDS
            .iter()
            .find(|&&kind| kind == name)
            .map(|&kind| KindName(kind))
            .ok_or_else(|| E::unknown_variant(name, KINDS))
    }
}

/// The fields of each shape of question; several kinds share one.
mod shapes {
    use serde::Deserialize;

    use super::{Place, Related, SymbolKey};

    #[derive(Deserialize)]
    pub(super) struct At {
        pub file: String,
        pub offset: u32,
    }

    #[derive(Deserialize)]
    pub(super) struct InFile {
        pub file: String,
    }

    #[derive(Deserialize)]
    pub(super) struct Keyed {
        pub key: SymbolKey,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct Occurrences {
        pub file: String,
        pub name: String,
        pub is_type: bool,
        #[serde(default)]
        pub is_call: bool,
        #[serde(default)]
        pub from: u32,
        #[serde(default)]
        pub limit: Option<u32>,
    }

    #[derive(Deserialize)]
    pub(super) struct FilesMentioning {
        pub name: String,
        #[serde(default)]
        pub after: Option<String>,
        #[serde(default)]
        pub limit: Option<u32>,
    }

    #[derive(Deserialize)]
    pub(super) struct Relations {
        pub members: Vec<Place>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct Reference {
        pub reference: String,
        pub from_file: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct MethodsNamed {
        pub owner: String,
        pub name: String,
        pub from_file: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct ProjectRoot {
        pub project_root: String,
    }

    #[derive(Deserialize)]
    pub(super) struct WorkspaceSymbols {
        pub query: String,
        pub limit: u32,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct IncomingCallsIn {
        pub file: String,
        pub callee: SymbolKey,
        pub family: Vec<Related>,
        pub platform_types: Vec<String>,
        #[serde(default)]
        pub from: u32,
        #[serde(default)]
        pub limit: Option<u32>,
    }
}

/// The two flags an occurrences question states its search with.
fn sought(is_type: bool, is_call: bool) -> Sought {
    if is_call {
        Sought::Call
    } else {
        is_type.into()
    }
}

/// Answers a question as JSON; `null` where there is no answer. `text` is the
/// text of the file a question at a place is about.
///
/// # Errors
///
/// When the question is not one of this module's.
pub fn answer(
    index: &WorkspaceIndex,
    schema: &dyn Schema,
    question: &str,
    text: QuestionText,
) -> serde_json::Result<String> {
    // Its own function, for the reason `read` is.
    #[inline(never)]
    fn json(answer: &impl Serialize) -> serde_json::Result<String> {
        serde_json::to_string(answer)
    }
    match read_question(question)? {
        Question::NamesAt { file, offset } => json(&index.names_at(schema, &file, text, offset)),
        Question::Occurrences {
            file,
            name,
            is_type,
            is_call,
            from,
            limit,
        } => match limit {
            None => json(&index.occurrences(schema, &file, text, &name, sought(is_type, is_call))),
            Some(limit) => json(&index.occurrences_in_window(
                schema,
                &file,
                text,
                &name,
                sought(is_type, is_call),
                Some(Window { from, limit }),
            )),
        },
        Question::LabelUses { file } => json(&index.label_uses(&file, text)),
        Question::FilesMentioning { name, after, limit } => match limit {
            None => json(&index.files_mentioning(&name)),
            Some(limit) => json(&index.files_mentioning_page(
                &name,
                after.as_deref(),
                usize::try_from(limit).unwrap_or(usize::MAX),
            )),
        },
        Question::Relations { members } => json(
            &index.relations(
                members
                    .iter()
                    .map(|place| (place.file.as_str(), place.offset)),
            ),
        ),
        Question::TypesNamed {
            reference,
            from_file,
        } => json(&index.types_named(&reference, &from_file)),
        Question::MethodsNamed {
            owner,
            name,
            from_file,
        } => json(&index.methods_named(&owner, &name, &from_file)),
        Question::CompletionAt { file, offset } => {
            json(&index.completion_at(schema, &file, text, offset))
        }
        Question::SignatureHelpAt { file, offset } => {
            json(&index.signature_help_at(schema, &file, text, offset))
        }
        Question::ImportableMethods { project_root } => {
            json(&index.importable_methods(&project_root))
        }
        Question::ResolveDeclarationTypes {
            from_file,
            reference,
        } => json(&index.resolve_declaration_types(&from_file, &reference)),
        Question::DocumentSymbols {} => json(&document_symbols(text)),
        Question::WorkspaceSymbols { query, limit } => {
            json(&index.workspace_symbols(&query, usize::try_from(limit).unwrap_or(usize::MAX)))
        }
        Question::WorkspaceSymbol { key } => json(&index.workspace_symbol(&key)),
        Question::ItemsAt { file, offset } => json(&index.items_at(schema, &file, text, offset)),
        Question::ItemOf { key } => json(&index.item_of(&key)),
        Question::CallsFrom { key } => json(&index.calls_from(schema, &key, text)),
        Question::IncomingCallsIn {
            file,
            callee,
            family,
            platform_types,
            from,
            limit,
        } => json(&index.incoming_calls_in_window(
            schema,
            &file,
            text,
            &callee,
            &family,
            &platform_types,
            limit.map(|limit| Window { from, limit }),
        )),
        Question::Supertypes { key } => json(&index.supertypes(&key)),
        Question::Subtypes { key } => json(&index.subtypes(&key)),
        Question::ImplementationsAt { file, offset } => {
            json(&index.implementations_at(schema, &file, text, offset))
        }
        Question::HoldsText { file } => json(&index.holds_text(&file, text.text())),
        Question::Memory => json(&index.memory()),
    }
}

/// Why [`answer_with_host`] gave no answer.
#[derive(Debug)]
pub enum HostError<E> {
    /// The host's callback failed.
    Host(E),
    /// The question, or an answer the host gave, was not the JSON expected.
    Json(serde_json::Error),
}

/// Answers a question as [`answer`] does, asking the host about Salesforce
/// objects through `ask`. `ask` is given a question's name (`object`,
/// `childRelationship`, `objectNames` or `childRelationshipNames`), a name
/// (`parent.relationship` for a child relationship, empty for every object)
/// and the file the name is written in, and answers as JSON or not at all.
///
/// # Errors
///
/// The first call to `ask` that failed or answered with JSON that could not be
/// decoded, even when the question went on without its answer; otherwise as
/// [`answer`].
pub fn answer_with_host<E>(
    index: &WorkspaceIndex,
    question: &str,
    text: QuestionText,
    ask: impl Fn(&str, &str, &str) -> Result<Option<String>, E>,
) -> Result<String, HostError<E>> {
    let schema = HostSchema {
        ask,
        failure: RefCell::new(None),
    };
    let answered = answer(index, &schema, question, text).map_err(HostError::Json);
    match schema.failure.into_inner() {
        Some(failure) => Err(failure),
        None => answered,
    }
}

/// The host's objects, through its callback. The first failure is kept, to
/// fail the question that met it.
struct HostSchema<F, E> {
    ask: F,
    failure: RefCell<Option<HostError<E>>>,
}

impl<F, E> HostSchema<F, E>
where
    F: Fn(&str, &str, &str) -> Result<Option<String>, E>,
{
    fn answer<T: DeserializeOwned>(&self, question: &str, name: &str, file: &str) -> Option<T> {
        let answered = (self.ask)(question, name, file)
            .map_err(HostError::Host)
            .and_then(|json| {
                json.map(|json| serde_json::from_str(&json).map_err(HostError::Json))
                    .transpose()
            });
        answered.unwrap_or_else(|failure| {
            self.failure.borrow_mut().get_or_insert(failure);
            None
        })
    }
}

impl<F, E> Schema for HostSchema<F, E>
where
    F: Fn(&str, &str, &str) -> Result<Option<String>, E>,
{
    fn object(&self, name: &str, file: &str) -> Option<SchemaObject> {
        self.answer("object", name, file)
    }

    fn child_relationship(&self, parent: &str, relationship: &str, file: &str) -> Option<String> {
        self.answer(
            "childRelationship",
            &format!("{parent}.{relationship}"),
            file,
        )
    }

    fn object_names(&self, file: &str) -> Vec<String> {
        self.answer("objectNames", "", file).unwrap_or_default()
    }

    fn child_relationship_names(&self, parent: &str, file: &str) -> Vec<String> {
        self.answer("childRelationshipNames", parent, file)
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests;
