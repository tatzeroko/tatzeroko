//! Indexing, editing and questions over a corpus: `TATZEROKO_CORPORA` and
//! `TATZEROKO_CORPUS` name one, or else the conformance fixtures are read.

#![allow(missing_docs)] // Criterion macros emit public benchmark entry points.

use std::env;
use std::fs;
use std::hint::black_box;
use std::path::{Path, PathBuf};

use criterion::{Criterion, criterion_group, criterion_main};
use tatzeroko_core::documents::{Change, Documents};
use tatzeroko_core::semantic_db::{
    NoSchema, PackageUnit, ProjectSpec, WorkspaceIndex, WorkspaceLayout,
};

struct Workload {
    root: String,
    files: Vec<(String, String)>,
}

impl Workload {
    fn load() -> Self {
        let root = match (
            env::var_os("TATZEROKO_CORPORA"),
            env::var_os("TATZEROKO_CORPUS"),
        ) {
            (Some(corpora), Some(corpus)) => PathBuf::from(corpora).join(corpus),
            _ => PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../packages/native/conformance/apex"),
        };
        let root = fs::canonicalize(root).expect("corpus root must exist");
        let mut paths = Vec::new();
        collect_apex_files(&root, &mut paths);
        paths.sort();
        let files = paths
            .into_iter()
            .map(|path| {
                (
                    path.to_string_lossy().into_owned(),
                    fs::read_to_string(path).expect("Apex corpus input must be readable"),
                )
            })
            .collect();
        Self {
            root: root.to_string_lossy().into_owned(),
            files,
        }
    }

    fn layout(&self) -> WorkspaceLayout {
        WorkspaceLayout {
            projects: vec![ProjectSpec {
                root: self.root.clone(),
                namespace: String::new(),
                units: vec![PackageUnit {
                    root: self.root.clone(),
                    ..PackageUnit::default()
                }],
            }],
            cross_project_apex: false,
        }
    }

    fn index(&self) -> WorkspaceIndex {
        WorkspaceIndex::from_files(
            self.layout(),
            self.files
                .iter()
                .map(|(path, source)| (path.as_str(), source.as_str())),
        )
    }

    /// The largest file, whose edits cost most.
    fn largest(&self) -> &(String, String) {
        self.files
            .iter()
            .max_by_key(|(_, source)| source.len())
            .expect("corpus must contain an Apex file")
    }
}

fn collect_apex_files(directory: &Path, files: &mut Vec<PathBuf>) {
    let entries = fs::read_dir(directory).expect("corpus directory must be readable");
    for entry in entries {
        let path = entry.expect("corpus entry must be readable").path();
        if path.is_dir() {
            let ignored = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.starts_with('.') || matches!(name, "node_modules" | "target" | "vendor")
                });
            if !ignored {
                collect_apex_files(&path, files);
            }
        } else if path.extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cls") || extension.eq_ignore_ascii_case("trigger")
        }) {
            files.push(path);
        }
    }
}

fn build(c: &mut Criterion) {
    let workload = Workload::load();
    let memory = workload.index().memory();
    eprintln!(
        "{} files; estimated bytes: names {}, declarations {}, positions {}, indexes {}, total {}",
        workload.files.len(),
        memory.name_bytes,
        memory.declaration_bytes,
        memory.position_bytes,
        memory.index_bytes,
        memory.total_bytes()
    );
    c.bench_function("workspace_corpus/build", |b| {
        b.iter(|| black_box(workload.index()));
    });
}

/// One typed character before the last closing brace, then its removal.
fn edits(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, source) = workload.largest();
    let mut index = workload.index();
    let offset = source[..source.rfind('}').expect("a type body")]
        .encode_utf16()
        .count() as u32;
    let mut documents = Documents::new(false);
    documents.open(path, 0, source.clone());
    let mut version = 0;
    let mut edit = |documents: &mut Documents, range, text| {
        version += 1;
        let changes = [Change {
            range: Some(range),
            text,
        }];
        documents.change(path, version, &changes).expect("an edit");
        index
            .update_file_from_document(path, documents)
            .expect("an open document")
    };
    c.bench_function("workspace_corpus/edit_and_undo_largest_file", |b| {
        b.iter(|| {
            black_box(edit(&mut documents, (offset, offset), ";"));
            black_box(edit(&mut documents, (offset, offset + 1), ""));
        });
    });
}

fn questions(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, source) = workload.largest();
    let index = workload.index();
    let middle = source.encode_utf16().count() as u32 / 2;
    c.bench_function("workspace_corpus/names_at_in_largest_file", |b| {
        b.iter(|| black_box(index.names_at(&NoSchema, path, source, middle)));
    });
    c.bench_function("workspace_corpus/completion_at_in_largest_file", |b| {
        b.iter(|| black_box(index.completion_at(&NoSchema, path, source, middle)));
    });
}

criterion_group!(benches, build, edits, questions);
criterion_main!(benches);
