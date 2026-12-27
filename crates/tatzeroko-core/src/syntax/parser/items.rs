//! Declarations: files, types, members, parameters, types references.

use super::{Kw, Parser, exprs, stmts};
use crate::syntax::kinds::SyntaxKind::{
    ACCESSOR, ANNOTATION, ANNOTATION_ARGS, AT, CLASS_BODY, CLASS_DECL, COMMA, CONSTRUCTOR_DECL,
    DECLARATOR, DOT, EMPTY_MEMBER, ENUM_BODY, ENUM_DECL, EOF, EQ, ERROR, EXTENDS_CLAUSE,
    FIELD_DECL, IDENT, IMPLEMENTS_CLAUSE, INITIALIZER, INTERFACE_DECL, L_BRACE, L_BRACK, L_PAREN,
    LT, METHOD_DECL, MODIFIERS, PARAM, PARAM_LIST, PROPERTY_DECL, R_BRACE, R_BRACK, R_PAREN, SEMI,
    SOURCE_FILE, TRIGGER_DECL, TRIGGER_EVENTS, TYPE_ARGS, TYPE_PARAMS, TYPE_REF,
};

pub(super) fn source_file(p: &mut Parser) {
    let m = p.start();
    while !p.at_eof() {
        let before = p.pos();
        top_level_item(p);
        if p.pos() == before {
            p.err_and_bump("unexpected token at top level");
        }
    }
    m.complete(p, SOURCE_FILE);
}

/// A type declaration, or (anonymous Apex saved as a class file) a member or statement.
fn top_level_item(p: &mut Parser) {
    if p.at(R_BRACE) {
        p.err_and_bump("unmatched '}'");
        return;
    }
    if p.at_kw(Kw::Trigger) && p.nth(1) == IDENT {
        trigger_decl(p);
        return;
    }
    if starts_member(p) {
        member(p);
    } else {
        stmts::statement(p);
    }
}

/// Whether the tokens ahead read as a declaration rather than a statement.
fn starts_member(p: &Parser) -> bool {
    let mut i = p.pos();
    // Modifiers and annotations.
    loop {
        if p.kind_at(i) == AT {
            return true;
        }
        if is_modifier(p.kw_at(i)) && p.kw_at(i) != Kw::Final {
            return true;
        }
        if p.kw_at(i) == Kw::Final {
            i += 1;
            continue;
        }
        break;
    }
    if matches!(p.kw_at(i), Kw::Class | Kw::Interface | Kw::Enum) {
        return true;
    }
    // `Type name (` is a method; anything else is left to statements.
    if let Some(end) = exprs::scan_type(p, i) {
        return p.kind_at(end) == IDENT && p.kind_at(end + 1) == L_PAREN && p.kw_at(i) != Kw::New;
    }
    false
}

pub(super) fn is_modifier(kw: Kw) -> bool {
    matches!(
        kw,
        Kw::Public
            | Kw::Private
            | Kw::Protected
            | Kw::Global
            | Kw::Static
            | Kw::Final
            | Kw::Abstract
            | Kw::Virtual
            | Kw::Override
            | Kw::Transient
            | Kw::Testmethod
            | Kw::Webservice
    )
}

/// Most tokens an annotation's arguments may span in the lookahead of
/// [`starts_declaration`]; longer ones are not taken as a declaration.
const MAX_ANNOTATION_SCAN: usize = 256;

