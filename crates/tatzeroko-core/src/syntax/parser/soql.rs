//! Inline SOQL and SOSL in `[ ... ]`. Query words stay plain tokens (never name
//! references), clauses and subqueries are nodes, and each bind (`:expr`) is
//! an Apex expression. SOSL is opaque apart from its binds and bracket groups.

use super::{Kw, Parser, exprs};
use crate::syntax::kinds::SyntaxKind::{
    self, BIND, COLON, IDENT, L_BRACK, L_PAREN, NUMBER, R_BRACE, R_BRACK, R_PAREN, SEMI,
    SOQL_CLAUSE, SOQL_EXPR, SOQL_GROUP, SOQL_SUBQUERY, SOSL_EXPR,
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

/// Tokens up to `closer` (not consumed). An unclosed query ends before `;` or `}`.
fn body(p: &mut Parser, closer: SyntaxKind, clauses: bool) {
    let mut clause: Option<super::Marker> = None;
    loop {
        let k = p.current();
        if k == closer || p.at_eof() || matches!(k, SEMI | R_BRACE) {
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
