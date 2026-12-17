// Measure typed invalidation against a conservative rebuild-all baseline on
// pinned real-world Apex corpora.
//
//   node scripts/rust-semantic-invalidation-corpus-benchmark.mjs native NPSP fflib-apex-common
//   node scripts/rust-semantic-invalidation-corpus-benchmark.mjs wasm
//
// The baseline deliberately rebuilds a fresh workspace for every edit. It is
// conservative at the editor level: every body is reparsed and re-indexed.
// Its latency therefore includes the work a production lexical/full rebuild
// cannot avoid; it is not presented as a like-for-like update cost.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rustWorkspaceLayout } from "./rust-semantic-workspace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendKind = process.argv[2] ?? "native";
const requestedCorpora = process.argv.slice(3);
const corpusNames = requestedCorpora.length
	? requestedCorpora
	: ["NPSP", "NebulaLogger", "fflib-apex-common", "apex-recipes"];
if (!["native", "wasm"].includes(backendKind)) {
	throw new Error(
		"usage: node scripts/rust-semantic-invalidation-corpus-benchmark.mjs <native|wasm> [corpus ...]",
	);
}

const require = createRequire(import.meta.url);
const core = require(path.join(root, "packages/core/dist/index.js"));
const native = require(path.join(root, "packages/native/dist/index.js"));
const backend = native.loadBackend(backendKind);

function rssBytes() {
	return process.memoryUsage().rss;
}

function timed(action) {
	const start = performance.now();
	const result = action();
	return { result, milliseconds: performance.now() - start };
}

function median(values) {
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)];
}

function createWorkspace(scan, corpusRoot) {
	return backend.createSemanticWorkspace(
		scan.model.projects[0]?.root ?? corpusRoot,
		rustWorkspaceLayout(scan.model),
	);
}

function indexWorkspace(workspace, files, texts) {
	for (const file of files) {
		workspace.updateFile(file, texts.get(file));
	}
}

function declarationEdit(text, marker) {
	const closingBrace = text.lastIndexOf("}");
	if (closingBrace < 0) {
		return `${text}\nclass __TatzerokoBenchmark${marker} {}`;
	}
	return `${text.slice(0, closingBrace)}\nvoid __tatzerokoBenchmark${marker}() {}\n${text.slice(closingBrace)}`;
}

function stripComments(text) {
	return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ");
}

function metadataObject(corpusRoot, index) {
	return {
		name: "TatzerokoBenchmark__c",
		fields: [
			{
				name: "Value__c",
				metadataType: index % 2 ? "Text" : "LongTextArea",
				referenceTo: [],
				file: path.join(
					corpusRoot,
					"objects/TatzerokoBenchmark__c/fields/Value__c.field-meta.xml",
				),
				offset: 0,
			},
		],
	};
}

function bodyCount(workspace) {
	return workspace.dependencyStats().bodies;
}

function invalidatedCount(result) {
	return typeof result === "number" ? result : (result?.invalidatedBodies ?? 0);
}

function rebuildAll(scan, corpusRoot, files, texts, metadata) {
	const workspace = createWorkspace(scan, corpusRoot);
	try {
		const started = performance.now();
		indexWorkspace(workspace, files, texts);
		workspace.updateMetadataObject(metadata);
		return {
			milliseconds: performance.now() - started,
			bodies: bodyCount(workspace),
		};
	} finally {
		workspace.dispose();
	}
}