/// Whether a member declaration starts here: annotations and modifiers, at
/// least one of which cannot appear inside a body, then a type keyword and a
/// name, a constructor, or a type and a member name.
///
/// Inside a body this is what says a `}` is missing. A lone `@` or modifier
/// word is not enough: a stray one would close the body early, and the
/// body's own `}` would then close the type, losing every later member.
pub(super) fn starts_declaration(p: &Parser) -> bool {
    let mut i = p.pos();
    let mut is_member_only = false;
    loop {
        if p.kind_at(i) == AT && p.kind_at(i + 1) == IDENT {
            i += 2;
            while p.kind_at(i) == DOT && p.kind_at(i + 1) == IDENT {
                i += 2;
            }
            if p.kind_at(i) == L_PAREN {
                let limit = i + MAX_ANNOTATION_SCAN;
                let mut depth = 0u32;
                loop {
                    match p.kind_at(i) {
                        L_PAREN => depth += 1,
                        R_PAREN => {
                            depth -= 1;
                            if depth == 0 {
                                i += 1;
                                break;
                            }
                        }
                        EOF | L_BRACE | R_BRACE | SEMI => return false,
                        _ => {}
                    }
                    i += 1;
                    if i >= limit {
                        return false;
                    }
                }
            }
            is_member_only = true;
            continue;
        }
        let kw = p.kw_at(i);
        if matches!(kw, Kw::With | Kw::Without | Kw::Inherited) && p.kw_at(i + 1) == Kw::Sharing {
            i += 2;
            is_member_only = true;
            continue;
        }
        if is_modifier(kw) {
            // `final` and `static` are also read inside bodies.
            is_member_only |= !matches!(kw, Kw::Final | Kw::Static | Kw::Transient);
            i += 1;
            continue;
        }
        break;
    }
    if !is_member_only {
        return false;
    }
    if matches!(p.kw_at(i), Kw::Class | Kw::Interface | Kw::Enum) {
        return p.kind_at(i + 1) == IDENT;
    }
    if p.kind_at(i) == IDENT && p.kind_at(i + 1) == L_PAREN {
        return true;
    }
    exprs::scan_type(p, i).is_some_and(|end| {
        p.kind_at(end) == IDENT
            && matches!(p.kind_at(end + 1), L_PAREN | L_BRACE | EQ | SEMI | COMMA)
    })
}

/// Modifiers and annotations; no node when there are none.
fn modifiers(p: &mut Parser) {
    let sharing = |p: &Parser| {
        matches!(p.nth_kw(0), Kw::With | Kw::Without | Kw::Inherited) && p.nth_kw(1) == Kw::Sharing
    };
    if !(p.at(AT) || is_modifier(p.nth_kw(0)) || sharing(p)) {
        return;
    }
    let m = p.start();
    loop {
        if p.at(AT) {
            annotation(p);
        } else if is_modifier(p.nth_kw(0)) {
            p.bump();
        } else if sharing(p) {
            p.bump();
            p.bump();
        } else {
            break;
        }
    }
    m.complete(p, MODIFIERS);
}

fn annotation(p: &mut Parser) {
    let m = p.start();
    p.bump(); // @
    if p.expect(IDENT, "expected annotation name") {
        while p.at(DOT) && p.nth(1) == IDENT {
            p.bump();
            p.bump();
        }
    }
    if p.at(L_PAREN) {
        opaque_group(p, ANNOTATION_ARGS);
    }
    m.complete(p, ANNOTATION);
}

/// A parenthesised group kept as tokens: `(` ... `)`, balanced, iterative.
fn opaque_group(p: &mut Parser, kind: crate::syntax::kinds::SyntaxKind) {
    let m = p.start();
    p.bump();
    let mut depth = 1u32;
    while !p.at_eof() {
        match p.current() {
            L_PAREN => depth += 1,
            R_PAREN => {
                depth -= 1;
                if depth == 0 {
                    p.bump();
                    break;
                }
            }
            SEMI | L_BRACE | R_BRACE => {
                p.error("expected ')'");
                break;
            }
            _ => {}
        }
        p.bump();
    }
    m.complete(p, kind);
}

fn trigger_decl(p: &mut Parser) {
    let m = p.start();
    p.bump(); // trigger
    p.bump(); // name
    if !p.eat_kw(Kw::On) {
        p.error("expected 'on'");
    }
    if !p.eat(IDENT) {
        p.error("expected object name");
    }
    if p.at(L_PAREN) {
        opaque_group(p, TRIGGER_EVENTS);
    } else {
        p.error("expected trigger events");
    }
    if p.at(L_BRACE) {
        stmts::block(p);
    } else {
        p.error("expected trigger body");
    }
    m.complete(p, TRIGGER_DECL);
}

