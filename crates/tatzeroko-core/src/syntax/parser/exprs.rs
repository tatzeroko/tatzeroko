//! Expressions: a Pratt parser with Apex (Java) precedence.

use super::{Completed, Kw, MAX_DEPTH, Parser, items, soql, stmts};
use crate::syntax::kinds::SyntaxKind::{
    self, AMP, AMP2, AMPEQ, ARG_LIST, ASSIGN_EXPR, BANG, BIN_EXPR, CALL_EXPR, CARET, CARETEQ,
    CAST_EXPR, COLON, COMMA, DOT, EOF, EQ, EQ2, EQ3, FAT_ARROW, FIELD_ASSIGN, FIELD_EXPR, GT, GTEQ,
    IDENT, INDEX_EXPR, INIT_LIST, INSTANCEOF_EXPR, L_BRACE, L_BRACK, L_PAREN, LITERAL, LT, LTEQ,
    LTGT, MAP_ENTRY, MINUS, MINUS2, MINUSEQ, NAME_REF, NEQ, NEQ2, NEW_EXPR, NUMBER, PAREN_EXPR,
    PERCENT, PERCENTEQ, PIPE, PIPE2, PIPEEQ, PLUS, PLUS2, PLUSEQ, POSTFIX_EXPR, PREFIX_EXPR, Q2,
    QDOT, QUESTION, R_BRACE, R_BRACK, R_PAREN, SEMI, SHL, SHLEQ, SHR, SHREQ, SLASH, SLASHEQ, STAR,
    STAREQ, STRING, TERNARY_EXPR, TILDE, TYPE_EXPR, USHR, USHREQ,
};

/// Lookahead bound for [`scan_type`], so `a < b < c ...` cannot make parsing quadratic.
const MAX_TYPE_SCAN: usize = 256;
/// Lookahead bound for [`is_next_statement`]; a longer argument is taken as one.
const MAX_ARGUMENT_SCAN: usize = 1024;

/// End (exclusive token index) of a type starting at token `i`, without consuming:
/// `Name(.Name)*<...>?([])*`. `None` if the tokens cannot be a type.
pub(super) fn scan_type(p: &Parser, mut i: usize) -> Option<usize> {
    if p.kind_at(i) != IDENT {
        return None;
    }
    let limit = i + MAX_TYPE_SCAN;
    i += 1;
    while p.kind_at(i) == DOT && p.kind_at(i + 1) == IDENT {
        i += 2;
    }
    if p.kind_at(i) == LT {
        let mut depth = 0u32;
        loop {
            if i >= limit {
                return None;
            }
            match p.kind_at(i) {
                // A type argument list is never empty (so `a <> .5` is not a type).
                LT if p.kind_at(i + 1) != IDENT => return None,
                LT => depth += 1,
                GT => {
                    depth -= 1;
                    if depth == 0 {
                        i += 1;
                        break;
                    }
                }
                IDENT | DOT | COMMA | L_BRACK | R_BRACK => {}
                _ => return None,
            }
            i += 1;
        }
    }
    while p.kind_at(i) == L_BRACK && p.kind_at(i + 1) == R_BRACK {
        i += 2;
    }
    Some(i)
}

/// `<T, U<V>>` (the caller wraps it in a node). `>` tokens are never joined here.
pub(super) fn type_args_into(p: &mut Parser) {
    p.bump(); // <
    if !p.enter() {
        p.error("nesting too deep");
        return;
    }
    loop {
        if !items::type_ref(p) {
            break;
        }
        if !p.eat(COMMA) {
            break;
        }
    }
    p.expect(GT, "expected '>'");
    p.leave();
}

pub(crate) fn expr(p: &mut Parser) -> Option<Completed> {
    expr_bp(p, 1)
}

/// Binding power of the binary operator at the cursor: (tree kind, raw tokens, left bp).
/// Assignment is 1, ternary 2, `??` 3, `||` 4, `&&` 5, `|` 6, `^` 7, `&` 8,
/// equality 9, relational 10, shift 11, additive 12, multiplicative 13.
fn binop(p: &Parser) -> Option<(SyntaxKind, u8, u8)> {
    let k = p.current();
    Some(match k {
        EQ | PLUSEQ | MINUSEQ | STAREQ | SLASHEQ | PERCENTEQ | AMPEQ | PIPEEQ | CARETEQ | SHLEQ => {
            (k, 1, 1)
        }
        QUESTION => (k, 1, 2),
        Q2 => (k, 1, 3),
        PIPE2 => (k, 1, 4),
        AMP2 => (k, 1, 5),
        PIPE => (k, 1, 6),
        CARET => (k, 1, 7),
        AMP => (k, 1, 8),
        EQ2 | EQ3 | NEQ | NEQ2 => (k, 1, 9),
        // `a <> b` is Apex's other inequality.
        LT if p.joint(0) && p.nth(1) == GT => (LTGT, 2, 9),
        LT | LTEQ => (k, 1, 10),
        SHL => (k, 1, 11),
        PLUS | MINUS => (k, 1, 12),
        STAR | SLASH | PERCENT => (k, 1, 13),
        GT => {
            // `>` is never joined by the lexer; join adjacent `>`/`=` here.
            let j = |n: usize, kind: SyntaxKind| p.joint(n) && p.nth(n + 1) == kind;
            if j(0, GT) {
                if j(1, GT) {
                    if j(2, EQ) {
                        (USHREQ, 4, 1)
                    } else {
                        (USHR, 3, 11)
                    }
                } else if j(1, EQ) {
                    (SHREQ, 3, 1)
                } else {
                    (SHR, 2, 11)
                }
            } else if j(0, EQ) {
                (GTEQ, 2, 10)
            } else {
                (GT, 1, 10)
            }
        }
        IDENT if p.at_kw(Kw::Instanceof) => (k, 1, 10),
        _ => return None,
    })
}

