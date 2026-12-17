// Differentially exercise the shared source-query contract on a deterministic
// fixture. This complements corpus definition sampling with references and
// signature help, including both native and WASM bindings.
//
//   node scripts/rust-semantic-operations.mjs native
//   node scripts/rust-semantic-operations.mjs wasm

import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const kind = process.argv[2] ?? "native";
if (!["native", "wasm"].includes(kind)) {
	throw new Error(
		"usage: node scripts/rust-semantic-operations.mjs <native|wasm>",
	);
}

const require = createRequire(import.meta.url);
const core = require(path.join(repositoryRoot, "packages/core/dist/index.js"));
const { soqlAt } = require(
	path.join(repositoryRoot, "packages/core/dist/index/soql.js"),
);
const native = require(
	path.join(repositoryRoot, "packages/native/dist/index.js"),
);
const backend = native.loadBackend(kind);
const pathName = "/operations/classes/Queries.cls";
const source =
	"class Base { public String read(Integer value) { return ''; } } " +
	"class Child extends Base {} " +
	"class Library { public static String make(Integer value) { return ''; } " +
	"public static Integer make(String value) { return 1; } } " +
	"class Queries { String run(Child child) { " +
	"String local = Library.make(1); return child.read(1) + local; } }";
const makeOffset = source.indexOf("make(1");
const readOffset = source.indexOf("read(1");
const signatureOffset = makeOffset + "make(1".length;
const fieldSource =
	"class Queries { String run() { List<Account> rows = [SELECT Na FROM Account]; return ''; } }";
const fieldOffset = fieldSource.indexOf("Na") + 2;
const objectSource =
	"class Queries { String run() { List<Account> rows = [SELECT Name FROM Ac]; return ''; } }";
const objectOffset = objectSource.lastIndexOf("Ac") + 2;
const hoverSource =
	"class Queries { String run() { List<Account> rows = [SELECT Name FROM Account]; return ''; } }";
const hoverOffset = hoverSource.indexOf("Name");
const metadata = {
	name: "Account",
	fields: [
		{
			name: "Name",
			metadataType: "Text",
			referenceTo: [],
			file: "/operations/objects/Account/fields/Name.field-meta.xml",
			offset: 18,
		},
	],
};

function definitionShape(definition) {
	return definition
		? { file: definition.file, offset: definition.offset }
		: undefined;
}

function referencesShape(references) {
	return references
		? references.map(({ file, offset, length }) => ({ file, offset, length }))
		: undefined;
}

function signatureShape(signature) {
	return signature
		? {
				signatures: signature.signatures.map((entry) => ({
					label: entry.label,
					parameters: entry.parameters,
					declaration: definitionShape(
						"declaration" in entry
							? entry.declaration
							: { file: entry.file, offset: entry.offset },
					),
				})),
				activeSignature: signature.activeSignature,
				activeParameter: signature.activeParameter,
			}
		: undefined;
}

function completionShape(completion) {
	return completion
		? {
				context: completion.context,
				replace: Array.isArray(completion.replace)
					? completion.replace
					: [
							completion.replace.offset,
							completion.replace.offset + completion.replace.length,
						],
				items: completion.items.map(({ label, kind }) => ({ label, kind })),
				...(completion.unresolved ? { unresolved: completion.unresolved } : {}),
			}
		: undefined;
}

function assertEqual(label, typescript, rust) {
	const left = JSON.stringify(typescript);
	const right = JSON.stringify(rust);
	if (left !== right) {
		throw new Error(`${label} diverged:\nTypeScript ${left}\nRust ${right}`);
	}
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
typescript.update(pathName, source);
typescript.update(
	"/operations/objects/Account/Account.object-meta.xml",
	"<CustomObject/>",
);
typescript.update(
	"/operations/objects/Account/fields/Name.field-meta.xml",
	"<CustomField><fullName>Name</fullName><type>Text</type></CustomField>",
);
const rust = backend.createSemanticWorkspace("/operations");
rust.updateFile(pathName, source);
rust.updateMetadataObject(metadata);
try {
	const readText = async (file) => (file === pathName ? source : undefined);
	const queries = [
		{
			name: "definition:overload",
			typescript: definitionShape(
				typescript.definitions(pathName, source, makeOffset)[0],
			),
			rust: rust.definitionAt(pathName, makeOffset),
		},
		{
			name: "definition:inherited-member",
			typescript: definitionShape(
				typescript.definitions(pathName, source, readOffset)[0],
			),
			rust: rust.definitionAt(pathName, readOffset),
		},
		{
			name: "references:overload",
			typescript: referencesShape(
				(await typescript.references(pathName, source, makeOffset, readText))
					.references,
			),
			rust: referencesShape(rust.referencesAt(pathName, makeOffset, false)),
		},
		{
			name: "references:inherited-member",
			typescript: referencesShape(
				(await typescript.references(pathName, source, readOffset, readText))
					.references,
			),
			rust: referencesShape(rust.referencesAt(pathName, readOffset, false)),
		},
		{
			name: "signature:overload",
			typescript: signatureShape(
				typescript.signatureHelp(pathName, source, signatureOffset),
			),
			rust: signatureShape(
				rust.signatureHelp(pathName, source, signatureOffset),
			),
		},
		{
			name: "completion:soql-fields",
			typescript: completionShape(
				typescript.apexCompletion(pathName, fieldSource, fieldOffset),
			),
			rust: completionShape(
				rust.completionAt(pathName, fieldSource, fieldOffset),
			),
		},
		{
			name: "completion:soql-objects",
			typescript: completionShape(
				typescript.apexCompletion(pathName, objectSource, objectOffset),
			),
			rust: completionShape(
				rust.completionAt(pathName, objectSource, objectOffset),
			),
		},
		{
			name: "hover:soql-field",
			typescript: typescript.apexHover(pathName, hoverSource, hoverOffset),
			rust: rust.resolveSoqlPlace(soqlAt(hoverSource, hoverOffset))?.hover,
		},
		{
			name: "metadata:soql-definition",
			typescript: definitionShape(
				typescript.definitions(pathName, hoverSource, hoverOffset)[0],
			),
			rust: rust.resolveSoqlPlace(soqlAt(hoverSource, hoverOffset))?.definition,
		},
	];
	for (const query of queries) {
		assertEqual(query.name, query.typescript, query.rust);
	}
	const report = {
		formatVersion: 1,
		backend: kind,
		fixture: pathName,
		operations: queries.map(({ name }) => name),
		status: "pass",
	};
	const reportPath = path.join(
		repositoryRoot,
		"artifacts",
		`rust-semantic-operations-${kind}.json`,
	);
	writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
	console.log(JSON.stringify(report, null, 2));
	console.log(`report: ${reportPath}`);
} finally {
	rust.dispose();
}
