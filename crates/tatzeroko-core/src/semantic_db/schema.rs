//! Salesforce objects as the host describes them, and what their fields mean
//! to Apex.
//!
//! The host reads object metadata, describes and org snapshots, and decides
//! what each project sees of them. The engine asks for one object at a time
//! through [`Schema`], only while it answers a question, and keeps the answers
//! until that question ends: nothing it holds can go stale.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use serde::Deserialize;

use super::WorkspaceIndex;
use super::resolver::TypeUse;

/// A field of an object, as the asking project names it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SchemaField {
    /// API name.
    pub name: String,
    /// Metadata type as written, such as `Text`; empty when not known.
    pub metadata_type: String,
    /// Metadata type of the field's values: for a roll-up summary what its
    /// operation gives, otherwise `metadata_type`.
    pub value_type: String,
    /// Apex type, when a describe gives it.
    pub apex_type: Option<String>,
    /// The one object a lookup refers to.
    pub reference_to: Option<String>,
    /// Whether only an org's schema snapshot knows the field.
    pub is_from_org: bool,
}

/// An object as one project sees it, its fields merged from every source.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct SchemaObject {
    /// API name.
    pub name: String,
    /// Fields in the host's order.
    pub fields: Vec<SchemaField>,
}

/// Where the engine asks about Salesforce objects. `file` is where a name is
/// written: its project decides what is visible and how names are prefixed.
pub trait Schema {
    /// An object by API name, ignoring case.
    fn object(&self, name: &str, file: &str) -> Option<SchemaObject>;
    /// The object whose records an object's child relationship reads.
    fn child_relationship(&self, parent: &str, relationship: &str, file: &str) -> Option<String>;
    /// Every object code in a file can name.
    fn object_names(&self, file: &str) -> Vec<String>;
    /// The child relationships of an object that code in a file can name.
    fn child_relationship_names(&self, parent: &str, file: &str) -> Vec<String>;
}

/// A workspace without Salesforce objects.
pub struct NoSchema;

impl Schema for NoSchema {
    fn object(&self, _: &str, _: &str) -> Option<SchemaObject> {
        None
    }

    fn child_relationship(&self, _: &str, _: &str, _: &str) -> Option<String> {
        None
    }

    fn object_names(&self, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn child_relationship_names(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }
}

/// A project of the layout, or none, with a lower-case object name.
type ObjectKey = (Option<usize>, String);

/// One question's view of the host's objects.
pub(super) struct SchemaView<'a> {
    index: &'a WorkspaceIndex,
    pub host: &'a dyn Schema,
    objects: RefCell<HashMap<ObjectKey, Option<Rc<SchemaObject>>>>,
}

impl<'a> SchemaView<'a> {
    pub fn new(index: &'a WorkspaceIndex, host: &'a dyn Schema) -> Self {
        Self {
            index,
            host,
            objects: RefCell::default(),
        }
    }

    pub fn object(&self, name: &str, file: &str) -> Option<Rc<SchemaObject>> {
        let key = (self.index.owner_of(file).project, name.to_ascii_lowercase());
        if let Some(known) = self.objects.borrow().get(&key) {
            return known.clone();
        }
        let found = self.host.object(name, file).map(Rc::new);
        self.objects.borrow_mut().insert(key, found.clone());
        found
    }

    /// Whether a type is an object the host knows.
    pub fn is_object(&self, of: &TypeUse) -> bool {
        self.object(&of.written, of.file).is_some()
    }

    /// Type of `object.name` for chained access: empty for a known field whose
    /// type is not, `None` when the object has no such field or child
    /// relationship.
    pub fn field_type(&self, object: &TypeUse, name: &str) -> Option<String> {
        let view = self.object(&object.written, object.file);
        let Some(field) = view.as_ref().and_then(|view| view.field(name)) else {
            return self
                .host
                .child_relationship(&object.written, name, object.file)
                .map(|child| format!("List<{child}>"));
        };
        if let Some(apex_type) = &field.apex_type {
            return Some(apex_type.clone());
        }
        if is_relationship(name) {
            let target = field.reference_to.as_deref().unwrap_or("SObject");
            return Some(target.to_owned());
        }
        Some(
            apex_type_of(&field.value_type)
                .unwrap_or_default()
                .to_owned(),
        )
    }

    /// The object a field leads to along a path: its lookup's, or for a
    /// described field its Apex type when that names one object.
    pub fn target(&self, field: &SchemaField, file: &str) -> Option<Rc<SchemaObject>> {
        if let Some(target) = &field.reference_to {
            return self.object(target, file);
        }
        let apex_type = field.apex_type.as_deref()?;
        let is_name = !apex_type.is_empty()
            && apex_type
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
        if !is_name || apex_type.eq_ignore_ascii_case("sobject") {
            return None;
        }
        self.object(apex_type, file)
    }
}

impl SchemaObject {
    /// A field, also reached by relationship name: `Parent__r` is the
    /// relationship of the lookup `Parent__c`.
    pub(super) fn field(&self, name: &str) -> Option<&SchemaField> {
        self.declared(name).or_else(|| {
            is_relationship(name)
                .then(|| self.declared(&format!("{}c", &name[..name.len() - 1])))
                .flatten()
        })
    }

    pub(super) fn declared(&self, name: &str) -> Option<&SchemaField> {
        self.fields
            .iter()
            .find(|field| field.name.eq_ignore_ascii_case(name))
    }
}

/// Whether a name is a custom relationship's.
fn is_relationship(name: &str) -> bool {
    name.len() >= 3 && name.is_ascii() && name[name.len() - 3..].eq_ignore_ascii_case("__r")
}

/// The Apex type of a metadata field type, when it is known.
fn apex_type_of(metadata_type: &str) -> Option<&'static str> {
    Some(match metadata_type.to_ascii_lowercase().as_str() {
        "text"
        | "textarea"
        | "longtextarea"
        | "html"
        | "email"
        | "phone"
        | "url"
        | "picklist"
        | "multiselectpicklist"
        | "encryptedtext"
        | "autonumber" => "String",
        "checkbox" => "Boolean",
        "currency" | "number" | "percent" => "Decimal",
        "date" => "Date",
        "datetime" => "Datetime",
        "time" => "Time",
        "hierarchy" | "lookup" | "masterdetail" | "metadatarelationship" => "Id",
        "location" => "Location",
        _ => return None,
    })
}
