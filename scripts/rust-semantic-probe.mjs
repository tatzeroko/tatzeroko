// Probe Rust source-definition answers for specific corpus positions,
// alongside TypeScript, for gap diagnosis. Reads example positions from a
// differential report or an explicit JSON list of {file, offset} pairs.
//
//   node scripts/rust-semantic-probe.mjs <corpus> <report.json> [category]
//
// Prints one line per query: category, receiver.member, ts answer, rust answer.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	rustMetadataObjects,
	rustWorkspaceLayout,
} from "./rust-semantic-workspace.mjs";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const corpusName = process.argv[2] ?? "fflib-apex-common";
const reportPath = path.resolve(
	process.argv[3] ?? "artifacts/rust-semantic-differential.json",
);
const category = process.argv[4] ?? "tsOnly";

const require = createRequire(import.meta.url);
const core = require(path.join(repositoryRoot, "packages/core/dist/index.js"));
const native = require(
	path.join(repositoryRoot, "packages/native/dist/index.js"),
);
const backend = native.loadBackend("native");

const report = JSON.parse(readFileSync(reportPath, "utf8"));
// An explicit JSON list of {file, offset} pairs probes arbitrary positions.
const corpusReport = Array.isArray(report)
	? undefined
	: report.corpora[corpusName];
if (!Array.isArray(report) && !corpusReport) {
	throw new Error(`no corpus ${corpusName} in ${reportPath}`);
}
const examples = Array.isArray(report)
	? report.map((example) => ({ ...example, category: "probe" }))
	: (corpusReport.examplesByCategory[category] ?? []);
if (examples.length === 0) {
	throw new Error(`no ${category} examples in ${corpusName}`);
}

const root = path.resolve(".corpora", corpusName);
const scan = await core.scanWorkspace([root]);
const typescript = new core.SemanticWorkspace();
typescript.setModel(scan.model);
const sourceTexts = new Map();
for (const file of [...scan.apexFiles, ...scan.sobjectFiles].sort()) {
	const text = readFileSync(file, "utf8");
	sourceTexts.set(file, text);
	typescript.update(file, text);
}

const projectRoot = scan.model.projects[0]?.root ?? root;
const rust = backend.createSemanticWorkspace(
	projectRoot,
	rustWorkspaceLayout(scan.model),
);
for (const [file, text] of sourceTexts) {
	if (file.endsWith(".cls") || file.endsWith(".trigger")) {
		rust.updateFile(file, text);
	}
}
for (const object of rustMetadataObjects(
	scan.sobjectFiles.map((file) => ({ file, text: sourceTexts.get(file) })),
)) {
	rust.updateMetadataObject(object);
}

const shape = (definition) =>
	definition
		? `${path.basename(definition.file)}:${definition.offset}`
		: "none";

try {
	for (const example of examples) {
		const file = path.join(root, example.file);
		const text = sourceTexts.get(file);
		if (text === undefined) {
			console.log(`missing ${example.file}`);
			continue;
		}
		const tsDefinitions = typescript.definitions(file, text, example.offset);
		const rustDefinition = rust.definitionAt(file, example.offset) ?? undefined;
		const tsAnswer = tsDefinitions.map(shape).join(" | ");
		const rustAnswer = shape(rustDefinition);
		console.log(
			`${example.offset}\t${(example.receiver ?? "?").replace(/\s+/g, " ")}.${example.member ?? "?"}\tts=[${tsAnswer}]\trust=[${rustAnswer}]`,
		);
	}
} finally {
	rust.dispose();
}
