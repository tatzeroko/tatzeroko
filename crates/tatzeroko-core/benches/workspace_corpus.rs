//! Corpus-backed indexing, query, edit and retained-capacity measurements.

#![allow(missing_docs)] // Criterion macros emit public benchmark entry points.

use std::env;
use std::fs;
use std::hint::black_box;
use std::path::{Path, PathBuf};
use std::process::Command;

use criterion::{BatchSize, Criterion, criterion_group, criterion_main};
use tatzeroko_core::semantic::lower_file;
use tatzeroko_core::semantic_db::{PackageUnit, ProjectSpec, WorkspaceIndex, WorkspaceLayout};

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

    fn isolated_edit(&self) -> (&str, String, String) {
        let (path, source) = self
            .files
            .iter()
            .find(|(_, source)| source.contains("class "))
            .expect("corpus must contain an Apex class");
        (
            path,
            format!("// benchmark edit A\n{source}"),
            format!("// benchmark edit B\n{source}"),
        )
    }

    fn body_edit(&self) -> (&str, String, String) {
        let (path, source, offset, name) =
            self.files
                .iter()
                .find_map(|(path, source)| {
                    let lowered = lower_file(path, source);
                    lowered.bodies.bodies.iter().find_map(|(key, body)| {
                        let positions = lowered.bodies.positions.get(key)?;
                        body.names.iter().zip(&positions.name_offsets).find_map(
                            |(name, &offset)| {
                                let spelling = body.symbol_text(name.name)?;
                                (spelling.len() > 2)
                                    .then(|| (path, source, offset, spelling.to_owned()))
                            },
                        )
                    })
                })
                .expect("corpus must contain a body with an identifier token");
        let byte = byte_offset_at_utf16(source, offset)
            .expect("body token offset must be a UTF-16 character boundary");
        let end = byte + name.len();
        let mut first = source.clone();
        first.replace_range(byte..end, "__tz_edit_a");
        let mut second = source.clone();
        second.replace_range(byte..end, "__tz_edit_b");
        (path, first, second)
    }

    fn declaration_edit(&self) -> (&str, String, String) {
        let (path, source, offset, old_name) = self
            .files
            .iter()
            .find_map(|(path, source)| {
                let lowered = lower_file(path, source);
                lowered
                    .declarations
                    .items
                    .types
                    .iter()
                    .find(|item| item.key.qualified_name.len() == 1)
                    .and_then(|item| {
                        Some((
                            path,
                            source,
                            *lowered.declarations.positions.types.get(&item.key)?,
                            item.key.qualified_name.last()?.clone(),
                        ))
                    })
            })
            .expect("corpus must contain a top-level type");
        let byte = byte_offset_at_utf16(source, offset)
            .expect("declaration name offset must be a UTF-16 character boundary");
        let mut renamed = source.clone();
        renamed.replace_range(byte..byte + old_name.len(), "__TzBenchRenamed");
        (path, source.clone(), renamed)
    }

    fn most_referenced_declaration(&self) -> (&str, String, String) {
        let index = self.index();
        let mut reference_counts = std::collections::HashMap::<String, usize>::new();
        for body in index.body_keys() {
            if let Some(hir) = index.body_hir(&body) {
                for token in &hir.tokens {
                    if let Some(text) = hir.symbol_text(token.text) {
                        *reference_counts.entry(text.to_owned()).or_default() += 1;
                    }
                }
            }
        }
        let mut best: Option<(String, String, usize)> = None;
        for item in index.snapshot().types {
            if item.key.qualified_name.len() != 1 {
                continue;
            }
            let Some(name) = item.key.qualified_name.last() else {
                continue;
            };
            let count = reference_counts.get(name).copied().unwrap_or_default();
            if best.as_ref().is_none_or(|(_, _, current)| count > *current) {
                best = Some((item.key.file, name.clone(), count));
            }
        }
        let (path, name, count) = best.expect("corpus must contain a top-level declaration");
        assert!(
            count > 0,
            "corpus has no body references to its declarations"
        );
        let source = self
            .files
            .iter()
            .find(|(candidate, _)| candidate == &path)
            .map(|(_, source)| source)
            .expect("declaration path must be a corpus input");
        let lowered = lower_file(&path, source);
        let item = lowered
            .declarations
            .items
            .types
            .iter()
            .find(|item| item.key.qualified_name.last() == Some(&name))
            .expect("declaration must still be present");
        let offset = lowered.declarations.positions.types[&item.key];
        let byte = byte_offset_at_utf16(source, offset).expect("type offset boundary");
        let mut renamed = source.clone();
        renamed.replace_range(byte..byte + name.len(), "__TzHubChanged");
        let alternate = renamed.replace("__TzHubChanged", "__TzHubRestored");
        let path = self
            .files
            .iter()
            .find(|(candidate, _)| candidate == &path)
            .map(|(path, _)| path.as_str())
            .expect("declaration path must be a corpus input");
        (path, renamed, alternate)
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

fn byte_offset_at_utf16(text: &str, offset: u32) -> Option<usize> {
    let mut utf16 = 0;
    for (byte, character) in text.char_indices() {
        if utf16 == offset {
            return Some(byte);
        }
        utf16 += character.len_utf16() as u32;
    }
    (utf16 == offset).then_some(text.len())
}

fn report_memory(c: &mut Criterion) {
    let workload = Workload::load();
    let baseline_process_memory = process_memory_snapshot();
    let mut index = workload.index();
    let indexed_process_memory = process_memory_snapshot();
    let memory = index.estimated_owned_capacity_breakdown();
    eprintln!(
        "workspace corpus: {} files, {} types, {} bodies",
        workload.files.len(),
        index.snapshot().types.len(),
        index.body_keys().len()
    );
    eprintln!(
        "estimated owned capacity (MiB): HIR {}, interned names {}, semantic identities {}, indexes {}, positions {}, retained syntax trees {}, cached results {}; total {}",
        format_mib(memory.body_hir_bytes),
        format_mib(memory.interned_name_bytes),
        format_mib(memory.semantic_identity_bytes),
        format_mib(memory.index_bytes),
        format_mib(memory.source_position_bytes),
        format_mib(memory.retained_syntax_tree_bytes),
        format_mib(memory.cached_result_bytes),
        format_mib(memory.total_bytes)
    );
    eprintln!(
        "process memory before/after index: allocator live {:?}, RSS {:?} (process-wide deltas; includes benchmark runtime and loaded corpus text)",
        delta_bytes(
            baseline_process_memory.allocator_live_bytes,
            indexed_process_memory.allocator_live_bytes
        ),
        delta_bytes(
            baseline_process_memory.resident_bytes,
            indexed_process_memory.resident_bytes
        )
    );
    let (hub_path, hub_first, _) = workload.most_referenced_declaration();
    let mut hub_index = workload.index();
    let hub_invalidation = hub_index
        .update_file(hub_path, &hub_first)
        .invalidated_bodies
        .len();
    let removed_bodies = index
        .remove_file(&workload.files[0].0)
        .invalidated_bodies
        .len();
    eprintln!(
        "measured invalidation sample: declaration change -> {hub_invalidation} bodies; file removal -> {removed_bodies} bodies"
    );
    c.bench_function("workspace_corpus/build", |b| {
        b.iter(|| black_box(workload.index().snapshot()));
    });
}

fn format_mib(bytes: usize) -> String {
    const MIB: usize = 1024 * 1024;
    format!("{}.{:02}", bytes / MIB, (bytes % MIB) * 100 / MIB)
}

#[derive(Default)]
struct ProcessMemorySnapshot {
    allocator_live_bytes: Option<u64>,
    resident_bytes: Option<u64>,
}

fn process_memory_snapshot() -> ProcessMemorySnapshot {
    let pid = std::process::id().to_string();
    let resident_bytes = Command::new("ps")
        .args(["-o", "rss=", "-p", &pid])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|output| output.trim().parse::<u64>().ok())
        .map(|kilobytes| kilobytes * 1024);
    let allocator_live_bytes = Command::new("heap")
        .args(["-q", &pid])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|output| {
            output
                .lines()
                .filter_map(|line| {
                    let (_, sizes) = line.rsplit_once('(')?;
                    let (bytes, _) = sizes.split_once(" bytes)")?;
                    bytes.replace(',', "").parse::<u64>().ok()
                })
                .next_back()
        });
    ProcessMemorySnapshot {
        allocator_live_bytes,
        resident_bytes,
    }
}