fn is_assign(k: SyntaxKind) -> bool {
    matches!(
        k,
        EQ | PLUSEQ
            | MINUSEQ
            | STAREQ
            | SLASHEQ
            | PERCENTEQ
            | AMPEQ
            | PIPEEQ
            | CARETEQ
            | SHLEQ
            | SHREQ
            | USHREQ
    )
}

pub(super) fn expr_bp(p: &mut Parser, min_bp: u8) -> Option<Completed> {
    if !p.enter() {
        p.skip_balanced("nesting too deep", false, &[SEMI, COMMA]);
        return None;
    }
    let Some(mut lhs) = unary(p) else {
        p.leave();
        return None;
    };
    let mut ops = 0u32;
    while let Some((kind, n, bp)) = binop(p) {
        if bp < min_bp {
            break;
        }
        ops += 1;
        if ops > MAX_DEPTH {
            // A chain this long would nest the tree past the limit.
            p.skip_balanced("expression too long", false, &[SEMI, COMMA]);
            break;
        }
        let m = lhs.precede(p);
        if kind == QUESTION {
            p.bump();
            if expr_bp(p, 1).is_none() {
                p.error("expected expression");
            }
            p.expect(COLON, "expected ':'");
            if expr_bp(p, 2).is_none() {
                p.error("expected expression");
            }
            lhs = m.complete(p, TERNARY_EXPR);
        } else if kind == IDENT {
            p.bump(); // instanceof
            items::type_ref(p);
            lhs = m.complete(p, INSTANCEOF_EXPR);
        } else if is_assign(kind) {
            p.bump_joined(kind, n);
            if expr_bp(p, 1).is_none() {
                p.error("expected expression");
            }
            lhs = m.complete(p, ASSIGN_EXPR);
        } else {
            p.bump_joined(kind, n);
            if expr_bp(p, bp + 1).is_none() {
                p.error("expected expression");
            }
            lhs = m.complete(p, BIN_EXPR);
        }
    }
    p.leave();
    Some(lhs)
}

/// Whether a cast's operand can start at token `i` (after `(Type)`).
fn starts_cast_operand(p: &Parser, i: usize) -> bool {
    match p.kind_at(i) {
        IDENT => !matches!(p.kw_at(i), Kw::Instanceof) && !is_soql_word(p, i),
        NUMBER | STRING | L_PAREN | BANG | TILDE => true,
        L_BRACK => matches!(p.kw_at(i + 1), Kw::Select | Kw::Find),
        _ => false,
    }
}

/// Words that end a bind expression inside a query (so `(:x) AND` is not a cast).
fn is_soql_word(p: &Parser, i: usize) -> bool {
    let b = matches!(
        p.kw_at(i),
        Kw::From
            | Kw::Where
            | Kw::Limit
            | Kw::Offset
            | Kw::Order
            | Kw::Group
            | Kw::Having
            | Kw::With
    );
    b
}

fn unary(p: &mut Parser) -> Option<Completed> {
    match p.current() {
        BANG | TILDE | MINUS | PLUS | PLUS2 | MINUS2 => {
            let m = p.start();
            p.bump();
            if expr_bp(p, 14).is_none() {
                p.error("expected expression");
            }
            Some(m.complete(p, PREFIX_EXPR))
        }
        L_PAREN => {
            let i = p.pos() + 1;
            if let Some(end) = scan_type(p, i)
                && p.kind_at(end) == R_PAREN
                && starts_cast_operand(p, end + 1)
            {
                let m = p.start();
                p.bump();
                items::type_ref(p);
                p.bump(); // )
                if expr_bp(p, 14).is_none() {
                    p.error("expected expression");
                }
                return Some(m.complete(p, CAST_EXPR));
            }
            let m = p.start();
            p.bump();
            if expr(p).is_none() {
                p.error("expected expression");
            }
            p.expect(R_PAREN, "expected ')'");
            let c = m.complete(p, PAREN_EXPR);
            Some(postfix(p, c))
        }
        _ => {
            let c = primary(p)?;
            Some(postfix(p, c))
        }
    }
}

