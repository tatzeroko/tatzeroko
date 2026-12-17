// Measure typed dependency invalidation scope, update latency and retained
// dependency memory on a small cross-project source/metadata workload.
//
//   node scripts/rust-semantic-invalidation-benchmark.mjs native
//   node scripts/rust-semantic-invalidation-benchmark.mjs wasm

import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kind = process.argv[2] ?? "native";
if (!["native", "wasm"].includes(kind)) {
	throw new Error(
		"usage: node scripts/rust-semantic-invalidation-benchmark.mjs <native|wasm>",
	);
}

const require = createRequire(import.meta.url);
const native = require(path.join(root, "packages/native/dist/index.js"));
const backend = native.loadBackend(kind);
const workspace = backend.createSemanticWorkspace("/consumer", {
	projects: [
		{
			root: "/consumer",
			namespace: "",
			units: [{ root: "/consumer/app", packageName: "App" }],
		},
		{
			root: "/provider",
			namespace: "",
			units: [{ root: "/provider/core", packageName: "Core" }],
		},
	],
});

const files = {
	"/provider/core/Shared.cls": "global class Shared { global void make() {} }",
	"/provider/core/Other.cls": "global class Other { global void make() {} }",
	"/consumer/app/Client.cls":
		"class Client { void run() { Shared value = new Shared(); value.make(); Account account; account.Name; } }",
	"/consumer/app/Unrelated.cls":
		"class Unrelated { void run() { Other value = new Other(); value.make(); } }",
};
const sharedVersions = [
	"global class Shared { global void make() {} }",
	"global class Shared { global void make(Integer value) {} }",
];
const metadata = {
	name: "Account",
	fields: [
		{
			name: "Name",
			metadataType: "Text",
			referenceTo: [],
			file: "/consumer/objects/Account/fields/Name.field-meta.xml",
			offset: 10,
		},
	],
};

function median(values) {
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)];
}

function timed(action) {
	const start = performance.now();
	const result = action();
	return { result, milliseconds: performance.now() - start };
}

try {
	for (const [file, text] of Object.entries(files)) {
		workspace.updateFile(file, text);
	}
	workspace.updateMetadataObject(metadata);

	const sharedEdits = [];
	for (let index = 0; index < 20; index += 1) {
		const measurement = timed(() =>
			workspace.updateFile(
				"/provider/core/Shared.cls",
				sharedVersions[index % sharedVersions.length],
			),
		);
		sharedEdits.push({
			milliseconds: measurement.milliseconds,
			invalidatedBodies: measurement.result.invalidatedBodies,
		});
	}

	const addFile = timed(() =>
		workspace.updateFile(
			"/provider/core/NewType.cls",
			"global class NewType { global void call() {} }",
		),
	);
	const removeFile = timed(() =>
		workspace.removeFile("/provider/core/NewType.cls"),
	);
	const metadataUpdate = timed(() =>
		workspace.updateMetadataObject({
			...metadata,
			fields: [{ ...metadata.fields[0], metadataType: "String" }],
		}),
	);
	const stats = workspace.dependencyStats();
	console.log(
		JSON.stringify(
			{
				formatVersion: 1,
				backend: kind,
				sharedEdit: {
					medianMilliseconds: median(
						sharedEdits.map(({ milliseconds }) => milliseconds),
					),
					invalidatedBodies: [
						...new Set(
							sharedEdits.map(({ invalidatedBodies }) => invalidatedBodies),
						),
					],
				},
				addFile: {
					milliseconds: addFile.milliseconds,
					invalidatedBodies: addFile.result.invalidatedBodies,
				},
				removeFile: {
					milliseconds: removeFile.milliseconds,
					invalidatedBodies: removeFile.result.invalidatedBodies,
				},
				metadataUpdate: {
					milliseconds: metadataUpdate.milliseconds,
					invalidatedBodies: metadataUpdate.result,
				},
				dependencies: stats,
				estimatedOwnedCapacityBytes: workspace.estimatedOwnedCapacityBytes(),
				status: "pass",
			},
			null,
			2,
		),
	);
} finally {
	workspace.dispose();
}