/// One member of a class body (or a top-level declaration).
pub(super) fn member(p: &mut Parser) {
    if p.at(SEMI) {
        let m = p.start();
        p.bump();
        m.complete(p, EMPTY_MEMBER);
        return;
    }
    let m = p.start();
    modifiers(p);
    match p.nth_kw(0) {
        Kw::Class | Kw::Interface | Kw::Enum => {
            type_decl(p, m);
            return;
        }
        _ => {}
    }
    if p.at(L_BRACE) {
        stmts::block(p);
        m.complete(p, INITIALIZER);
        return;
    }
    // Constructor: `Name(`.
    if p.at(IDENT) && p.nth(1) == L_PAREN {
        p.bump();
        param_list(p);
        body_or_semi(p);
        m.complete(p, CONSTRUCTOR_DECL);
        return;
    }
    if !type_ref(p) {
        if p.at(R_BRACE) || p.at_eof() {
            m.complete(p, ERROR);
            p.error("expected member");
            return;
        }
        p.error("expected member");
        p.bump();
        m.complete(p, ERROR);
        return;
    }
    // A reserved word is the next member's start, never this one's name.
    if !p.at(IDENT) || super::is_reserved_name(p.nth_kw(0)) {
        p.error("expected member name");
        p.eat(SEMI);
        m.complete(p, FIELD_DECL);
        return;
    }
    match p.nth(1) {
        L_PAREN => {
            p.bump();
            param_list(p);
            body_or_semi(p);
            m.complete(p, METHOD_DECL);
        }
        L_BRACE => {
            p.bump();
            property_body(p);
            m.complete(p, PROPERTY_DECL);
        }
        _ => {
            declarator(p);
            while p.eat(COMMA) {
                declarator(p);
            }
            p.expect(SEMI, "expected ';'");
            m.complete(p, FIELD_DECL);
        }
    }
}

fn body_or_semi(p: &mut Parser) {
    if p.at(L_BRACE) {
        stmts::block(p);
    } else if !p.eat(SEMI) {
        p.error("expected body or ';'");
    }
}

fn property_body(p: &mut Parser) {
    p.bump(); // {
    while !p.at(R_BRACE) && !p.at_eof() {
        let m = p.start();
        modifiers(p);
        if matches!(p.nth_kw(0), Kw::Get | Kw::Set) {
            p.bump();
            body_or_semi(p);
            m.complete(p, ACCESSOR);
        } else {
            m.abandon(p);
            if starts_declaration(p) {
                p.error("expected '}'");
                return;
            }
            p.err_and_bump("expected 'get' or 'set'");
        }
    }
    p.expect(R_BRACE, "expected '}'");
}

pub(super) fn declarator(p: &mut Parser) {
    let m = p.start();
    if super::is_reserved_name(p.nth_kw(0)) {
        p.error("expected name");
    } else {
        p.expect(IDENT, "expected name");
    }
    if p.eat(EQ) && exprs::expr(p).is_none() {
        p.error("expected expression");
    }
    m.complete(p, DECLARATOR);
}

fn type_decl(p: &mut Parser, m: super::Marker) {
    let kw = p.nth_kw(0);
    p.bump();
    p.expect(IDENT, "expected type name");
    if p.at(LT) {
        let t = p.start();
        exprs::type_args_into(p);
        t.complete(p, TYPE_PARAMS);
    }
    if kw == Kw::Enum {
        enum_body(p);
        m.complete(p, ENUM_DECL);
        return;
    }
    if p.at_kw(Kw::Extends) {
        let e = p.start();
        p.bump();
        type_ref(p);
        while p.eat(COMMA) {
            type_ref(p);
        }
        e.complete(p, EXTENDS_CLAUSE);
    }
    if p.at_kw(Kw::Implements) {
        let e = p.start();
        p.bump();
        type_ref(p);
        while p.eat(COMMA) {
            type_ref(p);
        }
        e.complete(p, IMPLEMENTS_CLAUSE);
    }
    class_body(p);
    m.complete(
        p,
        if kw == Kw::Class {
            CLASS_DECL
        } else {
            INTERFACE_DECL
        },
    );
}