fn primary(p: &mut Parser) -> Option<Completed> {
    match p.current() {
        // `.5`: the lexer reads `.` and `5`; the literal is joined here.
        DOT if p.joint(0) && p.nth(1) == NUMBER => {
            let m = p.start();
            p.bump_joined(NUMBER, 2);
            Some(m.complete(p, LITERAL))
        }
        NUMBER | STRING => {
            let m = p.start();
            p.bump();
            Some(m.complete(p, LITERAL))
        }
        L_BRACK => Some(soql::query_expr(p)),
        IDENT => {
            match p.nth_kw(0) {
                Kw::Null | Kw::True | Kw::False => {
                    let m = p.start();
                    p.bump();
                    return Some(m.complete(p, LITERAL));
                }
                Kw::New => return Some(new_expr(p)),
                Kw::None => {}
                // `void name` is the next method, where an expression is still
                // missing; `void.class` is an expression.
                Kw::Void if p.nth(1) == IDENT => return None,
                // The next member, where an expression is still missing.
                _ if items::starts_declaration(p) => return None,
                _ => {}
            }
            // `List<String>.class`, `String[].class`: a type in expression position.
            if matches!(p.nth(1), LT | L_BRACK)
                && let Some(end) = scan_type(p, p.pos())
                && end > p.pos() + 1
                && p.kind_at(end) == DOT
            {
                let m = p.start();
                items::type_ref(p);
                return Some(m.complete(p, TYPE_EXPR));
            }
            let m = p.start();
            p.bump();
            Some(m.complete(p, NAME_REF))
        }
        _ => None,
    }
}

fn postfix(p: &mut Parser, mut lhs: Completed) -> Completed {
    let mut ops = 0u32;
    loop {
        let k = p.current();
        if !matches!(k, DOT | QDOT | L_PAREN | L_BRACK | PLUS2 | MINUS2) {
            break;
        }
        if k == L_PAREN && !matches!(lhs.kind, NAME_REF | FIELD_EXPR) {
            break;
        }
        ops += 1;
        if ops > MAX_DEPTH {
            p.skip_balanced("expression too long", false, &[SEMI, COMMA]);
            break;
        }
        let m = lhs.precede(p);
        lhs = match k {
            DOT | QDOT => {
                p.bump();
                // While `x.` is typed above a member, `public` is not its name.
                if items::starts_declaration(p) || !p.eat(IDENT) {
                    p.error("expected member name");
                }
                m.complete(p, FIELD_EXPR)
            }
            L_PAREN => {
                arg_list(p, false);
                m.complete(p, CALL_EXPR)
            }
            L_BRACK => {
                p.bump();
                if expr(p).is_none() {
                    p.error("expected index");
                }
                p.expect(R_BRACK, "expected ']'");
                m.complete(p, INDEX_EXPR)
            }
            _ => {
                p.bump();
                m.complete(p, POSTFIX_EXPR)
            }
        };
    }
    lhs
}

/// Whether the argument starting here is the statement after an unclosed
/// argument list, as while `call(` is typed above `x.y = z;`: up to the end
/// of the list it holds an assignment outside any brackets of its own, and
/// it reaches `;` or the block's `}` before a `,` or `)`. An argument of a
/// closed list ends at `,` or `)`, so this never applies to one.
///
/// The scan stops at a `{`: a block re-parsed alone must not change what was
/// decided before it, so nothing here may depend on a block's contents. An
/// argument with braces (`new List<Id>{ a }`) is therefore taken as one.
fn is_next_statement(p: &Parser) -> bool {
    let start = p.pos();
    let mut brackets = 0u32;
    let mut assigns = false;
    for i in start..start + MAX_ARGUMENT_SCAN {
        let k = p.kind_at(i);
        match k {
            L_BRACE => return false,
            L_PAREN | L_BRACK => brackets += 1,
            R_PAREN | R_BRACK if brackets > 0 => brackets -= 1,
            R_BRACE | EOF => return assigns,
            R_PAREN | R_BRACK | COMMA if brackets == 0 => return false,
            SEMI if brackets == 0 => return assigns,
            _ if brackets == 0 && is_assign(k) && !is_greater_or_equal(p, i) => assigns = true,
            _ => {}
        }
    }
    false
}

