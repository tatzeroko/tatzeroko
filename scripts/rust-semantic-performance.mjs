// Run repeated, isolated integrated language-server measurements.
//
//   node scripts/rust-semantic-performance.mjs NPSP native 5
//
// Each trial starts a new Node process through the existing benchmark harness.
// The output is a distribution, not a single representative run. OS peak RSS
// can still be added by wrapping this command with the platform's time tool.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [corpus, backend, roundsText = "5"] = process.argv.slice(2);
const rounds = Number(roundsText);
if (
	!corpus ||
	!["typescript", "native", "wasm"].includes(backend) ||
	!Number.isInteger(rounds) ||
	rounds < 1
) {
	throw new Error(
		"usage: node scripts/rust-semantic-performance.mjs " +
			"<corpus> <typescript|native|wasm> [rounds]",
	);
}

const benchmark = path.join(root, "scripts/language-server-benchmark.mjs");
const reports = [];
for (let round = 0; round < rounds; round += 1) {
	execFileSync(process.execPath, [benchmark, corpus, backend], {
		cwd: root,
		stdio: "ignore",
	});
	const reportPath = path.join(
		root,
		"artifacts",
		`language-server-${corpus}-${backend}.json`,
	);
	reports.push(JSON.parse(readFileSync(reportPath, "utf8")));
}

const fields = [
	["initializeMs", (report) => report.setup.initializeMs],
	["indexMs", (report) => report.setup.phases?.totalMs],
	["warmRequestMs", (report) => report.requests.warmRequestMs],
	["semanticEditMs", (report) => report.editing.semanticEditMs],
	["restoredSemanticEditMs", (report) => report.editing.restoredSemanticEditMs],
	["sustainedMedianMs", (report) => report.editing.sustainedMedianMs],
	["rustTypingMs", (report) => report.requests.rustTypingMs],
	["rustDocumentStoreMs", (report) => report.requests.rustDocumentStoreMs],
	["rustBindingMs", (report) => report.requests.rustBindingMs],
	["rustLoweringMs", (report) => report.requests.rustLoweringMs],
	[
		"rustDependencyPrepareMs",
		(report) => report.requests.rustDependencyPrepareMs,
	],
	["rustInvalidationMs", (report) => report.requests.rustInvalidationMs],
	[
		"rustDependencyRefreshMs",
		(report) => report.requests.rustDependencyRefreshMs,
	],
	[
		"semanticLoweringMs",
		(report) => report.editing.semanticRustPhases?.loweringMs,
	],
	[
		"semanticDependencyPrepareMs",
		(report) => report.editing.semanticRustPhases?.dependencyPrepareMs,
	],
	[
		"semanticInvalidationMs",
		(report) => report.editing.semanticRustPhases?.invalidationMs,
	],
	[
		"semanticDependencyRefreshMs",
		(report) => report.editing.semanticRustPhases?.dependencyRefreshMs,
	],
	["semanticTypingMs", (report) => report.editing.semanticRustPhases?.typingMs],
	[
		"semanticDocumentStoreMs",
		(report) => report.editing.semanticRustPhases?.documentStoreMs,
	],
	["indexedRssBytes", (report) => report.memory.afterIndexBytes],
	["peakRssBytes", (report) => report.memory.peakRssBytes],
	[
		"retainedRustCapacityBytes",
		(report) => report.memory.retainedRustCapacityBytes,
	],
];

const summary = Object.fromEntries(
	fields.map(([name, read]) => {
		const values = reports
			.map(read)
			.filter((value) => typeof value === "number");
		return [
			name,
			{
				min: Math.min(...values),
				median: values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)],
				max: Math.max(...values),
				values,
			},
		];
	}),
);

const output = {
	formatVersion: 1,
	corpus,
	backend,
	rounds,
	node: process.version,
	platform: `${process.platform}-${process.arch}`,
	reports,
	summary,
};
const outputPath = path.join(
	root,
	"artifacts",
	"performance",
	`language-server-${corpus}-${backend}-${Date.now()}.json`,
);
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({ outputPath, summary }, null, 2));