fn delta_bytes(before: Option<u64>, after: Option<u64>) -> Option<i64> {
    Some(i64::try_from(after?).ok()? - i64::try_from(before?).ok()?)
}

fn repeated_queries(c: &mut Criterion) {
    let workload = Workload::load();
    let index = workload.index();
    let questions: Vec<_> = index
        .snapshot()
        .types
        .into_iter()
        .filter_map(|item| {
            item.key
                .qualified_name
                .last()
                .map(|name| (item.key.file, name.clone()))
        })
        .collect();
    c.bench_function("workspace_corpus/repeated_type_queries", |b| {
        b.iter(|| {
            for (file, name) in &questions {
                black_box(index.resolve_type(file, None, name));
            }
        });
    });
}

fn isolated_edits(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, first, second) = workload.isolated_edit();
    let mut index = workload.index();
    let mut version = false;
    c.bench_function("workspace_corpus/isolated_position_edit", |b| {
        b.iter(|| {
            version = !version;
            black_box(index.update_file(path, if version { &first } else { &second }));
        });
    });
}

fn body_edits(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, first, second) = workload.body_edit();
    let mut index = workload.index();
    let mut version = false;
    c.bench_function("workspace_corpus/isolated_body_edit", |b| {
        b.iter(|| {
            version = !version;
            black_box(index.update_file(path, if version { &first } else { &second }));
        });
    });
}

