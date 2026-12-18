//! Host-fed Salesforce object, field and relationship facts.

use std::collections::HashMap;

use crate::positions::soql::SoqlPlace;

/// A field supplied by Salesforce metadata or a schema description.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataField {
    /// API name as written by Salesforce.
    pub name: String,
    /// Salesforce metadata type, when available.
    pub metadata_type: Option<String>,
    /// Apex type when the host can establish it.
    pub apex_type: Option<String>,
    /// Referenced object names; multiple names represent a polymorphic lookup.
    pub reference_to: Vec<String>,
    /// Parent relationship API name for a lookup field.
    pub relationship_name: Option<String>,
    /// Source metadata or describe file.
    pub file: String,
    /// UTF-16 declaration offset in `file`.
    pub offset: u32,
}

/// One host-supplied Salesforce object and its fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataObject {
    /// Object API name.
    pub name: String,
    /// Optional object metadata declaration location.
    pub file: Option<String>,
    /// UTF-16 object declaration offset when `file` is present.
    pub offset: Option<u32>,
    /// Fields by input order; names are matched case-insensitively.
    pub fields: Vec<MetadataField>,
    /// Child relationships supplied directly by describe metadata.
    pub child_relationships: Vec<MetadataChildRelationship>,
}

/// One host-supplied child relationship from a Salesforce describe result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataChildRelationship {
    /// Name used in SOQL subqueries.
    pub name: String,
    /// Child object returned by the relationship.
    pub child_object: String,
    /// Lookup field named by the describe result.
    pub field: String,
    /// Source metadata file for the relationship fact.
    pub file: String,
    /// UTF-16 source offset for the relationship fact.
    pub offset: u32,
}

/// A child relationship established by a lookup field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildRelationship {
    /// Name used in SOQL subqueries.
    pub name: String,
    /// Object containing the lookup field.
    pub child_object: String,
    /// Lookup field on the child object.
    pub field: MetadataField,
}

#[derive(Debug, Default)]
pub(super) struct MetadataIndex {
    objects: HashMap<String, MetadataObject>,
    fields: HashMap<String, HashMap<String, usize>>,
}

impl MetadataIndex {
    pub(super) fn object_names(&self) -> Vec<String> {
        let mut names: Vec<_> = self
            .objects
            .values()
            .map(|object| object.name.clone())
            .collect();
        names.sort_unstable_by_key(|name| name.to_ascii_lowercase());
        names
    }

    pub(super) fn field_names(&self, object: &str) -> Option<Vec<String>> {
        let object = self.object(object)?;
        let mut names: Vec<_> = object
            .fields
            .iter()
            .flat_map(|field| {
                field
                    .relationship_name
                    .as_ref()
                    .into_iter()
                    .chain(std::iter::once(&field.name))
            })
            .cloned()
            .collect();
        names.sort_unstable_by_key(|name| name.to_ascii_lowercase());
        names.dedup_by(|left, right| left.eq_ignore_ascii_case(right));
        Some(names)
    }

    pub(super) fn child_relationship_names(&self, parent: &str) -> Vec<String> {
        let mut names: Vec<_> = self
            .objects
            .values()
            .flat_map(|object| {
                object
                    .name
                    .eq_ignore_ascii_case(parent)
                    .then(|| {
                        object
                            .child_relationships
                            .iter()
                            .map(|relationship| relationship.name.clone())
                    })
                    .into_iter()
                    .flatten()
            })
            .chain(self.objects.values().flat_map(|object| {
                object.fields.iter().filter_map(|field| {
                    field
                        .reference_to
                        .iter()
                        .any(|target| target.eq_ignore_ascii_case(parent))
                        .then(|| field.relationship_name.clone())
                        .flatten()
                })
            }))
            .collect();
        names.sort_unstable_by_key(|name| name.to_ascii_lowercase());
        names.dedup_by(|left, right| left.eq_ignore_ascii_case(right));
        names
    }

    pub(super) fn update(&mut self, object: MetadataObject) -> Option<MetadataObject> {
        let object_key = object.name.to_ascii_lowercase();
        let mut field_index = HashMap::with_capacity(object.fields.len());
        for (index, field) in object.fields.iter().enumerate() {
            field_index.insert(field.name.to_ascii_lowercase(), index);
        }
        self.fields.insert(object_key.clone(), field_index);
        self.objects.insert(object_key, object)
    }

    pub(super) fn remove(&mut self, name: &str) -> Option<MetadataObject> {
        let key = name.to_ascii_lowercase();
        self.fields.remove(&key);
        self.objects.remove(&key)
    }

    pub(super) fn object(&self, name: &str) -> Option<&MetadataObject> {
        self.objects.get(&name.to_ascii_lowercase())
    }

