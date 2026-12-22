//! Statements and blocks.

use super::{Kw, Parser, exprs, items};
use crate::syntax::kinds::SyntaxKind::{
    AT, BLOCK, BREAK_STMT, CALL_EXPR, CATCH_CLAUSE, COLON, COMMA, CONTINUE_STMT, DML_STMT, DO_STMT,
    DOT, ELSE_CLAUSE, ELSE_IF_CLAUSE, EMPTY_STMT, EOF, EQ, EXPR_STMT, FINALLY_CLAUSE,
    FOR_EACH_STMT, FOR_STMT, IDENT, IF_STMT, L_BRACE, L_BRACK, L_PAREN, LOCAL_VAR_DECL,
    LOCAL_VAR_STMT, LT, MODIFIERS, R_BRACE, R_PAREN, RETURN_STMT, RUN_AS_STMT, SEMI, SWITCH_STMT,
    THROW_STMT, TRY_STMT, WHEN_CLAUSE, WHEN_TYPE_PATTERN, WHILE_STMT,
};

/// `{ statements }`; returns whether the closing `}` was found.
pub(super) fn block(p: &mut Parser) -> bool {
    if !p.enter() {
        p.skip_balanced("nesting too deep", true, &[]);
        return true;
    }
    let m = p.start();
    p.bump(); // {
    while !p.at(R_BRACE) && !p.at_eof() {
        if items::starts_declaration(p) {
            break;
        }
        let before = p.pos();
        statement(p);
        if p.pos() == before {
            p.err_and_bump("unexpected token");
        }
    }
    let closed = p.expect(R_BRACE, "expected '}'");
    m.complete(p, BLOCK);
    p.leave();
    closed
}

pub(super) fn statement(p: &mut Parser) {
    if !p.enter() {
        p.skip_balanced("nesting too deep", true, &[]);
        return;
    }
    statement_inner(p);
    p.leave();
}

/// Keywords that start a statement or a primary expression; Apex reserves them
/// all, so none names a type or a variable.
pub(super) fn is_statement_keyword(kw: Kw) -> bool {
    matches!(
        kw,
        Kw::If
            | Kw::For
            | Kw::While
            | Kw::Do
            | Kw::Try
            | Kw::Return
            | Kw::Throw
            | Kw::Break
            | Kw::Continue
            | Kw::Switch
            | Kw::New
            | Kw::Else
            | Kw::Null
            | Kw::True
            | Kw::False
            | Kw::This
            | Kw::Super
            | Kw::Insert
            | Kw::Update
            | Kw::Upsert
            | Kw::Delete
            | Kw::Undelete
            | Kw::Merge
            | Kw::Catch
            | Kw::Finally
            | Kw::Instanceof
    )
}

/// Whether a local declaration starts at token `i`: `final? Type name` followed by `=`, `;`, `,`
/// or `:` (or end of input), or a generic/array type followed by a name.
fn looks_like_local(p: &Parser, mut i: usize, colon_only: bool) -> bool {
    while p.kw_at(i) == Kw::Final {
        i += 1;
    }
    if p.kind_at(i) != IDENT || is_statement_keyword(p.kw_at(i)) {
        return false;
    }
    let Some(end) = exprs::scan_type(p, i) else {
        return false;
    };
    if p.kind_at(end) != IDENT {
        return false;
    }
    let follow = p.kind_at(end + 1);
    if colon_only {
        return follow == COLON;
    }
    if matches!(follow, EQ | SEMI | COMMA | COLON | EOF | R_BRACE) {
        return true;
    }
    // `List<String> names` or `String[] names` with something unexpected after the name.
    (i..end).any(|t| matches!(p.kind_at(t), LT | L_BRACK))
}

fn final_modifier(p: &mut Parser) {
    if p.at_kw(Kw::Final) {
        let m = p.start();
        while p.eat_kw(Kw::Final) {}
        m.complete(p, MODIFIERS);
    }
}

/// `final? Type a = 1, b` without the `;`, as children of the current node.
fn local_decl_parts(p: &mut Parser) {
    final_modifier(p);
    items::type_ref(p);
    items::declarator(p);
    while p.eat(COMMA) {
        items::declarator(p);
    }
}

