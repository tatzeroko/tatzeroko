// Measure the integrated language-server workspace service on one real
// workspace. Run this in a fresh process for each backend so peak RSS and
// module/runtime costs belong to one configuration:
//
//   node scripts/language-server-benchmark.mjs NPSP typescript
//   node scripts/language-server-benchmark.mjs NPSP native
//   node scripts/language-server-benchmark.mjs NPSP wasm
//
// Use /usr/bin/time -l around each command for the OS peak-RSS measurement.
// The report's resourceUsage peak is a portable in-process companion.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const corpus = process.argv[2];
const requestedBackend = process.argv[3];
const configuredCorpusRoot = process.argv[4];
process.env.TATZEROKO_RUST_MEMORY_BREAKDOWN = "1";
if (!corpus || !["typescript", "native", "wasm"].includes(requestedBackend)) {
	throw new Error(
		"usage: node scripts/language-server-benchmark.mjs " +
			"<corpus> <typescript|native|wasm> [corpus-root]",
	);
}

const corpusRoot = path.resolve(
	configuredCorpusRoot ?? path.join(repositoryRoot, ".corpora", corpus),
);
const require = createRequire(import.meta.url);
const core = require(path.join(repositoryRoot, "packages/core/dist/index.js"));
const languageServer = require(
	path.join(repositoryRoot, "packages/language-server/dist/index.js"),
);
const native = require(
	path.join(repositoryRoot, "packages/native/dist/index.js"),
);
const outputPath = path.join(
	repositoryRoot,
	"artifacts",
	`language-server-${corpus}-${requestedBackend}.json`,
);

const moduleReadyMs = performance.now();
const scanStarted = performance.now();
const scan = await core.scanWorkspace([corpusRoot]);
const scanMs = performance.now() - scanStarted;
const sourceFiles = [...scan.apexFiles].sort();
const texts = new Map(
	sourceFiles.map((file) => [file, readFileSync(file, "utf8")]),
);
const sourceBytes = [...texts.values()].reduce(
	(total, text) => total + Buffer.byteLength(text),
	0,
);
const differentialPath = path.join(
	repositoryRoot,
	"artifacts",
	"rust-semantic-differential-continuation.json",
);
const differential = JSON.parse(readFileSync(differentialPath, "utf8"));
const exactQueries = differential.corpora?.[corpus]?.exactQueries ?? [];
const projectRoots = new Map(
	sourceFiles.map((file) => [file, scan.model.projectOf(file)?.root]),
);

const backend =
	requestedBackend === "typescript"
		? undefined
		: languageServer.loadRustSemanticBackend(
				requestedBackend,
				native.ARTIFACTS,
			);
const apexFacts =
	requestedBackend === "typescript"
		? undefined
		: languageServer.loadApexFactsBackend(requestedBackend, native.ARTIFACTS);
const serviceStarted = performance.now();
const service = languageServer.createWorkspaceService({
	roots: [corpusRoot],
	onTypings: () => {},
	...(backend ? { rustSemantic: backend } : {}),
	...(apexFacts ? { apexFacts } : {}),
});
const serviceConstructionMs = performance.now() - serviceStarted;

function rssBytes() {
	return process.memoryUsage().rss;
}

function peakRssBytes() {
	const maxRss = process.resourceUsage?.().maxRSS;
	return typeof maxRss === "number" ? maxRss * 1024 : undefined;
}

function timed(action) {
	const started = performance.now();
	const result = action();
	return { result, milliseconds: performance.now() - started };
}

async function timedAsync(action) {
	const started = performance.now();
	const result = await action();
	return { result, milliseconds: performance.now() - started };
}

function status() {
	return service.status();
}

function classifyRequest(before, after, result) {
	if (requestedBackend === "typescript") {
		return result === undefined ? "typescript-empty" : "typescript";
	}
	if (
		after.rustSemantic.unsupportedRequests >
		before.rustSemantic.unsupportedRequests
	) {
		return "unsupported";
	}
	return result === undefined ? "rust-empty" : "rust";
}

function recordRequest(report, operation, measurement, source) {
	const operationReport = report[operation] ?? {
		calls: 0,
		milliseconds: 0,
		sources: {},
	};
	operationReport.calls += 1;
	operationReport.milliseconds += measurement.milliseconds;
	operationReport.sources[source] = (operationReport.sources[source] ?? 0) + 1;
	report[operation] = operationReport;
}

