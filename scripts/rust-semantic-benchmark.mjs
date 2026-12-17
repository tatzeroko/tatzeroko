// Compare exact source-definition workloads on one pinned Apex corpus.
//
// First run `pnpm semantic:differential` to produce the exact-answer query
// manifest. Then run this script once per engine so process RSS/peak RSS are
// attributable to one indexed workspace:
//   node scripts/rust-semantic-benchmark.mjs NPSP typescript
//   node scripts/rust-semantic-benchmark.mjs NPSP native
//
// Wrap each command in `/usr/bin/time -l` for macOS peak resident memory.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rustWorkspaceLayout } from "./rust-semantic-workspace.mjs";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const corpus = process.argv[2];
const engine = process.argv[3];
const configuredCorpusRoot = process.argv[4];
if (!corpus || !["typescript", "native"].includes(engine)) {
	throw new Error(
		"usage: node scripts/rust-semantic-benchmark.mjs <corpus> <typescript|native> [corpus-root]",
	);
}

const differentialPath = path.join(
	repositoryRoot,
	"artifacts",
	"rust-semantic-differential.json",
);
const differential = JSON.parse(readFileSync(differentialPath, "utf8"));
const corpusReport = differential.corpora[corpus];
if (!corpusReport?.exactQueries?.length) {
	throw new Error(
		`No exact query manifest for ${corpus}; run pnpm semantic:differential first.`,
	);
}

const corpusRoot = path.resolve(
	configuredCorpusRoot ?? path.join(repositoryRoot, ".corpora", corpus),
);
const require = createRequire(import.meta.url);
const core = require(path.join(repositoryRoot, "packages/core/dist/index.js"));
const native =
	engine === "native"
		? require(path.join(repositoryRoot, "packages/native/dist/index.js"))
		: undefined;
const scanStarted = performance.now();
const scan = await core.scanWorkspace([corpusRoot]);
const workspaceScanMs = performance.now() - scanStarted;
const sourceFiles = [...scan.apexFiles].sort();
const sourceReadStarted = performance.now();
const texts = new Map(
	sourceFiles.map((file) => [file, readFileSync(file, "utf8")]),
);
const sourceReadMs = performance.now() - sourceReadStarted;
const expectedQueries = corpusReport.exactQueries.map((query) => ({
	...query,
	sourceFile: path.join(corpusRoot, query.source),
	targetFile: path.join(corpusRoot, query.target),
}));

function memoryRssBytes() {
	return process.memoryUsage.rss();
}

function collectGarbage() {
	globalThis.gc?.();
}

function createWorkspace() {
	if (engine === "native") {
		return native
			.loadBackend("native")
			.createSemanticWorkspace(
				scan.model.projects[0]?.root ?? corpusRoot,
				rustWorkspaceLayout(scan.model),
			);
	}
	const workspace = new core.SemanticWorkspace();
	workspace.setModel(scan.model);
	return workspace;
}

function updateFile(workspace, file, text) {
	if (engine === "native") {
		workspace.updateFile(file, text);
	} else {
		workspace.update(file, text);
	}
}

function answer(
	workspace,
	query,
	text = texts.get(query.sourceFile),
	offset = query.offset,
) {
	if (engine === "native") {
		return workspace.definitionAt(query.sourceFile, offset);
	}
	return workspace.definitions(query.sourceFile, text, offset);
}

function normalizedAnswers(answers) {
	if (!answers) {
		return [];
	}
	const definitions = engine === "native" ? [answers] : answers;
	return definitions.map(({ file, offset }) => ({
		file: path.relative(corpusRoot, path.resolve(file)),
		offset,
	}));
}