// One arm per kind of statement; splitting it would scatter the dispatch.
#[allow(clippy::too_many_lines)]
fn statement_inner(p: &mut Parser) {
    match p.current() {
        L_BRACE => {
            block(p);
            return;
        }
        SEMI => {
            let m = p.start();
            p.bump();
            m.complete(p, EMPTY_STMT);
            return;
        }
        R_BRACE | EOF => {
            p.error("expected statement");
            return;
        }
        // The next member, after an unfinished `if (`: a `}` is missing.
        IDENT | AT if items::starts_declaration(p) => {
            p.error("expected statement");
            return;
        }
        _ => {}
    }
    match p.nth_kw(0) {
        Kw::If => return if_stmt(p),
        Kw::While => {
            let m = p.start();
            p.bump();
            paren_cond(p);
            statement(p);
            m.complete(p, WHILE_STMT);
            return;
        }
        Kw::Do => {
            let m = p.start();
            p.bump();
            statement(p);
            if p.eat_kw(Kw::While) {
                paren_cond(p);
            } else {
                p.error("expected 'while'");
            }
            p.expect(SEMI, "expected ';'");
            m.complete(p, DO_STMT);
            return;
        }
        Kw::For => return for_stmt(p),
        Kw::Try => return try_stmt(p),
        Kw::Return | Kw::Throw => {
            let kind = if p.at_kw(Kw::Return) {
                RETURN_STMT
            } else {
                THROW_STMT
            };
            let m = p.start();
            p.bump();
            if !p.at(SEMI) && !p.at(R_BRACE) {
                exprs::expr(p);
            }
            p.expect(SEMI, "expected ';'");
            m.complete(p, kind);
            return;
        }
        Kw::Break | Kw::Continue => {
            let kind = if p.at_kw(Kw::Break) {
                BREAK_STMT
            } else {
                CONTINUE_STMT
            };
            let m = p.start();
            p.bump();
            p.expect(SEMI, "expected ';'");
            m.complete(p, kind);
            return;
        }
        Kw::Switch if p.nth_kw(1) == Kw::On => return switch_stmt(p),
        Kw::Insert | Kw::Update | Kw::Upsert | Kw::Delete | Kw::Undelete | Kw::Merge
            if !matches!(p.nth(1), EQ | DOT | SEMI) =>
        {
            return dml_stmt(p);
        }
        Kw::Else | Kw::Catch | Kw::Finally | Kw::When => {
            p.err_and_bump("unexpected keyword");
            return;
        }
        _ => {}
    }
    if looks_like_local(p, p.pos(), false) {
        let m = p.start();
        local_decl_parts(p);
        p.expect(SEMI, "expected ';'");
        m.complete(p, LOCAL_VAR_STMT);
        return;
    }
    let m = p.start();
    match exprs::expr(p) {
        None => {
            m.abandon(p);
            p.err_and_bump("expected statement");
        }
        Some(e) => {
            if e.kind == CALL_EXPR && p.at(L_BRACE) {
                // `System.runAs(user) { ... }`
                block(p);
                m.complete(p, RUN_AS_STMT);
            } else {
                p.expect(SEMI, "expected ';'");
                m.complete(p, EXPR_STMT);
            }
        }
    }
}

fn paren_cond(p: &mut Parser) {
    if !p.expect(L_PAREN, "expected '('") {
        return;
    }
    if exprs::expr(p).is_none() {
        p.error("expected condition");
    }
    p.expect(R_PAREN, "expected ')'");
}

fn if_stmt(p: &mut Parser) {
    let m = p.start();
    p.bump();
    paren_cond(p);
    statement(p);
    // `else if` chains stay flat, so 5,000 of them do not nest.
    while p.at_kw(Kw::Else) {
        let e = p.start();
        p.bump();
        if p.at_kw(Kw::If) {
            p.bump();
            paren_cond(p);
            statement(p);
            e.complete(p, ELSE_IF_CLAUSE);
        } else {
            statement(p);
            e.complete(p, ELSE_CLAUSE);
            break;
        }
    }
    m.complete(p, IF_STMT);
}

