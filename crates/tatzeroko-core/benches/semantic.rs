//! Reproducible microbenchmarks for semantic declaration and body lowering.

#![allow(missing_docs)] // Criterion macros emit public benchmark entry points.

use criterion::{Criterion, criterion_group, criterion_main};
use std::hint::black_box;
use tatzeroko_core::facts;
use tatzeroko_core::semantic::{lower_bodies, lower_declarations};

const SOURCE: &str =
    include_str!("../../../packages/native/conformance/apex/ContactController.cls");
const FILE: &str = "classes/ContactController.cls";

fn declarations(c: &mut Criterion) {
    let extracted = facts::extract(SOURCE);
    c.bench_function("semantic/declarations_from_facts", |b| {
        b.iter(|| lower_declarations(FILE, black_box(&extracted)));
    });
}

fn bodies(c: &mut Criterion) {
    c.bench_function("semantic/facts_parse_and_body_lowering", |b| {
        b.iter(|| lower_bodies(FILE, black_box(SOURCE)));
    });
}

criterion_group!(benches, declarations, bodies);
criterion_main!(benches);