function assertEquivalent(
	workspace,
	query,
	sourceText,
	offset,
	prefixLength = 0,
) {
	const actual = normalizedAnswers(
		answer(workspace, query, sourceText, offset),
	);
	const expected = [
		{
			file: query.target,
			offset:
				query.targetOffset +
				(query.targetFile === query.sourceFile ? prefixLength : 0),
		},
	];
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(
			`${engine} answer diverged for ${query.source}:${offset}: ` +
				`${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
		);
	}
}

collectGarbage();
const beforeIndexRssBytes = memoryRssBytes();
const workspaceConstructionStarted = performance.now();
const workspace = createWorkspace();
const workspaceConstructionMs =
	performance.now() - workspaceConstructionStarted;
const fileIndexingStarted = performance.now();
for (const file of sourceFiles) {
	updateFile(workspace, file, texts.get(file));
}
const fileIndexingMs = performance.now() - fileIndexingStarted;
const coldIndexMs = workspaceConstructionMs + fileIndexingMs;
collectGarbage();
const indexedRssBytes = memoryRssBytes();

// Every timed query is checked against the exact same TypeScript/Rust answer
// manifest before it is included in a performance result.
for (const query of expectedQueries) {
	assertEquivalent(workspace, query, texts.get(query.sourceFile), query.offset);
}

const warmQueryRoundsMs = [];
const QUERY_ROUNDS = 5;
for (let round = 0; round < QUERY_ROUNDS; round += 1) {
	const started = performance.now();
	for (const query of expectedQueries) {
		answer(workspace, query);
	}
	warmQueryRoundsMs.push(performance.now() - started);
}
collectGarbage();
const postQueryRssBytes = memoryRssBytes();

const editQuery = expectedQueries[0];
const original = texts.get(editQuery.sourceFile);
const prefix = "// position-only edit\n";
const edited = `${prefix}${original}`;
const editLatenciesMs = [];
const EDIT_ROUNDS = 40;
for (let round = 0; round < EDIT_ROUNDS; round += 1) {
	const useEdited = round % 2 === 0;
	const text = useEdited ? edited : original;
	const prefixLength = useEdited ? prefix.length : 0;
	const started = performance.now();
	updateFile(workspace, editQuery.sourceFile, text);
	editLatenciesMs.push(performance.now() - started);
	assertEquivalent(
		workspace,
		editQuery,
		text,
		editQuery.offset + prefixLength,
		prefixLength,
	);
}

const SUSTAINED_EDITS = 200;
const sustainedStarted = performance.now();
for (let edit = 0; edit < SUSTAINED_EDITS; edit += 1) {
	const useEdited = edit % 2 === 0;
	const text = useEdited ? edited : original;
	updateFile(workspace, editQuery.sourceFile, text);
	if (edit % 10 === 0) {
		const prefixLength = useEdited ? prefix.length : 0;
		assertEquivalent(
			workspace,
			editQuery,
			text,
			editQuery.offset + prefixLength,
			prefixLength,
		);
	}
}
const sustainedEditsMs = performance.now() - sustainedStarted;
collectGarbage();
const finalRssBytes = memoryRssBytes();

function median(values) {
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)];
}

const output = {
	formatVersion: 1,
	corpus,
	corpusRevision: corpusReport.revision,
	engine,
	engineRevision: differential.engineRevision,
	engineWorkingTreeDirty: differential.engineWorkingTreeDirty,
	platform: `${process.platform}-${process.arch}`,
	node: process.version,
	explicitGarbageCollection: typeof globalThis.gc === "function",
	files: sourceFiles.length,
	sourceBytes: [...texts.values()].reduce(
		(total, text) => total + Buffer.byteLength(text),
		0,
	),
	setupPhases: {
		workspaceScanMs,
		sourceReadMs,
		workspaceConstructionMs,
		fileIndexingMs,
		coldIndexMs,
		note:
			"Scan and source reads are separate from engine construction/indexing. " +
			"Both engines receive the same host-scanned project and package layout; " +
			"the host scan itself remains common setup rather than engine work.",
	},
	equivalentWarmQueries: expectedQueries.length,
	equivalence:
		"All query answers checked before timing and across edit states.",
	coldIndexMs,
	warmQueries: {
		rounds: QUERY_ROUNDS,
		medianTotalMs: median(warmQueryRoundsMs),
		medianMicrosecondsPerQuery:
			(median(warmQueryRoundsMs) * 1000) / expectedQueries.length,
		roundsMs: warmQueryRoundsMs,
	},
	positionOnlyEdit: {
		rounds: EDIT_ROUNDS,
		medianUpdateMs: median(editLatenciesMs),
		medianUpdateMicroseconds: median(editLatenciesMs) * 1000,
	},
	sustainedEdits: {
		edits: SUSTAINED_EDITS,
		totalMs: sustainedEditsMs,
		millisecondsPerEdit: sustainedEditsMs / SUSTAINED_EDITS,
	},
	retainedRustCapacityBytes:
		engine === "native" ? workspace.estimatedOwnedCapacityBytes() : null,
	processRss: {
		beforeIndexBytes: beforeIndexRssBytes,
		afterIndexBytes: indexedRssBytes,
		afterQueriesBytes: postQueryRssBytes,
		afterEditsBytes: finalRssBytes,
		indexDeltaBytes: indexedRssBytes - beforeIndexRssBytes,
		afterEditsDeltaBytes: finalRssBytes - beforeIndexRssBytes,
		note: "Process RSS includes Node, loaded source texts and runtime; use /usr/bin/time -l for peak RSS.",
	},
};

const outputPath = path.join(
	repositoryRoot,
	"artifacts",
	`rust-semantic-benchmark-${corpus}-${engine}.json`,
);
writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify(output, null, 2));
console.log(`report: ${outputPath}`);