fn for_stmt(p: &mut Parser) {
    let m = p.start();
    p.bump();
    if !p.expect(L_PAREN, "expected '('") {
        statement(p);
        m.complete(p, FOR_STMT);
        return;
    }
    if looks_like_local(p, p.pos(), true) {
        final_modifier(p);
        items::type_ref(p);
        p.bump(); // name
        p.bump(); // :
        if exprs::expr(p).is_none() {
            p.error("expected expression");
        }
        p.expect(R_PAREN, "expected ')'");
        statement(p);
        m.complete(p, FOR_EACH_STMT);
        return;
    }
    if !p.at(SEMI) {
        if looks_like_local(p, p.pos(), false) {
            let d = p.start();
            local_decl_parts(p);
            d.complete(p, LOCAL_VAR_DECL);
        } else {
            expr_list(p);
        }
    }
    p.expect(SEMI, "expected ';'");
    if !p.at(SEMI) && !p.at(R_PAREN) {
        exprs::expr(p);
    }
    p.expect(SEMI, "expected ';'");
    if !p.at(R_PAREN) {
        expr_list(p);
    }
    p.expect(R_PAREN, "expected ')'");
    statement(p);
    m.complete(p, FOR_STMT);
}

fn expr_list(p: &mut Parser) {
    loop {
        if exprs::expr(p).is_none() {
            p.error("expected expression");
            break;
        }
        if !p.eat(COMMA) {
            break;
        }
    }
}

fn try_stmt(p: &mut Parser) {
    let m = p.start();
    p.bump();
    block_or_error(p);
    while p.at_kw(Kw::Catch) {
        let c = p.start();
        p.bump();
        if p.expect(L_PAREN, "expected '('") {
            items::param(p);
            p.expect(R_PAREN, "expected ')'");
        }
        block_or_error(p);
        c.complete(p, CATCH_CLAUSE);
    }
    if p.at_kw(Kw::Finally) {
        let f = p.start();
        p.bump();
        block_or_error(p);
        f.complete(p, FINALLY_CLAUSE);
    }
    m.complete(p, TRY_STMT);
}

fn block_or_error(p: &mut Parser) {
    if p.at(L_BRACE) {
        block(p);
    } else {
        p.error("expected '{'");
    }
}

fn switch_stmt(p: &mut Parser) {
    let m = p.start();
    p.bump(); // switch
    p.bump(); // on
    if exprs::expr(p).is_none() {
        p.error("expected expression");
    }
    if !p.eat(L_BRACE) {
        p.error("expected '{'");
        m.complete(p, SWITCH_STMT);
        return;
    }
    while !p.at(R_BRACE) && !p.at_eof() {
        if p.at_kw(Kw::When) {
            when_clause(p);
        } else if items::starts_declaration(p) {
            break;
        } else {
            p.err_and_bump("expected 'when'");
        }
    }
    p.expect(R_BRACE, "expected '}'");
    m.complete(p, SWITCH_STMT);
}

fn when_clause(p: &mut Parser) {
    let m = p.start();
    p.bump(); // when
    if p.at_kw(Kw::Else) {
        p.bump();
    } else if exprs::scan_type(p, p.pos())
        .is_some_and(|end| p.kind_at(end) == IDENT && p.kind_at(end + 1) == L_BRACE)
    {
        let t = p.start();
        items::type_ref(p);
        p.bump();
        t.complete(p, WHEN_TYPE_PATTERN);
    } else {
        loop {
            if p.at(IDENT) && matches!(p.nth(1), COMMA | L_BRACE) {
                p.bump(); // an enum value, not a name reference
            } else if exprs::expr(p).is_none() {
                p.error("expected value");
                break;
            }
            if !p.eat(COMMA) {
                break;
            }
        }
    }
    block_or_error(p);
    m.complete(p, WHEN_CLAUSE);
}

fn dml_stmt(p: &mut Parser) {
    let m = p.start();
    let kw = p.nth_kw(0);
    p.bump();
    // User- and system-mode DML: `insert as user records;`.
    if p.at_kw(Kw::As) && p.nth(1) == IDENT && !matches!(p.nth(2), SEMI | DOT | EQ) {
        p.bump();
        p.bump();
    }
    if exprs::expr(p).is_none() {
        p.error("expected expression");
    }
    if kw == Kw::Merge && !p.at(SEMI) {
        exprs::expr(p);
    }
    if kw == Kw::Upsert && p.at(IDENT) {
        // The external id field: a field name, not an expression.
        p.bump();
        while p.at(DOT) && p.nth(1) == IDENT {
            p.bump();
            p.bump();
        }
    }
    p.expect(SEMI, "expected ';'");
    m.complete(p, DML_STMT);
}
