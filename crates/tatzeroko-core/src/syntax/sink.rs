//! Turns parser events plus raw tokens (trivia included) into calls on a
//! [`Sink`]. Every raw token is passed exactly once, in order, so any sink
//! that keeps tokens is lossless. Trivia goes to the innermost node that is
//! open when it is reached; a new node starts after the trivia before it.

use crate::syntax::kinds::SyntaxKind;
use crate::syntax::lexer::Lexed;
use crate::syntax::parser::{Event, Input};

pub trait Sink {
    fn start_node(&mut self, kind: SyntaxKind);
    /// A token covering bytes `start..end` of the text.
    fn token(&mut self, kind: SyntaxKind, start: u32, end: u32);
    fn finish_node(&mut self);
}

pub fn drive<S: Sink>(lexed: &Lexed, input: &Input, events: &mut [Event], sink: &mut S) {
    let mut raw = 0usize;
    let mut depth = 0u32;
    let mut parents: Vec<SyntaxKind> = Vec::new();
    let flush = |raw: &mut usize, sink: &mut S| {
        while *raw < lexed.len() && lexed.kinds[*raw].is_trivia() {
            sink.token(
                lexed.kinds[*raw],
                lexed.starts[*raw],
                lexed.starts[*raw + 1],
            );
            *raw += 1;
        }
    };
    for i in 0..events.len() {
        match std::mem::replace(&mut events[i], Event::Tombstone) {
            Event::Start {
                kind,
                forward_parent,
            } => {
                parents.clear();
                parents.push(kind);
                let mut fp = forward_parent;
                let mut j = i;
                while fp != 0 {
                    j += fp as usize;
                    match std::mem::replace(&mut events[j], Event::Tombstone) {
                        Event::Start {
                            kind,
                            forward_parent,
                        } => {
                            parents.push(kind);
                            fp = forward_parent;
                        }
                        _ => unreachable!(),
                    }
                }
                for &k in parents.iter().rev() {
                    if depth > 0 {
                        flush(&mut raw, sink);
                    }
                    sink.start_node(k);
                    depth += 1;
                }
            }
            Event::Finish => {
                depth -= 1;
                if depth == 0 {
                    flush(&mut raw, sink);
                }
                sink.finish_node();
            }
            Event::Token { kind, n } => {
                flush(&mut raw, sink);
                let first = raw;
                let _ = input; // tokens of the input map 1:1 to non-trivia raw tokens
                raw += n as usize;
                sink.token(kind, lexed.starts[first], lexed.starts[raw]);
            }
            Event::Tombstone => {}
        }
    }
}
