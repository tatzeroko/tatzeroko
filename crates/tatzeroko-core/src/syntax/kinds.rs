//! Kinds of tokens and nodes, shared by both tree representations.

macro_rules! kinds {
    ($($name:ident),* $(,)?) => {
        /// A token or node kind. Tokens come first; `NODE_START` separates them from nodes.
        // The variant names are the grammar's own vocabulary; a doc comment on
        // each would only repeat it.
        #[allow(non_camel_case_types, missing_docs)]
        #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Debug)]
        #[repr(u16)]
        pub enum SyntaxKind { $($name),* }
        impl SyntaxKind {
            /// Every kind, in order.
            pub const ALL: &'static [SyntaxKind] = &[$(SyntaxKind::$name),*];
            /// The kind's name, as written above.
            #[must_use]
            pub fn name(self) -> &'static str { match self { $(SyntaxKind::$name => stringify!($name)),* } }
        }
    };
}

kinds! {
    // Trivia
    WHITESPACE, LINE_COMMENT, BLOCK_COMMENT,
    // Tokens
    ERROR_TOKEN, IDENT, NUMBER, STRING,
    L_PAREN, R_PAREN, L_BRACE, R_BRACE, L_BRACK, R_BRACK, SEMI, COMMA, DOT, AT, QUESTION, COLON,
    EQ, LT, GT, BANG, TILDE, PLUS, MINUS, STAR, SLASH, PERCENT, AMP, PIPE, CARET,
    // Compound operators the lexer joins
    EQ2, EQ3, NEQ, NEQ2, LTEQ, AMP2, PIPE2, PLUS2, MINUS2, PLUSEQ, MINUSEQ, STAREQ, SLASHEQ,
    PERCENTEQ, AMPEQ, PIPEEQ, CARETEQ, SHL, SHLEQ, QDOT, Q2, FAT_ARROW,
    // Compound operators the parser joins from adjacent `>` (so `List<List<T>>` lexes as two `>`)
    GTEQ, SHR, USHR, SHREQ, USHREQ,
    // `<>` (inequality), joined by the parser from adjacent `<` `>`
    LTGT,
    EOF,
    // Nodes
    NODE_START,
    SOURCE_FILE, ERROR,
    MODIFIERS, ANNOTATION, ANNOTATION_ARGS,
    CLASS_DECL, INTERFACE_DECL, ENUM_DECL, TRIGGER_DECL, TRIGGER_EVENTS,
    TYPE_PARAMS, EXTENDS_CLAUSE, IMPLEMENTS_CLAUSE, CLASS_BODY, ENUM_BODY,
    FIELD_DECL, METHOD_DECL, CONSTRUCTOR_DECL, PROPERTY_DECL, ACCESSOR, INITIALIZER, EMPTY_MEMBER,
    PARAM_LIST, PARAM, TYPE_REF, TYPE_ARGS, DECLARATOR,
    // Statements
    BLOCK, LOCAL_VAR_STMT, LOCAL_VAR_DECL, EXPR_STMT, IF_STMT, ELSE_IF_CLAUSE, ELSE_CLAUSE,
    WHILE_STMT, DO_STMT, FOR_STMT, FOR_EACH_STMT, TRY_STMT, CATCH_CLAUSE, FINALLY_CLAUSE,
    RETURN_STMT, THROW_STMT, BREAK_STMT, CONTINUE_STMT, SWITCH_STMT, WHEN_CLAUSE, WHEN_TYPE_PATTERN,
    DML_STMT, RUN_AS_STMT, EMPTY_STMT,
    // Expressions
    LITERAL, NAME_REF, TYPE_EXPR, PAREN_EXPR, CAST_EXPR, FIELD_EXPR, CALL_EXPR, ARG_LIST, INDEX_EXPR,
    NEW_EXPR, INIT_LIST, MAP_ENTRY, FIELD_ASSIGN, PREFIX_EXPR, POSTFIX_EXPR, BIN_EXPR, ASSIGN_EXPR,
    TERNARY_EXPR, INSTANCEOF_EXPR,
    // Embedded queries
    SOQL_EXPR, SOSL_EXPR, SOQL_CLAUSE, SOQL_SUBQUERY, SOQL_GROUP, BIND,
}

impl SyntaxKind {
    #[inline]
    #[must_use]
    /// Whitespace and comments, which the parser does not see.
    pub fn is_trivia(self) -> bool {
        matches!(
            self,
            SyntaxKind::WHITESPACE | SyntaxKind::LINE_COMMENT | SyntaxKind::BLOCK_COMMENT
        )
    }
    #[inline]
    #[must_use]
    /// Whether this is a node kind rather than a token kind.
    pub fn is_node(self) -> bool {
        self > SyntaxKind::NODE_START
    }
}
