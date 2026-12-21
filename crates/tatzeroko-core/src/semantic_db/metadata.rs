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

#[derive(Debug, Clone, Default)]
pub(super) struct MetadataIndex {
    objects: HashMap<String, MetadataObject>,
    fields: HashMap<String, HashMap<String, usize>>,
}

/// Provenance for one atomically published metadata view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataSnapshotOrigin {
    /// Snapshot cache file.
    pub file: String,
    /// Connected Salesforce organization identifier.
    pub org_id: String,
    /// Connected Salesforce user identifier.
    pub user_id: String,
    /// Monotonic cache generation.
    pub generation: u64,
    /// Capture timestamp supplied by the host.
    pub captured_at: String,
}

/// The complete metadata view visible to one project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataSnapshot {
    /// Provenance shared by every object in the snapshot.
    pub origin: MetadataSnapshotOrigin,
    /// Complete object set; replacement removes objects omitted here.
    pub objects: Vec<MetadataObject>,
}

impl MetadataSnapshot {
    pub(super) fn into_state(self) -> MetadataSnapshotState {
        let mut index = MetadataIndex::default();
        for object in self.objects {
            index.update(object);
        }
        MetadataSnapshotState {
            origin: self.origin,
            index,
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct MetadataSnapshotState {
    pub(super) origin: MetadataSnapshotOrigin,
    pub(super) index: MetadataIndex,
}

impl MetadataIndex {
    pub(super) fn merge_object(&mut self, object: &MetadataObject) -> Option<MetadataObject> {
        let key = object.name.to_ascii_lowercase();
        if !self.objects.contains_key(&key) {
            self.update(object.clone());
            return None;
        }
        let current = self.objects.get_mut(&key)?;
        let previous = current.clone();
        for field in &object.fields {
            if !current
                .fields
                .iter()
                .any(|candidate| candidate.name.eq_ignore_ascii_case(&field.name))
            {
                current.fields.push(field.clone());
            }
        }
        for relationship in &object.child_relationships {
            if !current.child_relationships.iter().any(|candidate| {
                candidate.name.eq_ignore_ascii_case(&relationship.name)
            }) {
                current.child_relationships.push(relationship.clone());
            }
        }
        let mut field_index = HashMap::with_capacity(current.fields.len());
        for (index, field) in current.fields.iter().enumerate() {
            field_index.insert(field.name.to_ascii_lowercase(), index);
        }
        self.fields.insert(key, field_index);
        Some(previous)
    }

    pub(super) fn objects(&self) -> impl Iterator<Item = &MetadataObject> {
        self.objects.values()
    }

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

    /// Resolve parent relationships in a SOQL field path to the object at its
    /// end. A polymorphic or otherwise unknown relationship is deliberately
    /// unresolved rather than guessed.
    pub(super) fn relationship_path_object(&self, object: &str, path: &[&str]) -> Option<String> {
        let mut current = object.to_owned();
        for name in path {
            let field = self.field(&current, name)?;
            Self::target(field)?.clone_into(&mut current);
            self.object(&current)?;
        }
        Some(current)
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
                    Self::target(field)
                        .is_some_and(|target| target.eq_ignore_ascii_case(parent))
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
        let found = matches.next();
        let unique = found.is_some_and(|_| matches.next().is_none());
        if unique {
            return found;
        }
        // `Parent__r` is the relationship of the lookup `Parent__c`: when no
        // declared field or unique relationship name answers it, the declared
        // field one trailing `r` earlier does, as the TypeScript index
        // resolves it (sobject-index.ts `field`).
        if wanted.ends_with("__r") {
            let swapped = format!("{}c", &wanted[..wanted.len() - 1]);
            if let Some(field_index) = fields.get(&swapped) {
                return object.fields.get(*field_index);
            }
        }
        None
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
        // A requested `Parent__r` answers the object its lookup leads to, as
        // the TypeScript index answers the field's `referenceTo`. Where TS
        // guesses `SObject` for a field that names none, and a first target
        // for a polymorphic lookup, this answers nothing rather than a guess;
        // the target must also be an object the index knows, so the next hop
        // of the chain resolves against it.
        if name.len() >= 3 && name[name.len() - 3..].eq_ignore_ascii_case("__r") {
            let target = Self::target(field)?;
            return self.object(target).map(|object| object.name.clone());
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
                let targets_parent =
                    Self::target(field).is_some_and(|target| target.eq_ignore_ascii_case(parent));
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
    fn a_relationship_suffix_resolves_through_the_declared_lookup_field() {
        let mut index = MetadataIndex::default();
        index.update(MetadataObject {
            name: "Allocation__c".to_owned(),
            file: None,
            offset: None,
            fields: vec![field(
                "General_Accounting_Unit__c",
                "/schema/Allocation__c/General_Accounting_Unit__c.field-meta.xml",
                &["General_Accounting_Unit__c"],
                "Allocations",
            )],
            child_relationships: Vec::new(),
        });
        index.update(MetadataObject {
            name: "General_Accounting_Unit__c".to_owned(),
            file: None,
            offset: None,
            fields: vec![MetadataField {
                name: "Active__c".to_owned(),
                metadata_type: Some("checkbox".to_owned()),
                apex_type: None,
                reference_to: Vec::new(),
                relationship_name: None,
                file: "/schema/General_Accounting_Unit__c/Active__c.field-meta.xml".to_owned(),
                offset: 0,
            }],
            child_relationships: Vec::new(),
        });

        // `General_Accounting_Unit__r` is neither a declared field nor the
        // field's relationship name (`Allocations`); it is the relationship
        // of the declared `General_Accounting_Unit__c`, as in the NPSP
        // Allocation case the differential recorded.
        assert_eq!(
            index
                .field("Allocation__c", "General_Accounting_Unit__r")
                .map(|field| field.name.as_str()),
            Some("General_Accounting_Unit__c")
        );
        assert_eq!(
            index
                .field_type("Allocation__c", "General_Accounting_Unit__r")
                .as_deref(),
            Some("General_Accounting_Unit__c")
        );
        // The chain continues onto the target object.
        assert_eq!(
            index
                .field_type("General_Accounting_Unit__c", "Active__c")
                .as_deref(),
            Some("Boolean")
        );
        // Lookup names are case-insensitive, as Apex is.
        assert!(
            index
                .field("allocation__c", "general_accounting_unit__R")
                .is_some()
        );
    }

    #[test]
    fn the_relationship_suffix_never_guesses_a_target() {
        let mut index = MetadataIndex::default();
        index.update(MetadataObject {
            name: "Account".to_owned(),
            file: None,
            offset: None,
            fields: vec![
                // A declared field whose own name ends in `__r` outranks the
                // swapped spelling.
                field("Owner__r", "/schema/Account.xml", &["User"], ""),
                field("Owner__c", "/schema/Account.xml", &["User"], ""),
                // A polymorphic lookup names several targets; no first one is
                // guessed.
                field("Multi__c", "/schema/Account.xml", &["User", "Contact"], ""),
                // A field naming no target gets no `SObject` guess.
                field("Plain__c", "/schema/Account.xml", &[], ""),
                // A target the index does not know answers nothing.
                field("Ghost__c", "/schema/Account.xml", &["Missing__c"], ""),
            ],
            child_relationships: Vec::new(),
        });
        index.update(MetadataObject {
            name: "User".to_owned(),
            file: None,
            offset: None,
            fields: vec![field("Name", "/schema/User.xml", &[], "")],
            child_relationships: Vec::new(),
        });

        assert_eq!(
            index
                .field("Account", "Owner__r")
                .map(|field| field.name.as_str()),
            Some("Owner__r")
        );
        assert_eq!(
            index.field_type("Account", "Owner__r").as_deref(),
            Some("User")
        );
        assert_eq!(index.field_type("Account", "Multi__r").as_deref(), None);
        assert_eq!(index.field_type("Account", "Plain__r").as_deref(), None);
        assert_eq!(index.field_type("Account", "Ghost__r").as_deref(), None);
    }

    #[test]
    fn polymorphic_lookups_never_create_child_relationships() {
        let mut index = MetadataIndex::default();
        index.update(MetadataObject {
            name: "Event".to_owned(),
            file: None,
            offset: None,
            fields: vec![field(
                "WhatId",
                "/schema/Event/WhatId.xml",
                &["Account", "Opportunity"],
                "What",
            )],
            child_relationships: Vec::new(),
        });

        // `What` is a polymorphic parent lookup, not a child relationship
        // rooted at either of its possible targets.
        assert_eq!(index.child_relationship("Account", "What"), None);
        assert_eq!(index.child_relationship("Opportunity", "What"), None);
        assert_eq!(
            index.child_relationship_names("Account"),
            Vec::<String>::new()
        );
        assert_eq!(
            index.child_relationship_names("Opportunity"),
            Vec::<String>::new()
        );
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
