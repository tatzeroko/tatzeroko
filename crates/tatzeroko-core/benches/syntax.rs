//! Statistical benchmarks of the core's per-file work: lexing, parsing and
//! facts extraction. Inputs: the conformance inputs, plus every Apex file
//! under `TATZEROKO_CORPORA` when it is set. The end-to-end Node harness
//! measures the same work across the boundary.
#![allow(missing_docs)]

use std::fs;
use std::hint::black_box;
use std::path::{Path, PathBuf};

use criterion::{Criterion, Throughput, criterion_group, criterion_main};
use tatzeroko_core::facts;
use tatzeroko_core::lexer::tokenize_str;
use tatzeroko_core::syntax::lexer::lex;
use tatzeroko_core::syntax::parse_tree;

fn apex_files(folder: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path
                .file_name()
                .is_some_and(|name| name != ".git" && name != "node_modules")
            {
                apex_files(&path, files);
            }
        } else if path
            .extension()
            .is_some_and(|extension| extension == "cls" || extension == "trigger")
        {
            files.push(path);
        }
    }
}

fn texts() -> Vec<String> {
    let mut files = Vec::new();
    let conformance =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/native/conformance/apex");
    apex_files(&conformance, &mut files);
    if let Ok(corpora) = std::env::var("TATZEROKO_CORPORA") {
        apex_files(Path::new(&corpora), &mut files);
    }
    files.sort();
    files
        .iter()
        .filter_map(|path| fs::read_to_string(path).ok())
        .collect()
}

fn per_file_work(c: &mut Criterion) {
    let texts = texts();
    let bytes: usize = texts.iter().map(String::len).sum();
    let mut group = c.benchmark_group(format!("{} files", texts.len()));
    group.throughput(Throughput::Bytes(bytes as u64));
    group.bench_function("core-compatible tokens", |b| {
        b.iter(|| {
            texts
                .iter()
                .map(|text| tokenize_str(black_box(text)).len())
                .sum::<usize>()
        });
    });
    group.bench_function("lossless lex", |b| {
        b.iter(|| {
            texts
                .iter()
                .map(|text| lex(black_box(text)).len())
                .sum::<usize>()
        });
    });
    group.bench_function("lex and parse", |b| {
        b.iter(|| {
            texts
                .iter()
                .map(|text| parse_tree(black_box(text)).node_count())
                .sum::<usize>()
        });
    });
    group.bench_function("facts", |b| {
        b.iter(|| {
            texts
                .iter()
                .map(|text| facts::extract(black_box(text)).types.len())
                .sum::<usize>()
        });
    });
    let parsed: Vec<_> = texts
        .iter()
        .map(|text| {
            let tree = tatzeroko_core::syntax::tree::build_tree(text, &lex(text));
            (text, tree, tatzeroko_core::syntax::Utf16Map::new(text))
        })
        .collect();
    group.bench_function("facts from a parsed tree", |b| {
        b.iter(|| {
            parsed
                .iter()
                .map(|(text, tree, utf16)| {
                    facts::extract_from(black_box(text), tree, utf16)
                        .types
                        .len()
                })
                .sum::<usize>()
        });
    });
    group.finish();
}

criterion_group!(benches, per_file_work);
criterion_main!(benches);
