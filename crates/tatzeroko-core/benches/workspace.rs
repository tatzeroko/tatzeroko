//! Workspace index construction and single-file update benchmarks.

#![allow(missing_docs)] // Criterion macros emit public benchmark entry points.

use std::hint::black_box;

use criterion::{Criterion, criterion_group, criterion_main};
use tatzeroko_core::semantic_db::{PackageUnit, ProjectSpec, WorkspaceIndex, WorkspaceLayout};

const FILE_COUNT: usize = 500;
const FILE_PREFIX: &str = "/workspace/src";

fn layout() -> WorkspaceLayout {
    WorkspaceLayout {
        projects: vec![ProjectSpec {
            root: "/workspace".into(),
            namespace: String::new(),
            units: vec![PackageUnit {
                root: FILE_PREFIX.into(),
                package_name: Some("Core".into()),
                ..PackageUnit::default()
            }],
        }],
        cross_project_apex: false,
    }
}

fn files() -> Vec<(String, String)> {
    (0..FILE_COUNT)
        .map(|index| {
            let path = format!("{FILE_PREFIX}/Type{index}.cls");
            let next = (index + 1) % FILE_COUNT;
            let source = format!(
                "public class Type{index} {{ Type{next} next; public void run() {{ Type{next}.work(); }} }}"
            );
            (path, source)
        })
        .collect()
}

fn build_workspace(c: &mut Criterion) {
    let sources = files();
    c.bench_function("workspace/build_500_files", |b| {
        b.iter(|| {
            let mut index = WorkspaceIndex::new(layout());
            for (path, source) in &sources {
                index.update_file(path, source);
            }
            black_box(index.snapshot())
        });
    });
}

fn update_with_position_free_edit(c: &mut Criterion) {
    let sources = files();
    let (changed_path, source) = &sources[FILE_COUNT / 2];
    let variants = [
        format!("{source} // whitespace edit A\n"),
        format!("{source} // whitespace edit B\n"),
    ];
    let mut index = WorkspaceIndex::from_files(
        layout(),
        sources
            .iter()
            .map(|(path, source)| (path.as_str(), source.as_str())),
    );
    let mut variant = 0;
    c.bench_function("workspace/comment_update_one_of_500_files", |b| {
        b.iter(|| {
            let report = index.update_file(changed_path, &variants[variant]);
            variant = (variant + 1) % variants.len();
            black_box(report)
        });
    });
}

fn update_one_body(c: &mut Criterion) {
    let sources = files();
    let (changed_path, source) = &sources[FILE_COUNT / 2];
    let variants = [
        source.replace(".work()", ".workAgain()"),
        source.replace(".work()", ".workOnceMore()"),
    ];
    let mut index = WorkspaceIndex::from_files(
        layout(),
        sources
            .iter()
            .map(|(path, source)| (path.as_str(), source.as_str())),
    );
    let mut variant = 0;
    c.bench_function("workspace/body_update_one_of_500_files", |b| {
        b.iter(|| {
            let report = index.update_file(changed_path, &variants[variant]);
            variant = (variant + 1) % variants.len();
            black_box(report)
        });
    });
}

criterion_group!(
    benches,
    build_workspace,
    update_with_position_free_edit,
    update_one_body
);
criterion_main!(benches);
