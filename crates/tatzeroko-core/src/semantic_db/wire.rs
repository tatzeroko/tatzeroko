//! Questions and answers as JSON, for hosts across a language boundary: both
//! bindings pass them on unread, so every build answers alike.

use std::cell::RefCell;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::callers::Window;
use super::outline::document_symbols;
use super::schema::{Schema, SchemaObject};
use super::{QuestionText, Related, SymbolKey, WorkspaceIndex};

/// A question, by the name of the method that answers it. The text it is
/// about, if any, is passed beside it.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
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
        #[serde(default)]
        from: u32,
        #[serde(default)]
        limit: Option<u32>,
    },
    LabelUses {
        file: String,
    },
    /// Without `limit`, every file; with it, a page of the files whose
    /// paths sort after `after`.
    FilesMentioning {
        name: String,
        #[serde(default)]
        after: Option<String>,
        #[serde(default)]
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
        #[serde(default)]
        from: u32,
        #[serde(default)]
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
    fn json(answer: &impl Serialize) -> serde_json::Result<String> {
        serde_json::to_string(answer)
    }
    match serde_json::from_str(question)? {
        Question::NamesAt { file, offset } => json(&index.names_at(schema, &file, text, offset)),
        Question::Occurrences {
            file,
            name,
            is_type,
            from,
            limit,
        } => match limit {
            None => json(&index.occurrences(schema, &file, text, &name, is_type)),
            Some(limit) => json(&index.occurrences_in_window(
                schema,
                &file,
                text,
                &name,
                is_type,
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