    pub(super) fn field(&self, object: &str, field: &str) -> Option<&MetadataField> {
        let object_key = object.to_ascii_lowercase();
        let object = self.objects.get(&object_key)?;
        let fields = self.fields.get(&object_key)?;
        let wanted = field.to_ascii_lowercase();
        if let Some(field_index) = fields.get(&wanted) {
            return object.fields.get(*field_index);
        }
        let mut matches = object.fields.iter().filter(|candidate| {
            candidate
                .relationship_name
                .as_deref()
                .is_some_and(|name| name.eq_ignore_ascii_case(&wanted))
        });
        let found = matches.next()?;
        matches.next().is_none().then_some(found)
    }

    pub(super) fn target(field: &MetadataField) -> Option<&str> {
        let [target] = field.reference_to.as_slice() else {
            return None;
        };
        Some(target)
    }

    pub(super) fn field_type(&self, object: &str, name: &str) -> Option<String> {
        let field = self.field(object, name)?;
        if field
            .relationship_name
            .as_deref()
            .is_some_and(|relationship| relationship.eq_ignore_ascii_case(name))
        {
            let target = Self::target(field)?;
            return self.object(target).map(|object| object.name.clone());
        }
        if let Some(apex_type) = &field.apex_type {
            return Some(apex_type.clone());
        }
        let metadata_type = field.metadata_type.as_deref()?.to_ascii_lowercase();
        let apex_type = match metadata_type.as_str() {
            "text"
            | "textarea"
            | "longtextarea"
            | "html"
            | "encryptedtext"
            | "encryptedstring"
            | "email"
            | "phone"
            | "url"
            | "picklist"
            | "multipicklist"
            | "multiselectpicklist"
            | "combobox"
            | "autonumber" => "String",
            "number" | "currency" | "percent" | "double" => "Decimal",
            "int" => "Integer",
            "long" => "Long",
            "date" => "Date",
            "datetime" => "Datetime",
            "time" => "Time",
            "checkbox" | "boolean" => "Boolean",
            "id"
            | "reference"
            | "lookup"
            | "masterdetail"
            | "externallookup"
            | "metadatarelationship"
            | "hierarchy" => "Id",
            "base64" => "Blob",
            "anytype" => "Object",
            "location" => "Location",
            "address" => "Address",
            _ => return None,
        };
        Some(apex_type.to_owned())
    }

    pub(super) fn child_relationship(
        &self,
        parent: &str,
        relationship: &str,
    ) -> Option<ChildRelationship> {
        let explicit = self.objects.values().flat_map(|object| {
            object
                .child_relationships
                .iter()
                .filter(|child| {
                    child.name.eq_ignore_ascii_case(relationship)
                        && object.name.eq_ignore_ascii_case(parent)
                })
                .map(|child| ChildRelationship {
                    name: child.name.clone(),
                    child_object: child.child_object.clone(),
                    field: MetadataField {
                        name: child.field.clone(),
                        metadata_type: None,
                        apex_type: None,
                        reference_to: vec![parent.to_owned()],
                        relationship_name: Some(child.name.clone()),
                        file: child.file.clone(),
                        offset: child.offset,
                    },
                })
        });
        let mut explicit_matches: Vec<_> = explicit.collect();
        if !explicit_matches.is_empty() {
            return (explicit_matches.len() == 1).then(|| explicit_matches.remove(0));
        }

        let mut matches = self.objects.values().flat_map(|object| {
            object.fields.iter().filter_map(move |field| {
                let targets_parent = field
                    .reference_to
                    .iter()
                    .any(|target| target.eq_ignore_ascii_case(parent));
                let name_matches = field
                    .relationship_name
                    .as_deref()
                    .is_some_and(|name| name.eq_ignore_ascii_case(relationship));
                (targets_parent && name_matches).then(|| ChildRelationship {
                    name: relationship.to_owned(),
                    child_object: object.name.clone(),
                    field: field.clone(),
                })
            })
        });
        let result = matches.next()?;
        matches.next().is_none().then_some(result)
    }

    pub(super) fn soql_field(&self, place: &SoqlPlace) -> Option<(String, MetadataField)> {
        let SoqlPlace::Field {
            object,
            path,
            segment,
            parent,
        } = place
        else {
            return None;
        };
        let mut current = if let Some(parent) = parent {
            self.child_relationship(parent, object)?.child_object
        } else {
            object.clone()
        };
        for (index, name) in path.iter().enumerate() {
            let field = self.field(&current, name)?.clone();
            if index == *segment as usize {
                return Some((current, field));
            }
            Self::target(&field)?.clone_into(&mut current);
        }
        None
    }

