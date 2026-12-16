//! Position-free identities for declarations in the semantic engine.
//!
//! Positions belong in a separate source map: inserting text before a
//! declaration must not change the identity used by semantic dependencies.

/// Identity of a type declaration within a source file.
///
/// `qualified_name` is ordered from the outermost type to the innermost type.
/// A rename or file move changes this key; moving text within the file does
/// not.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypeKey {
    /// Normalized project-relative source path.
    pub file: String,
    /// Type name path, including enclosing types.
    pub qualified_name: Vec<String>,
}

impl TypeKey {
    /// Creates a type identity without source-position information.
    #[must_use]
    pub fn new(file: impl Into<String>, qualified_name: Vec<String>) -> Self {
        Self {
            file: file.into(),
            qualified_name,
        }
    }
}

/// The declaration category distinguishes same-named members of unlike kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MemberKind {
    /// A method declaration.
    Method,
    /// A constructor declaration.
    Constructor,
    /// A field declaration.
    Field,
    /// A property declaration.
    Property,
    /// An enum value.
    EnumValue,
}

/// Identity of a member within its owning type.
///
/// `ordinal` disambiguates declarations with the same kind and name, such as
/// overloads. Inserting an earlier same-name member can therefore change later
/// ordinals.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MemberKey {
    /// Owning type identity.
    pub owner: TypeKey,
    /// Declaration category.
    pub kind: MemberKind,
    /// Name as represented by the semantic layer.
    pub name: String,
    /// Zero-based ordinal among members with this owner, kind and name.
    pub ordinal: u32,
}

impl MemberKey {
    /// Creates a member identity without source-position information.
    #[must_use]
    pub fn new(owner: TypeKey, kind: MemberKind, name: impl Into<String>, ordinal: u32) -> Self {
        Self {
            owner,
            kind,
            name: name.into(),
            ordinal,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{MemberKey, MemberKind, TypeKey};

    #[test]
    fn type_identity_does_not_depend_on_source_position() {
        let before_move = TypeKey::new("classes/Order.cls", vec!["Order".into()]);
        let after_move = TypeKey::new("classes/Order.cls", vec!["Order".into()]);

        assert_eq!(before_move, after_move);
    }

    #[test]
    fn member_identity_includes_owner_kind_name_and_overload_ordinal() {
        let owner = TypeKey::new("classes/Order.cls", vec!["Order".into()]);
        let first = MemberKey::new(owner.clone(), MemberKind::Method, "save", 0);
        let second = MemberKey::new(owner.clone(), MemberKind::Method, "save", 1);
        let field = MemberKey::new(owner, MemberKind::Field, "save", 0);

        assert_ne!(first, second);
        assert_ne!(first, field);
    }
}