/// Whether the `=` at `i` ends `>=`, a comparison: the lexer leaves `>`
/// alone for type arguments, so `>=` reaches the parser as `>` and `=`. After
/// two or three joined `>`, it is `>>=` or `>>>=`, an assignment.
fn is_greater_or_equal(p: &Parser, i: usize) -> bool {
    let mut greater = 0;
    while greater < i && p.kind_at(i - greater - 1) == GT && p.joint_at(i - greater - 1) {
        greater += 1;
    }
    p.kind_at(i) == EQ && greater == 1
}

/// A reserved word that starts a statement and cannot start an expression,
/// such as `return` or `if`: an argument list never holds one.
fn starts_statement_only(kw: Kw) -> bool {
    stmts::is_statement_keyword(kw)
        && !matches!(
            kw,
            Kw::New | Kw::Null | Kw::True | Kw::False | Kw::This | Kw::Super
        )
}

/// Whether the reserved word here starts the statement after an unclosed
/// argument list: one that only starts statements, followed by what its
/// statement needs (`if (`, `do {`, `switch on`). At the end of the text it
/// is a name still being typed (`Do` of `DonationSelector`), not a statement.
fn starts_statement_here(p: &Parser) -> bool {
    if !p.at(IDENT) || !starts_statement_only(p.nth_kw(0)) || p.nth(1) == EOF {
        return false;
    }
    match p.nth_kw(0) {
        Kw::If | Kw::While | Kw::For => p.nth(1) == L_PAREN,
        Kw::Do | Kw::Try => p.nth(1) == L_BRACE,
        Kw::Switch => p.nth_kw(1) == Kw::On,
        _ => true,
    }
}

/// `( args )`. In `new T(Name = value)` (sobject constructors), `Name =` is a field, not a reference.
///
/// An unclosed list ends where the next statement starts, so that a call
/// being typed does not take in the code after it ([`is_next_statement`]).
fn arg_list(p: &mut Parser, field_assignments: bool) {
    let m = p.start();
    p.bump(); // (
    loop {
        if p.at(R_PAREN) {
            break;
        }
        if matches!(p.current(), SEMI | L_BRACE | R_BRACE | EOF) {
            break;
        }
        if starts_statement_here(p) || items::starts_declaration(p) {
            break;
        }
        let is_field_assignment = field_assignments && p.at(IDENT) && p.nth(1) == EQ;
        if !is_field_assignment && is_next_statement(p) {
            break;
        }
        let before = p.pos();
        if is_field_assignment {
            let f = p.start();
            p.bump();
            p.bump();
            if expr(p).is_none() {
                p.error("expected expression");
            }
            f.complete(p, FIELD_ASSIGN);
        } else if expr(p).is_none() && p.pos() == before {
            if matches!(p.current(), COMMA) {
                p.error("expected expression");
            } else if matches!(p.current(), R_BRACK) {
                break;
            } else {
                p.err_and_bump("unexpected token in arguments");
                continue;
            }
        }
        if !p.eat(COMMA) {
            // Anything else ends the list: while typing, a missing `)` is far more
            // common than a missing `,`, and the next line is usually a new statement.
            break;
        }
    }
    p.expect(R_PAREN, "expected ')'");
    m.complete(p, ARG_LIST);
}

fn new_expr(p: &mut Parser) -> Completed {
    let m = p.start();
    p.bump(); // new
    // A reserved word is not a type: while `new` is being typed, the next
    // statement (`try {`, `if (`) follows it and must stay a statement.
    if stmts::is_statement_keyword(p.nth_kw(0)) {
        p.error("expected type");
        return m.complete(p, NEW_EXPR);
    }
    items::type_ref(p);
    match p.current() {
        L_PAREN => arg_list(p, true),
        L_BRACK => {
            p.bump();
            if !p.at(R_BRACK) {
                expr(p);
            }
            p.expect(R_BRACK, "expected ']'");
            if p.at(L_BRACE) {
                init_list(p);
            }
        }
        L_BRACE => init_list(p),
        _ => p.error("expected '(', '[' or '{'"),
    }
    m.complete(p, NEW_EXPR)
}

fn init_list(p: &mut Parser) {
    if !p.enter() {
        p.skip_balanced("nesting too deep", false, &[SEMI]);
        return;
    }
    let m = p.start();
    p.bump(); // {
    loop {
        if p.at(R_BRACE) || matches!(p.current(), SEMI | EOF) {
            break;
        }
        let before = p.pos();
        match expr(p) {
            Some(key) if p.at(FAT_ARROW) => {
                let e = key.precede(p);
                p.bump();
                if expr(p).is_none() {
                    p.error("expected value");
                }
                e.complete(p, MAP_ENTRY);
            }
            Some(_) => {}
            None => {
                if p.pos() == before && !p.at(COMMA) {
                    p.err_and_bump("unexpected token in initializer");
                    continue;
                }
            }
        }
        if !p.eat(COMMA) {
            break;
        }
    }
    p.expect(R_BRACE, "expected '}'");
    m.complete(p, INIT_LIST);
    p.leave();
}