fn declaration_edits(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, first, second) = workload.declaration_edit();
    let mut index = workload.index();
    let mut version = false;
    c.bench_function("workspace_corpus/declaration_change", |b| {
        b.iter(|| {
            version = !version;
            black_box(index.update_file(path, if version { &first } else { &second }));
        });
    });
}

fn dependent_invalidation(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, first, second) = workload.most_referenced_declaration();
    let mut index = workload.index();
    let mut version = false;
    c.bench_function("workspace_corpus/dependent_file_invalidation", |b| {
        b.iter(|| {
            version = !version;
            black_box(
                index
                    .update_file(path, if version { &first } else { &second })
                    .invalidated_bodies
                    .len(),
            );
        });
    });
}

fn file_removal(c: &mut Criterion) {
    let workload = Workload::load();
    let path = workload.files[0].0.clone();
    c.bench_function("workspace_corpus/file_removal", |b| {
        b.iter_batched(
            || workload.index(),
            |mut index| black_box(index.remove_file(&path)),
            BatchSize::LargeInput,
        );
    });
}

fn sustained_editing(c: &mut Criterion) {
    let workload = Workload::load();
    let (path, first, second) = workload.body_edit();
    let mut index = workload.index();
    let mut version = false;
    c.bench_function("workspace_corpus/sustained_200_edits", |b| {
        b.iter(|| {
            let mut invalidated = 0;
            for _ in 0..200 {
                version = !version;
                invalidated += index
                    .update_file(path, if version { &first } else { &second })
                    .invalidated_bodies
                    .len();
            }
            black_box(invalidated)
        });
    });
}

criterion_group!(
    benches,
    report_memory,
    repeated_queries,
    isolated_edits,
    body_edits,
    declaration_edits,
    dependent_invalidation,
    file_removal,
    sustained_editing
);
criterion_main!(benches);