async function benchmarkCorpus(name) {
	const corpusRoot = path.join(root, ".corpora", name);
	const scan = await core.scanWorkspace([corpusRoot]);
	const files = [...scan.apexFiles].sort();
	const texts = new Map(
		files.map((file) => [file, readFileSync(file, "utf8")]),
	);
	const declarationTexts = new Map(
		[...texts].map(([file, text]) => [file, stripComments(text)]),
	);
	if (!files.length) {
		throw new Error(`${name}: no Apex files found at ${corpusRoot}`);
	}

	const typeNames = new Set();
	for (const text of declarationTexts.values()) {
		for (const match of text.matchAll(
			/\b(?:global\s+|public\s+|virtual\s+|abstract\s+)?(?:class|interface|enum)\s+([A-Za-z_]\w*)/g,
		)) {
			if (/^[A-Z_]/.test(match[1]) || match[1].startsWith("fflib_")) {
				typeNames.add(match[1]);
			}
		}
	}
	const occurrences = new Map(
		[...typeNames].map((name) => [
			name,
			[...texts.values()].reduce(
				(total, text) =>
					total + [...text.matchAll(new RegExp(`\\b${name}\\b`, "g"))].length,
				0,
			),
		]),
	);
	const highFanoutName = [...occurrences.entries()].sort(
		(left, right) => right[1] - left[1],
	)[0]?.[0];
	const highFanoutFile =
		files.find((file) =>
			new RegExp(
				`\\b(?:global\\s+|public\\s+|virtual\\s+|abstract\\s+)?(?:class|interface|enum)\\s+${highFanoutName}\\b`,
			).test(declarationTexts.get(file)),
		) ?? files[0];
	const original = texts.get(highFanoutFile);
	const edited = declarationEdit(original, "A");
	const restored = declarationEdit(original, "B");
	const metadata = metadataObject(corpusRoot, 0);
	const metadataClientFile = path.join(
		corpusRoot,
		".__tatzeroko_metadata_client__.cls",
	);
	const metadataClientText =
		"class __TatzerokoMetadataClient { void run() { " +
		"TatzerokoBenchmark__c row; row.Value__c; } }";
	const indexedFiles = [...files, metadataClientFile];
	const indexedTexts = new Map(texts).set(
		metadataClientFile,
		metadataClientText,
	);

	const rssBefore = rssBytes();
	const workspace = createWorkspace(scan, corpusRoot);
	const indexStarted = performance.now();
	indexWorkspace(workspace, indexedFiles, indexedTexts);
	workspace.updateMetadataObject(metadata);
	const indexMilliseconds = performance.now() - indexStarted;
	const rssAfterIndex = rssBytes();
	const totalBodies = bodyCount(workspace);

	const typed = [];
	const baseline = [];
	for (const [label, text] of [
		["highFanoutDeclaration", edited],
		["highFanoutDeclarationRestore", restored],
	]) {
		const measurement = timed(() => workspace.updateFile(highFanoutFile, text));
		typed.push({
			operation: label,
			milliseconds: measurement.milliseconds,
			invalidatedBodies: invalidatedCount(measurement.result),
			totalBodies,
			scopeRatio: invalidatedCount(measurement.result) / totalBodies,
		});
		const rebuild = rebuildAll(
			scan,
			corpusRoot,
			indexedFiles,
			new Map(indexedTexts).set(highFanoutFile, text),
			metadata,
		);
		baseline.push({
			operation: label,
			milliseconds: rebuild.milliseconds,
			recomputedBodies: rebuild.bodies,
			scopeRatio: 1,
		});
	}

	const unresolvedFile = path.join(corpusRoot, ".__tatzeroko_benchmark__.cls");
	const unresolvedText =
		"class __TatzerokoBenchmarkClient { void run() { __TatzerokoMissing value; } }";
	const unresolved = timed(() =>
		workspace.updateFile(unresolvedFile, unresolvedText),
	);
	const unresolvedAdded = timed(() =>
		workspace.updateFile(
			path.join(corpusRoot, ".__tatzeroko_missing__.cls"),
			"class __TatzerokoMissing {}",
		),
	);
	const removed = timed(() =>
		workspace.removeFile(path.join(corpusRoot, ".__tatzeroko_missing__.cls")),
	);
	const metadataEdit = timed(() =>
		workspace.updateMetadataObject(metadataObject(corpusRoot, 1)),
	);

	const sustained = [];
	for (let edit = 0; edit < 20; edit += 1) {
		const measurement = timed(() =>
			workspace.updateFile(highFanoutFile, edit % 2 ? edited : restored),
		);
		sustained.push(measurement.milliseconds);
	}
	const rssAfterEdits = rssBytes();
	const result = {
		name,
		backend: backendKind,
		files: indexedFiles.length,
		sourceBytes: [...indexedTexts.values()].reduce(
			(total, text) => total + Buffer.byteLength(text),
			0,
		),
		indexMilliseconds,
		highFanoutDeclaration: {
			type: highFanoutName,
			file: path.relative(corpusRoot, highFanoutFile),
			occurrences: occurrences.get(highFanoutName),
			typed,
			conservativeRebuildAll: baseline,
		},
		unresolvedNameAddition: {
			addClient: invalidatedCount(unresolved.result),
			addMissingDeclaration: invalidatedCount(unresolvedAdded.result),
			removeMissingDeclaration: invalidatedCount(removed.result),
			latencyMs: {
				addClient: unresolved.milliseconds,
				addMissingDeclaration: unresolvedAdded.milliseconds,
				removeMissingDeclaration: removed.milliseconds,
			},
		},
		metadataUpdate: {
			invalidatedBodies: invalidatedCount(metadataEdit.result),
			latencyMs: metadataEdit.milliseconds,
		},
		sustainedEditing: {
			edits: sustained.length,
			medianMilliseconds: median(sustained),
			totalMilliseconds: sustained.reduce((total, value) => total + value, 0),
		},
		processRss: {
			beforeIndexBytes: rssBefore,
			afterIndexBytes: rssAfterIndex,
			afterEditsBytes: rssAfterEdits,
			indexDeltaBytes: rssAfterIndex - rssBefore,
			editDeltaBytes: rssAfterEdits - rssAfterIndex,
			note: "Current process RSS includes Node, loaded source texts and the native/WASM runtime; use /usr/bin/time -l for peak RSS.",
		},
		logicalRetainedCapacityBytes: workspace.estimatedOwnedCapacityBytes(),
		totalBodies,
	};
	workspace.dispose();
	return result;
}

const results = [];
for (const name of corpusNames) {
	results.push(await benchmarkCorpus(name));
	console.log(`${name}: complete`);
}

const report = {
	formatVersion: 1,
	backend: backendKind,
	node: process.version,
	platform: `${process.platform}-${process.arch}`,
	baseline:
		"Conservative rebuild-all baseline: a fresh workspace indexes every source file and metadata object for each declaration edit.",
	corpora: results,
};
const outputPath = path.join(
	root,
	"artifacts",
	`rust-semantic-invalidation-corpus-${backendKind}${
		requestedCorpora.length === 1 ? `-${requestedCorpora[0]}` : ""
	}.json`,
);
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
console.log(`report: ${outputPath}`);