function sampleOffsets(limit = 96) {
	if (exactQueries.length > 0) {
		return exactQueries.slice(0, limit).flatMap((query) => {
			const file = path.join(corpusRoot, query.source);
			const text = texts.get(file);
			return text === undefined ? [] : [{ file, text, offset: query.offset }];
		});
	}
	const samples = [];
	for (const file of sourceFiles) {
		const text = texts.get(file);
		for (const match of text.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
			if (
				/^(class|interface|enum|trigger|public|private|protected|global|static)$/.test(
					match[0],
				)
			) {
				continue;
			}
			samples.push({ file, text, offset: match.index });
			if (samples.length >= limit) {
				return samples;
			}
		}
	}
	return samples;
}

function memberOffsets(limit = 32) {
	const samples = [];
	for (const file of sourceFiles) {
		const text = texts.get(file);
		for (const match of text.matchAll(/\.\s*[A-Za-z_][A-Za-z0-9_]*/g)) {
			samples.push({
				file,
				text,
				offset: match.index + match[0].indexOf(".") + 1,
			});
			if (samples.length >= limit) {
				return samples;
			}
		}
	}
	return samples;
}

function singleRangeChange(before, after) {
	let start = 0;
	while (
		start < before.length &&
		start < after.length &&
		before.charCodeAt(start) === after.charCodeAt(start)
	) {
		start += 1;
	}
	let oldEnd = before.length;
	let newEnd = after.length;
	while (
		oldEnd > start &&
		newEnd > start &&
		before.charCodeAt(oldEnd - 1) === after.charCodeAt(newEnd - 1)
	) {
		oldEnd -= 1;
		newEnd -= 1;
	}
	return [
		{
			range: [start, oldEnd],
			text: after.slice(start, newEnd),
		},
	];
}

