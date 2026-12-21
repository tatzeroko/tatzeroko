//! Inline SOQL and SOSL in `[ ... ]`. Query words stay plain tokens (never name
//! references), clauses and subqueries are nodes, and each bind (`:expr`) is
//! an Apex expression. SOSL is opaque apart from its binds and bracket groups.

use super::{Kw, Parser, exprs, items, stmts};
use crate::syntax::kinds::SyntaxKind::{
    self, AT, BIND, COLON, EQ, IDENT, L_BRACE, L_BRACK, L_PAREN, LT, NUMBER, R_BRACE, R_BRACK,
    R_PAREN, SEMI, SOQL_CLAUSE, SOQL_EXPR, SOQL_GROUP, SOQL_SUBQUERY, SOSL_EXPR,
};

pub(super) fn query_expr(p: &mut Parser) -> super::Completed {
    let sosl = p.nth_kw(1) == Kw::Find;
    let m = p.start();
    p.bump(); // [
    body(p, R_BRACK, !sosl);
    p.expect(R_BRACK, "expected ']'");
    m.complete(p, if sosl { SOSL_EXPR } else { SOQL_EXPR })
}

fn is_clause(kw: Kw) -> bool {
    matches!(
        kw,
        Kw::Select
            | Kw::From
            | Kw::Where
            | Kw::With
            | Kw::Group
            | Kw::Having
            | Kw::Order
            | Kw::Limit
            | Kw::Offset
            | Kw::For
            | Kw::Using
    )
}

/// Whether an unclosed query ends here, where Apex resumes: at a token no
/// query holds outside its binds, such as the next statement's keyword or the
/// next member's annotations and modifiers. The queries' own `null`, `true`,
/// `false`, `ELSE` (`TYPEOF`) and `UPDATE` (`FOR UPDATE`, `UPDATE TRACKING`)
/// are not, nor is `FOR` except as `for (`. Inline SOSL quotes its terms
/// (`FIND 'Acme*'`), so no query holds `{`.
fn resumes_apex(p: &Parser) -> bool {
    match p.current() {
        L_BRACE => true,
        AT => items::starts_declaration(p),
        IDENT => match p.nth_kw(0) {
            Kw::For => p.nth(1) == L_PAREN,
            Kw::None => starts_assignment(p),
            // Words the queries share with Apex.
            Kw::Null | Kw::True | Kw::False | Kw::Else | Kw::Update => false,
            kw => stmts::is_statement_keyword(kw) || items::starts_declaration(p),
        },
        _ => false,
    }
}

/// Whether a local declaration or an assignment starts here that no query's
/// condition can be: a type with arguments and a name (`List<Contact> c =`),
/// or another query assigned (`c = [SELECT`, `Contact c = [SELECT`), as a
/// query is compared with only inside a bind.
fn starts_assignment(p: &Parser) -> bool {
    let assigns_query = |i: usize| {
        p.kind_at(i) == IDENT
            && p.kind_at(i + 1) == EQ
            && p.kind_at(i + 2) == L_BRACK
            && matches!(p.kw_at(i + 3), Kw::Select | Kw::Find)
    };
    let start = p.pos();
    if assigns_query(start) {
        return true;
    }
    exprs::scan_type(p, start).is_some_and(|end| {
        let has_arguments = (start..end).any(|i| matches!(p.kind_at(i), LT | L_BRACK));
        assigns_query(end)
            || has_arguments && p.kind_at(end) == IDENT && matches!(p.kind_at(end + 1), EQ | SEMI)
    })
}

/// Tokens up to `closer` (not consumed). An unclosed query ends before `;`,
/// `}` or where Apex resumes ([`resumes_apex`]).
fn body(p: &mut Parser, closer: SyntaxKind, clauses: bool) {
    let mut clause: Option<super::Marker> = None;
    loop {
        let k = p.current();
        if k == closer || p.at_eof() || matches!(k, SEMI | R_BRACE) {
            break;
        }
        if resumes_apex(p) {
            break;
        }
        if matches!(k, R_PAREN | R_BRACK) {
            // A closer that is not ours: a stray `)` in a query, or the `]` of an unclosed subquery.
            if closer == R_BRACK && k == R_PAREN {
                p.err_and_bump("unmatched ')' in query");
                continue;
            }
            break;
        }
        if clauses && k == IDENT && is_clause(p.nth_kw(0)) {
            if let Some(c) = clause.take() {
                c.complete(p, SOQL_CLAUSE);
            }
            clause = Some(p.start());
            p.bump();
            continue;
        }
        match k {
            COLON if p.nth(1) != NUMBER => {
                let b = p.start();
                p.bump();
                if exprs::expr_bp(p, 2).is_none() {
                    p.error("expected bind expression");
                }
                b.complete(p, BIND);
            }
            L_PAREN => {
                if !p.enter() {
                    p.skip_balanced("nesting too deep", false, &[SEMI]);
                    continue;
                }
                let subquery = clauses && p.nth_kw(1) == Kw::Select;
                let g = p.start();
                p.bump();
                body(p, R_PAREN, subquery);
                p.expect(R_PAREN, "expected ')'");
                g.complete(p, if subquery { SOQL_SUBQUERY } else { SOQL_GROUP });
                p.leave();
            }
            L_BRACK => {
                // Only SOSL nests brackets (`WITH SNIPPET[...]`-like forms); keep them balanced.
                if !p.enter() {
                    p.skip_balanced("nesting too deep", false, &[SEMI]);
                    continue;
                }
                let g = p.start();
                p.bump();
                body(p, R_BRACK, false);
                p.expect(R_BRACK, "expected ']'");
                g.complete(p, SOQL_GROUP);
                p.leave();
            }
            _ => p.bump(),
        }
    }
    if let Some(c) = clause {
        c.complete(p, SOQL_CLAUSE);
    }
}
