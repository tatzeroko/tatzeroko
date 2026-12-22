//! Questions and answers as JSON, for hosts across a language boundary: both
//! bindings pass them on unread, so every build answers alike.

use serde::{Deserialize, Serialize};

use super::QuestionText;
use super::WorkspaceIndex;
use super::schema::Schema;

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
    Occurrences {
        file: String,
        name: String,
        is_type: bool,
    },
    LabelUses {
        file: String,
    },
    FilesMentioning {
        name: String,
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
        } => json(&index.occurrences(schema, &file, text, &name, is_type)),
        Question::LabelUses { file } => json(&index.label_uses(&file, text)),
        Question::FilesMentioning { name } => json(&index.files_mentioning(&name)),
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
        Question::Memory => json(&index.memory()),
    }
}
