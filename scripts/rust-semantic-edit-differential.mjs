// Compare incremental and fresh Rust answers across source and metadata edits.
// The same supported completion is also checked against the TypeScript
// workspace, without changing production routing.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kind = process.argv[2] ?? "native";
if (!["native", "wasm"].includes(kind)) {
	throw new Error(
		"usage: node scripts/rust-semantic-edit-differential.mjs <native|wasm>",
	);
}

const require = createRequire(import.meta.url);
const core = require(path.join(root, "packages/core/dist/index.js"));
const native = require(path.join(root, "packages/native/dist/index.js"));
const backend = native.loadBackend(kind);
const file = "/operations/classes/Query.cls";
const source = (field) =>
	`class Query { void run() { List<Account> rows = [SELECT ${field} FROM Account]; } }`;
const metadata = (fields) => ({
	name: "Account",
	fields: fields.map((name, index) => ({
		name,
		metadataType: "Text",
		referenceTo: [],
		file: `/operations/objects/Account/fields/${name}.field-meta.xml`,
		offset: index + 10,
	})),
});
const query = (workspace, text) => {
	const offset = text.indexOf(text.includes("Ind") ? "Ind" : "Na") + 3;
	return workspace.completionAt(file, text, offset);
};

function fresh(fields, field) {
	const workspace = backend.createSemanticWorkspace("/operations");
	workspace.updateFile(file, source(field));
	workspace.updateMetadataObject(metadata(fields));
	return workspace;
}

function tsMetadata(fields) {
	return fields.map((name) => [
		`/operations/objects/Account/fields/${name}.field-meta.xml`,
		`<CustomField><fullName>${name}</fullName><type>Text</type></CustomField>`,
	]);
}

const typescript = new core.SemanticWorkspace();
typescript.setModel(
	new core.WorkspaceModel([
		core.parseProject(
			"/operations/sfdx-project.json",
			JSON.stringify({ packageDirectories: [{ path: "." }] }),
		),
	]),
);
const current = backend.createSemanticWorkspace("/operations");
let currentFields = ["Name"];
let currentField = "Na";
let currentSource = source(currentField);
const queries = [];

function compare(label, expected, actual) {
	const left = JSON.stringify(expected);
	const right = JSON.stringify(actual);
	if (left !== right) {
		throw new Error(`${label} diverged:\nexpected ${left}\nactual ${right}`);
	}
	queries.push(label);
}

function completionShape(answer) {
	return answer
		? {
				context: answer.context,
				items: answer.items.map(({ label, kind }) => ({ label, kind })),
				...(answer.unresolved ? { unresolved: answer.unresolved } : {}),
			}
		: undefined;
}

function apply(fields, field) {
	currentFields = fields;
	currentField = field;
	currentSource = source(field);
	current.updateFile(file, currentSource);
	current.updateMetadataObject(metadata(fields));
	typescript.update(file, currentSource);
	for (const [metadataFile, metadataText] of tsMetadata(fields)) {
		typescript.update(metadataFile, metadataText);
	}
	const freshWorkspace = fresh(fields, field);
	try {
		const incremental = query(current, currentSource);
		const freshAnswer = query(freshWorkspace, currentSource);
		const tsAnswer = typescript.apexCompletion(
			file,
			currentSource,
			currentSource.indexOf(field) + field.length,
		);
		compare(`${field}:fresh`, freshAnswer, incremental);
		compare(
			`${field}:typescript`,
			completionShape(tsAnswer),
			completionShape(incremental),
		);
	} finally {
		freshWorkspace.dispose();
	}
}

try {
	apply(currentFields, currentField);
	apply(["Name", "Industry"], "Ind");
	current.removeMetadataObject("Account");
	for (const [metadataFile] of tsMetadata(currentFields)) {
		typescript.remove(metadataFile);
	}
	const freshAfterRemoval = backend.createSemanticWorkspace("/operations");
	freshAfterRemoval.updateFile(file, source("Ind"));
	try {
		compare(
			"metadata-remove:fresh",
			completionShape(query(freshAfterRemoval, source("Ind"))),
			completionShape(query(current, currentSource)),
		);
	} finally {
		freshAfterRemoval.dispose();
	}
	console.log(
		JSON.stringify(
			{ formatVersion: 1, backend: kind, queries, status: "pass" },
			null,
			2,
		),
	);
} finally {
	current.dispose();
}