function bodyEditOffset(text) {
	const methods = /(?:public|private|protected|global)[^\n{;]*\)\s*\{/g;
	for (const method of text.matchAll(methods)) {
		const bodyStart = text.indexOf("{", method.index);
		const body = text.slice(bodyStart + 1, bodyStart + 2000);
		const assignment = body.search(/\s=\s/);
		if (assignment >= 0) return bodyStart + 1 + assignment + 3;
		const returned = body.search(/\breturn\s+/);
		if (returned >= 0) {
			return bodyStart + 1 + returned + body.slice(returned).indexOf(" ") + 1;
		}
	}
	return -1;
}

function documentEdit(service, file, before, after, version) {
	service.documentChanged(file, after, {
		version,
		changes: singleRangeChange(before, after),
	});
}

function callRequest(report, operation, sample, call) {
	const before = status();
	const measurement = timed(() => call(sample));
	const after = status();
	recordRequest(
		report,
		operation,
		measurement,
		classifyRequest(before, after, measurement.result),
	);
	return measurement.result;
}

async function callAsyncRequest(report, operation, sample, call) {
	const before = status();
	const measurement = await timedAsync(() => call(sample));
	const after = status();
	recordRequest(
		report,
		operation,
		measurement,
		classifyRequest(before, after, measurement.result),
	);
	return measurement.result;
}

function metadataSnapshot(index) {
	return {
		origin: {
			orgId: "00Dbenchmark00001",
			userId: "005benchmark00001",
			capturedAt: "2026-12-17T00:00:00.000Z",
			isComplete: true,
			missingObjects: [],
			file: path.join(corpusRoot, ".benchmark-schema.json"),
			generation: index + 1,
		},
		objects: [
			{
				name: "TatzerokoBenchmark__c",
				fields: [
					{
						name: "Value__c",
						type: index % 2 ? "Text" : "LongTextArea",
						offset: 0,
						position: { line: 0, character: 0 },
					},
				],
			},
		],
	};
}

const requestReport = {};
const beforeIndexRssBytes = rssBytes();
const initializeMeasurement = await timedAsync(() => service.initialize());
const afterIndexRssBytes = rssBytes();
const initialStatus = status();

const definitionSamples = sampleOffsets();
const memberSamples = memberOffsets();
for (const sample of definitionSamples) {
	callRequest(requestReport, "definition", sample, ({ file, text, offset }) =>
		service.definitions(file, text, offset),
	);
}
for (const sample of memberSamples) {
	callRequest(requestReport, "hover", sample, ({ file, text, offset }) =>
		service.apexHover(file, text, offset),
	);
	callRequest(requestReport, "completion", sample, ({ file, text, offset }) =>
		service.apexCompletion(file, text, offset),
	);
}
for (const sample of definitionSamples.slice(0, 24)) {
	await callAsyncRequest(
		requestReport,
		"references",
		sample,
		({ file, text, offset }) => service.references(file, text, offset),
	);
}
for (const sample of memberSamples.slice(0, 24)) {
	const open = sample.text.indexOf("(", sample.offset);
	if (open >= 0) {
		await callAsyncRequest(
			requestReport,
			"signatureHelp",
			{ ...sample, offset: open + 1 },
			({ file, text, offset }) => service.signatureHelp(file, text, offset),
		);
	}
}

const warmRequestStarted = performance.now();
const warmBindingBefore = status().rustSemantic;
for (let round = 0; round < 3; round += 1) {
	for (const sample of definitionSamples.slice(0, 48)) {
		service.definitions(sample.file, sample.text, sample.offset);
	}
	for (const sample of memberSamples.slice(0, 16)) {
		service.apexHover(sample.file, sample.text, sample.offset);
		service.apexCompletion(sample.file, sample.text, sample.offset);
	}
}
const warmRequestMs = performance.now() - warmRequestStarted;
const warmBindingAfter = status().rustSemantic;
const warmBindingMs =
	warmBindingAfter.bindingMilliseconds - warmBindingBefore.bindingMilliseconds;

const typingFile =
	sourceFiles.find(
		(file) =>
			!file.includes("/datasets/") && bodyEditOffset(texts.get(file)) >= 0,
	) ??
	sourceFiles.find((file) => bodyEditOffset(texts.get(file)) >= 0) ??
	definitionSamples[0]?.file ??
	sourceFiles[0];
const typingText = texts.get(typingFile);
const firstBodyOffset = bodyEditOffset(typingText);
const firstBodyReplacement = String.fromCharCode(
	((typingText.charCodeAt(firstBodyOffset) - 65 + 1) % 26) + 65,
);
const firstBodyEdited =
	firstBodyOffset < 0
		? typingText
		: `${typingText.slice(0, firstBodyOffset)}${firstBodyReplacement}${typingText.slice(firstBodyOffset + 1)}`;
const firstBodyOnlyStarted = performance.now();
const firstBodyOnlyEditStarted = performance.now();
const firstBodyBefore = status().rustSemantic;
documentEdit(service, typingFile, typingText, firstBodyEdited, 10);
const firstBodyOnlyEditMs = performance.now() - firstBodyOnlyEditStarted;
const firstBodyIdleStarted = performance.now();
await service.idle();
const firstBodyIdleMs = performance.now() - firstBodyIdleStarted;
const firstBodyAfter = status().rustSemantic;
const bodyQuerySample =
	definitionSamples.find((sample) => sample.file === typingFile) ??
	definitionSamples[0];
let firstBodyQueryMs = 0;
if (bodyQuerySample) {
	const firstBodyQueryStarted = performance.now();
	service.definitions(
		bodyQuerySample.file,
		firstBodyEdited,
		bodyQuerySample.offset,
	);
	firstBodyQueryMs = performance.now() - firstBodyQueryStarted;
}
const firstBodyOnlyEditToQueryMs = performance.now() - firstBodyOnlyStarted;
service.documentChanged(typingFile, typingText, { version: 11 });
await service.idle();

const largestFile = sourceFiles.reduce((largest, file) =>
	Buffer.byteLength(texts.get(file)) > Buffer.byteLength(texts.get(largest))
		? file
		: largest,
);
const largestText = texts.get(largestFile);
const largeEditText = `// benchmark large edit\n${largestText}`;
const largeEditStarted = performance.now();
service.documentChanged(largestFile, largeEditText, { version: 20 });
const largeEditMs = performance.now() - largeEditStarted;
await service.idle();
const restoredLargeEditStarted = performance.now();
service.documentChanged(largestFile, largestText, { version: 21 });
const restoredLargeEditMs = performance.now() - restoredLargeEditStarted;
await service.idle();
const largeWidthOffset = Math.max(0, bodyEditOffset(largestText));
const largeWidthText = `${largestText.slice(0, largeWidthOffset)}/* width */${largestText.slice(largeWidthOffset)}`;
const largeWidthInsertStarted = performance.now();
documentEdit(service, largestFile, largestText, largeWidthText, 22);
const largeWidthInsertMs = performance.now() - largeWidthInsertStarted;
const largeWidthInsertIdleStarted = performance.now();
await service.idle();
const largeWidthInsertIdleMs = performance.now() - largeWidthInsertIdleStarted;
const largeWidthDeleteStarted = performance.now();
documentEdit(service, largestFile, largeWidthText, largestText, 23);
const largeWidthDeleteMs = performance.now() - largeWidthDeleteStarted;
const largeWidthDeleteIdleStarted = performance.now();
await service.idle();
const largeWidthDeleteIdleMs = performance.now() - largeWidthDeleteIdleStarted;
const semanticEditText = `${largestText}\nclass RustBenchmarkAddedType {}`;
const semanticBefore = status().rustSemantic;
const semanticEditToQueryStarted = performance.now();
const semanticEditStarted = performance.now();
service.documentChanged(largestFile, semanticEditText, { version: 30 });
const semanticEditMs = performance.now() - semanticEditStarted;
const semanticIdleStarted = performance.now();
await service.idle();
const semanticIdleMs = performance.now() - semanticIdleStarted;
const semanticAfter = status().rustSemantic;
const semanticQuerySample =
	definitionSamples.find((sample) => sample.file === largestFile) ??
	definitionSamples[0];
let semanticQueryMs = 0;
if (semanticQuerySample) {
	const semanticQueryStarted = performance.now();
	service.definitions(
		semanticQuerySample.file,
		semanticEditText,
		semanticQuerySample.offset,
	);
	semanticQueryMs = performance.now() - semanticQueryStarted;
}
const semanticEditToQueryMs = performance.now() - semanticEditToQueryStarted;
const restoredSemanticEditStarted = performance.now();
const restoredBefore = status().rustSemantic;
service.documentChanged(largestFile, largestText, { version: 31 });
const restoredSemanticEditMs = performance.now() - restoredSemanticEditStarted;
await service.idle();
const restoredAfter = status().rustSemantic;

const sustainedEditTimes = [];
const deltaBefore = status().rustSemantic;
let sustainedText = typingText;
for (let edit = 0; edit < 40; edit += 1) {
	const offset = bodyEditOffset(sustainedText);
	const replacement = String.fromCharCode(
		((sustainedText.charCodeAt(offset) - 65 + (edit % 25) + 1) % 26) + 65,
	);
	const edited =
		offset < 0
			? sustainedText
			: `${sustainedText.slice(0, offset)}${replacement}${sustainedText.slice(offset + 1)}`;
	const measurement = timed(() =>
		documentEdit(service, typingFile, sustainedText, edited, 40 + edit),
	);
	sustainedEditTimes.push(measurement.milliseconds);
	sustainedText = edited;
}
await service.idle();
const deltaAfter = status().rustSemantic;

const widthBefore = status().rustSemantic;
const widthOffset = Math.max(0, bodyEditOffset(sustainedText));
const widthInsertText = `${sustainedText.slice(0, widthOffset)} ${sustainedText.slice(widthOffset)}`;
const widthInsertStarted = performance.now();
documentEdit(service, typingFile, sustainedText, widthInsertText, 90);
const widthInsertMs = performance.now() - widthInsertStarted;
const widthInsertIdleStarted = performance.now();
await service.idle();
const widthInsertIdleMs = performance.now() - widthInsertIdleStarted;
const widthDeleteStarted = performance.now();
documentEdit(service, typingFile, widthInsertText, sustainedText, 91);
const widthDeleteMs = performance.now() - widthDeleteStarted;
const widthDeleteIdleStarted = performance.now();
await service.idle();
const widthDeleteIdleMs = performance.now() - widthDeleteIdleStarted;
const widthAfter = status().rustSemantic;

const characterTypingTimes = [];
let characterText = sustainedText;
const characterOffset = Math.max(0, bodyEditOffset(characterText));
for (let index = 1; index <= 3; index += 1) {
	const next = `${characterText.slice(0, characterOffset)}${"XYZ".slice(0, index)}${characterText.slice(characterOffset)}`;
	const measurement = timed(() =>
		documentEdit(service, typingFile, characterText, next, 100 + index),
	);
	characterTypingTimes.push(measurement.milliseconds);
	characterText = next;
}
await service.idle();

const malformedBefore = status().rustSemantic;
const malformedText = `${characterText}\n{`;
const malformedEditStarted = performance.now();
documentEdit(service, typingFile, characterText, malformedText, 120);
const malformedEditMs = performance.now() - malformedEditStarted;
const malformedIdleStarted = performance.now();
await service.idle();
const malformedIdleMs = performance.now() - malformedIdleStarted;
const malformedAfter = status().rustSemantic;
const malformedRestoreStarted = performance.now();
documentEdit(service, typingFile, malformedText, characterText, 121);
const malformedRestoreMs = performance.now() - malformedRestoreStarted;
await service.idle();

const lifecycleStarted = performance.now();
service.documentChanged(typingFile, typingText, { version: 200 });
await service.idle();
service.documentClosed(typingFile);
await service.idle();
service.documentChanged(typingFile, typingText, { version: 201 });
await service.idle();
const lifecycleMs = performance.now() - lifecycleStarted;

const crossPackageFiles = [];
for (const file of sourceFiles) {
	const projectRoot = projectRoots.get(file);
	if (
		projectRoot !== undefined &&
		crossPackageFiles.every(
			(existing) => projectRoots.get(existing) !== projectRoot,
		)
	) {
		crossPackageFiles.push(file);
	}
	if (crossPackageFiles.length === 2) {
		break;
	}
}
const crossPackageStarted = performance.now();
for (const [index, file] of crossPackageFiles.entries()) {
	const text = texts.get(file);
	service.documentChanged(file, `// cross-package edit ${index}\n${text}`, {
		version: 200 + index,
	});
}
await service.idle();
const crossPackageMs = performance.now() - crossPackageStarted;

const metadataStarted = performance.now();
service.setSchemaSnapshots(new Map([[corpusRoot, metadataSnapshot(0)]]));
service.setSchemaSnapshots(new Map([[corpusRoot, metadataSnapshot(1)]]));
service.setSchemaSnapshots(new Map([[corpusRoot, undefined]]));
const metadataMs = performance.now() - metadataStarted;

const finalStatus = status();
const rustMetrics = finalStatus.rustSemantic;
const report = {
	formatVersion: 1,
	corpus,
	corpusRoot,
	backend: requestedBackend,
	selectedRustBackend: rustMetrics.backend,
	requestedRustBackend: rustMetrics.requested,
	rustFallbacks: rustMetrics.fallbacks ?? [],
	rustFailure: rustMetrics.failure,
	platform: `${process.platform}-${process.arch}`,
	node: process.version,
	files: sourceFiles.length,
	sourceBytes,
	projects: scan.model.projects.length,
	projectRoots: [...new Set(projectRoots.values())].filter(Boolean),
	setup: {
		moduleReadyMs,
		hostScanMs: scanMs,
		sourceReadMs: initialStatus.lastScan?.sourceReadMs ?? 0,
		serviceConstructionMs,
		initializeMs: initializeMeasurement.milliseconds,
		phases: initialStatus.lastScan ?? null,
	},
	requests: {
		...requestReport,
		warmRounds: 3,
		warmRequestMs,
		rustBindingMs: rustMetrics.bindingMilliseconds,
		rustBindingCalls: rustMetrics.bindingCalls,
		rustTypingMs: rustMetrics.typingMilliseconds,
		rustTypingCalls: rustMetrics.typingCalls,
		rustDocumentStoreMs: rustMetrics.documentStoreMilliseconds,
		rustLoweringMs: rustMetrics.loweringMilliseconds,
		rustDependencyPrepareMs: rustMetrics.dependencyPrepareMilliseconds,
		rustDependencyBodyNamesMs: rustMetrics.dependencyBodyNamesMilliseconds,
		rustDependencyEdgeBuildMs: rustMetrics.dependencyEdgeBuildMilliseconds,
		rustDependencySortDedupMs: rustMetrics.dependencySortDedupMilliseconds,
		rustDependencyReverseInsertMs:
			rustMetrics.dependencyReverseInsertMilliseconds,
		rustDependencyClearMs: rustMetrics.dependencyClearMilliseconds,
		rustDependencyPathStagingMs: rustMetrics.dependencyPathStagingMilliseconds,
		rustDependencyStateInsertMs: rustMetrics.dependencyStateInsertMilliseconds,
		rustDependencyCountMs: rustMetrics.dependencyCountMilliseconds,
		rustInvalidationMs: rustMetrics.invalidationMilliseconds,
		rustDependencyRefreshMs: rustMetrics.dependencyRefreshMilliseconds,
		rustRefreshedBodies: rustMetrics.refreshedBodies,
		unsupportedRequests: rustMetrics.unsupportedRequests,
		unsupportedFrequency:
			rustMetrics.bindingCalls === 0
				? 0
				: rustMetrics.unsupportedRequests / rustMetrics.bindingCalls,
		rustAdapterAndSerializationMs: Math.max(0, warmRequestMs - warmBindingMs),
	},
	editing: {
		largestFile: path.relative(corpusRoot, largestFile),
		largestFileBytes: Buffer.byteLength(largestText),
		largeEditMs,
		restoredLargeEditMs,
		largeWidthInsertMs,
		largeWidthInsertIdleMs,
		largeWidthDeleteMs,
		largeWidthDeleteIdleMs,
		semanticEditMs,
		semanticEditToQueryMs,
		semanticIdleMs,
		semanticQueryMs,
		restoredSemanticEditMs,
		firstBodyOnlyEditMs,
		firstBodyOnlyEditToQueryMs,
		firstBodyIdleMs,
		firstBodyQueryMs,
		firstBodyRustPhases: rustPhaseDelta(firstBodyBefore, firstBodyAfter),
		semanticRustPhases: rustPhaseDelta(semanticBefore, semanticAfter),
		restoredSemanticRustPhases: rustPhaseDelta(restoredBefore, restoredAfter),
		sustainedEdits: sustainedEditTimes.length,
		sustainedMedianMs: median(sustainedEditTimes),
		sustainedTotalMs: sustainedEditTimes.reduce(
			(total, milliseconds) => total + milliseconds,
			0,
		),
		crossPackageFiles: crossPackageFiles.map((file) =>
			path.relative(corpusRoot, file),
		),
		crossPackageMs,
		metadataMs,
		lifecycleMs,
		deltaUpdates:
			(deltaAfter?.deltaUpdates ?? 0) - (deltaBefore?.deltaUpdates ?? 0),
		deltaAccepted:
			(deltaAfter?.deltaAccepted ?? 0) - (deltaBefore?.deltaAccepted ?? 0),
		deltaFallbacks:
			(deltaAfter?.deltaFallbacks ?? 0) - (deltaBefore?.deltaFallbacks ?? 0),
		deltaReusedBodies:
			(deltaAfter?.deltaReusedBodies ?? 0) -
			(deltaBefore?.deltaReusedBodies ?? 0),
		deltaLoweredBodies:
			(deltaAfter?.deltaLoweredBodies ?? 0) -
			(deltaBefore?.deltaLoweredBodies ?? 0),
		widthInsertMs,
		widthInsertIdleMs,
		widthDeleteMs,
		widthDeleteIdleMs,
		widthDeltaUpdates:
			(widthAfter?.deltaUpdates ?? 0) - (widthBefore?.deltaUpdates ?? 0),
		widthDeltaAccepted:
			(widthAfter?.deltaAccepted ?? 0) - (widthBefore?.deltaAccepted ?? 0),
		widthDeltaFallbacks:
			(widthAfter?.deltaFallbacks ?? 0) - (widthBefore?.deltaFallbacks ?? 0),
		malformedEditMs,
		malformedIdleMs,
		malformedRestoreMs,
		malformedRustPhases: rustPhaseDelta(malformedBefore, malformedAfter),
		characterTypingMedianMs: median(characterTypingTimes),
		characterTypingTimes,
	},
	memory: {
		beforeIndexBytes: beforeIndexRssBytes,
		afterIndexBytes: afterIndexRssBytes,
		finalRssBytes: rssBytes(),
		peakRssBytes: peakRssBytes(),
		retainedRustCapacityBytes: rustMetrics.retainedCapacityBytes ?? null,
		retainedRustCapacityBreakdown:
			rustMetrics.retainedCapacityBreakdown ?? null,
		duplicateApexIndexing: rustMetrics.duplicateApexIndexing,
	},
	status: {
		final: rustMetrics,
	},
};

service.dispose();
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ outputPath, report }, null, 2));

function rustPhaseDelta(before, after) {
	return {
		loweringMs: after.loweringMilliseconds - before.loweringMilliseconds,
		dependencyPrepareMs:
			after.dependencyPrepareMilliseconds -
			before.dependencyPrepareMilliseconds,
		dependencyPreparedBodies:
			after.dependencyPreparedBodies - before.dependencyPreparedBodies,
		dependencyPreparedEdges:
			after.dependencyPreparedEdges - before.dependencyPreparedEdges,
		invalidationMs:
			after.invalidationMilliseconds - before.invalidationMilliseconds,
		dependencyRefreshMs:
			after.dependencyRefreshMilliseconds -
			before.dependencyRefreshMilliseconds,
		refreshedBodies: after.refreshedBodies - before.refreshedBodies,
		typingMs: after.typingMilliseconds - before.typingMilliseconds,
		documentStoreMs:
			after.documentStoreMilliseconds - before.documentStoreMilliseconds,
	};
}

function median(values) {
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