    pub(super) fn owned_capacity_bytes(&self) -> usize {
        self.objects
            .values()
            .map(|object| {
                object.name.capacity()
                    + object.file.as_ref().map_or(0, String::capacity)
                    + object.fields.capacity() * size_of::<MetadataField>()
                    + object.child_relationships.capacity() * size_of::<MetadataChildRelationship>()
                    + object
                        .child_relationships
                        .iter()
                        .map(|relationship| {
                            relationship.name.capacity()
                                + relationship.child_object.capacity()
                                + relationship.field.capacity()
                                + relationship.file.capacity()
                        })
                        .sum::<usize>()
                    + object
                        .fields
                        .iter()
                        .map(|field| {
                            field.name.capacity()
                                + field.metadata_type.as_ref().map_or(0, String::capacity)
                                + field.apex_type.as_ref().map_or(0, String::capacity)
                                + field.file.capacity()
                                + field.reference_to.capacity() * size_of::<String>()
                                + field
                                    .reference_to
                                    .iter()
                                    .map(String::capacity)
                                    .sum::<usize>()
                                + field.relationship_name.as_ref().map_or(0, String::capacity)
                        })
                        .sum::<usize>()
            })
            .sum::<usize>()
            + self.objects.keys().map(String::capacity).sum::<usize>()
            + self
                .fields
                .iter()
                .map(|(name, fields)| {
                    name.capacity()
                        + fields.capacity() * (size_of::<String>() + size_of::<usize>())
                        + fields.keys().map(String::capacity).sum::<usize>()
                })
                .sum::<usize>()
    }
}

use std::mem::size_of;

#[cfg(test)]
mod tests {
    use super::*;

    fn field(name: &str, file: &str, reference_to: &[&str], relationship: &str) -> MetadataField {
        MetadataField {
            name: name.to_owned(),
            metadata_type: None,
            apex_type: None,
            reference_to: reference_to.iter().map(|name| (*name).to_owned()).collect(),
            relationship_name: (!relationship.is_empty()).then(|| relationship.to_owned()),
            file: file.to_owned(),
            offset: 0,
        }
    }

    #[test]
    fn fields_and_relationships_resolve_case_insensitively_and_ambiguity_is_retained() {
        let mut index = MetadataIndex::default();
        index.update(MetadataObject {
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: vec![field("Name", "/schema/Account.xml", &[], "")],
            child_relationships: Vec::new(),
        });
        index.update(MetadataObject {
            name: "Contact".to_owned(),
            file: None,
            offset: None,
            fields: vec![field(
                "AccountId",
                "/schema/Contact.xml",
                &["Account"],
                "Contacts",
            )],
            child_relationships: Vec::new(),
        });

        assert_eq!(index.field("account", "name").unwrap().name, "Name");
        let child = index.child_relationship("ACCOUNT", "contacts").unwrap();
        assert_eq!(child.child_object, "Contact");
        assert_eq!(child.field.name, "AccountId");

        index.update(MetadataObject {
            name: "Lead".to_owned(),
            file: None,
            offset: None,
            fields: vec![field(
                "AccountId",
                "/schema/Lead.xml",
                &["Account"],
                "Contacts",
            )],
            child_relationships: Vec::new(),
        });
        assert_eq!(index.child_relationship("Account", "Contacts"), None);
    }

    #[test]
    fn maps_authoritative_describe_field_types_without_guessing_unknowns() {
        let mut index = MetadataIndex::default();
        let mut fields = Vec::new();
        for (name, metadata_type) in [
            ("longText", "LongTextArea"),
            ("encrypted", "EncryptedString"),
            ("multi", "MultiSelectPicklist"),
            ("whole", "Int"),
            ("binary", "Base64"),
            ("location", "Location"),
            ("unknown", "FutureSalesforceType"),
        ] {
            fields.push(MetadataField {
                name: name.to_owned(),
                metadata_type: Some(metadata_type.to_owned()),
                apex_type: None,
                reference_to: Vec::new(),
                relationship_name: None,
                file: "/schema/Account.xml".to_owned(),
                offset: 0,
            });
        }
        index.update(MetadataObject {
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields,
            child_relationships: Vec::new(),
        });

        assert_eq!(
            index.field_type("Account", "longText").as_deref(),
            Some("String")
        );
        assert_eq!(
            index.field_type("Account", "encrypted").as_deref(),
            Some("String")
        );
        assert_eq!(
            index.field_type("Account", "multi").as_deref(),
            Some("String")
        );
        assert_eq!(
            index.field_type("Account", "whole").as_deref(),
            Some("Integer")
        );
        assert_eq!(
            index.field_type("Account", "binary").as_deref(),
            Some("Blob")
        );
        assert_eq!(
            index.field_type("Account", "location").as_deref(),
            Some("Location")
        );
        assert_eq!(index.field_type("Account", "unknown"), None);
    }
}