fn class_body(p: &mut Parser) {
    if !p.at(L_BRACE) {
        p.error("expected '{'");
        return;
    }
    if !p.enter() {
        p.skip_balanced("nesting too deep", true, &[]);
        return;
    }
    let m = p.start();
    p.bump();
    while !p.at(R_BRACE) && !p.at_eof() {
        let before = p.pos();
        member(p);
        if p.pos() == before {
            p.err_and_bump("unexpected token in class body");
        }
    }
    p.expect(R_BRACE, "expected '}'");
    m.complete(p, CLASS_BODY);
    p.leave();
}

fn enum_body(p: &mut Parser) {
    if !p.at(L_BRACE) {
        p.error("expected '{'");
        return;
    }
    let m = p.start();
    p.bump();
    while !p.at(R_BRACE) && !p.at_eof() {
        if p.at(IDENT) || p.at(COMMA) {
            p.bump();
        } else if p.at(SEMI) || starts_declaration(p) {
            p.error("expected '}'");
            break;
        } else {
            p.err_and_bump("unexpected token in enum");
        }
    }
    p.expect(R_BRACE, "expected '}'");
    m.complete(p, ENUM_BODY);
}

pub(super) fn param_list(p: &mut Parser) {
    let m = p.start();
    p.bump(); // (
    while !p.at(R_PAREN) && !p.at_eof() {
        if matches!(p.current(), L_BRACE | R_BRACE | SEMI) {
            break;
        }
        // An unclosed list ends where the next member starts: no parameter
        // starts with a reserved word but `final`, an annotation, or a type
        // and a name followed by `(`.
        if (p.nth_kw(0) != Kw::Final && super::is_reserved_name(p.nth_kw(0)))
            || starts_declaration(p)
            || exprs::scan_type(p, p.pos())
                .is_some_and(|end| p.kind_at(end) == IDENT && p.kind_at(end + 1) == L_PAREN)
        {
            break;
        }
        let before = p.pos();
        param(p);
        if !p.at(R_PAREN) && !p.expect(COMMA, "expected ',' or ')'") && p.pos() == before {
            p.err_and_bump("unexpected token in parameters");
        }
    }
    p.expect(R_PAREN, "expected ')'");
    m.complete(p, PARAM_LIST);
}

pub(super) fn param(p: &mut Parser) {
    let m = p.start();
    modifiers(p);
    if type_ref(p) {
        if super::is_reserved_name(p.nth_kw(0)) {
            p.error("expected parameter name");
        } else {
            p.expect(IDENT, "expected parameter name");
        }
    }
    m.complete(p, PARAM);
}

/// `Name(.Name)*<Args>?([])*` as a `TYPE_REF`; false (nothing consumed) if no name.
///
/// A reserved statement word is not a name: while `new Map<String,` is being
/// typed, the `try {` or `if (` after it must stay a statement.
pub(super) fn type_ref(p: &mut Parser) -> bool {
    if !p.at(IDENT) || stmts::is_statement_keyword(p.nth_kw(0)) {
        p.error("expected type");
        return false;
    }
    let m = p.start();
    p.bump();
    while p.at(DOT) && p.nth(1) == IDENT {
        p.bump();
        p.bump();
    }
    if p.at(LT) {
        let a = p.start();
        exprs::type_args_into(p);
        a.complete(p, TYPE_ARGS);
    }
    while p.at(L_BRACK) && p.nth(1) == R_BRACK {
        p.bump();
        p.bump();
    }
    m.complete(p, TYPE_REF);
    true
}
