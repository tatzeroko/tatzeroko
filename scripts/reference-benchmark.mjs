// Latency of Find All References where a search has the most to read: names
// written in many files, and many times in one file, inside and outside
// inline SOQL.
//
//   node scripts/reference-benchmark.mjs [options]
//
//   --checkout <folder>   a built checkout to measure; default this one
//   --corpora <folder>    folder of the pinned corpora; default .corpora
//   --build native|wasm   default native
//   --runs <n>            timed searches per declaration; default 15
//   --out <file>          default artifacts/reference-benchmark.json
//
//   node scripts/reference-benchmark.mjs --compare <before.json> <after.json>
//
// Two workspaces are asked: a generated one, written to a temporary folder,
// with many small files and a few large ones, and NPSP from the corpora. Each
// declaration is searched once to warm up and then `--runs` times. A recording
// holds a digest of every answer, and `--compare` fails when one differs, so
// that a faster search must still answer the same. Time two builds
// alternately on an idle machine.
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

/** Small files of the generated workspace, and large ones. */
const SMALL_FILES = 200;
const LARGE_FILES = 5;
/** Methods of a small and of a large file, each with a query. */
const SMALL_METHODS = 8;
const LARGE_METHODS = 200;
/** Method names and custom fields of NPSP searched, the most written first. */
const HEAVIEST_PER_KIND = 5;

const xml = (tag, body) =>
	`<?xml version="1.0" encoding="UTF-8"?>\n<${tag} xmlns="http://soap.sforce.com/2006/04/metadata">\n${body}\n</${tag}>\n`;

/** The same files every time: queries naming one field, and calls of `count`. */
function syntheticFiles() {
	const files = {
		"sfdx-project.json": '{"packageDirectories":[{"path":"app"}]}',
		"app/objects/Order__c/fields/Amount__c.field-meta.xml": xml(
			"CustomField",
			"<fullName>Amount__c</fullName>\n<type>Currency</type>",
		),
		"app/classes/Counter.cls":
			"public class Counter {\n\tpublic static Integer count() {\n\t\treturn 0;\n\t}\n}\n",
	};
	const method = (n) =>
		`\tpublic void step${n}(Order__c order) {\n` +
		`\t\tList<Order__c> rows = [SELECT Id, Amount__c FROM Order__c WHERE Amount__c > ${n}];\n` +
		"\t\tInteger total = [SELECT COUNT() FROM Order__c WHERE Amount__c != null];\n" +
		"\t\torder.Amount__c = total + Counter.count();\n\t}\n";
	const add = (name, methods) => {
		const body = Array.from({ length: methods }, (_, n) => method(n)).join("");
		files[`app/classes/${name}.cls`] = `public class ${name} {\n${body}}\n`;
	};
	for (let i = 0; i < SMALL_FILES; i++) {
		add(`Small${i}`, SMALL_METHODS);
	}
	for (let i = 0; i < LARGE_FILES; i++) {
		add(`Large${i}`, LARGE_METHODS);
	}
	return files;
}

/** The generated workspace and what is searched in it. */
function synthetic() {
	const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "tz-refs-")));
	for (const [file, text] of Object.entries(syntheticFiles())) {
		mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
		writeFileSync(path.join(folder, file), text);
	}
	const at = (label, file, before) => {
		const full = path.join(folder, file);
		const text = readFileSync(full, "utf8");
		return { label, file: full, offset: text.indexOf(before) + before.length };
	};
	return {
		name: "synthetic",
		folder,
		isTemporary: true,
		declarations: [
			at(
				"field Amount__c",
				"app/objects/Order__c/fields/Amount__c.field-meta.xml",
				"<fullName>",
			),
			at("method count", "app/classes/Counter.cls", "Integer "),
		],
	};
}

const filesUnder = (folder) =>
	readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.join(entry.parentPath, entry.name))
		.sort();

/** NPSP's method names and custom fields written in the most Apex files. */
function npsp(corpora) {
	const folder = realpathSync(path.join(corpora, "NPSP"));
	const files = filesUnder(path.join(folder, "force-app"));
	const texts = new Map(
		files
			.filter((file) => /\.(cls|trigger|field-meta\.xml)$/.test(file))
			.map((file) => [file, readFileSync(file, "utf8")]),
	);
	const apex = files.filter((file) => /\.(cls|trigger)$/.test(file));
	const words = apex.map(
		(file) =>
			new Set(
				texts
					.get(file)
					.toLowerCase()
					.match(/[a-z_]\w*/g),
			),
	);
	const written = (name) =>
		words.filter((inFile) => inFile.has(name.toLowerCase())).length;
	const heaviest = (places) =>
		[...places]
			.map(([name, place]) => ({ ...place, name, files: written(name) }))
			.sort((a, b) => b.files - a.files || a.name.localeCompare(b.name))
			.slice(0, HEAVIEST_PER_KIND);

	const methods = new Map();
	const declaration =
		/\b(?:public|private|protected|global)\s+(?:(?:static|override|virtual|abstract)\s+)*[\w.<>,[\]]+\s+([A-Za-z_]\w*)\s*\(/g;
	for (const file of apex) {
		for (const match of texts.get(file).matchAll(declaration)) {
			const name = match[1].toLowerCase();
			if (!methods.has(name)) {
				const offset = match.index + match[0].lastIndexOf(match[1]);
				methods.set(name, { file, offset });
			}
		}
	}
	const fields = new Map();
	for (const file of files) {
		const match = /\/fields\/(\w+__c)\.field-meta\.xml$/.exec(file);
		if (match && !fields.has(match[1])) {
			const offset =
				texts.get(file).indexOf("<fullName>") + "<fullName>".length;
			fields.set(match[1], { file, offset });
		}
	}
	return {
		name: "NPSP",
		folder,
		declarations: [
			...heaviest(methods).map((found) => ({
				...found,
				label: `method ${found.name}`,
			})),
			...heaviest(fields).map((found) => ({
				...found,
				label: `field ${found.name}`,
			})),
		],
	};
}

const percentile = (samples, share) => {
	const ordered = [...samples].sort((a, b) => a - b);
	return ordered[Math.ceil(share * ordered.length) - 1];
};

async function measure({ checkout, build, runs }, workspace) {
	const require = createRequire(import.meta.url);
	const server = require(
		path.join(checkout, "packages/language-server/dist/index.js"),
	);
	const { ARTIFACTS } = require(
		path.join(checkout, "packages/native/dist/index.js"),
	);
	const service = server.createWorkspaceService({
		roots: [workspace.folder],
		onTypings: () => {},
		apex: server.loadApexBackend(build, ARTIFACTS),
	});
	await service.initialize();
	await service.idle();

	const results = [];
	for (const { label, file, offset } of workspace.declarations) {
		const text = readFileSync(file, "utf8");
		const ask = () => service.references(file, text, offset);
		const answer = (await ask())
			.map(
				(use) =>
					`${path.relative(workspace.folder, use.file)}@${use.offset}+${use.length}`,
			)
			.sort();
		const samples = [];
		for (let run = 0; run < runs; run++) {
			const started = performance.now();
			await ask();
			samples.push(performance.now() - started);
		}
		results.push({
			label: `${workspace.name}: ${label}`,
			uses: answer.length,
			digest: createHash("sha256").update(answer.join("\n")).digest("hex"),
			medianMs: percentile(samples, 0.5),
			p95Ms: percentile(samples, 0.95),
		});
	}
	await service.dispose();
	return results;
}

/** Prints two recordings side by side; false when an answer differs. */
function compare(before, after) {
	const read = (file) => JSON.parse(readFileSync(file, "utf8")).results;
	const then = new Map(read(before).map((result) => [result.label, result]));
	const now = read(after);
	let isSame = then.size === now.length;
	console.log("| declaration | uses | median ms | p95 ms | answer |");
	console.log("|---|---:|---:|---:|---|");
	for (const result of now) {
		const old = then.get(result.label);
		const same = old?.digest === result.digest;
		isSame &&= same;
		const pair = (key) =>
			`${old?.[key].toFixed(2) ?? "?"} -> ${result[key].toFixed(2)}`;
		console.log(
			`| ${result.label} | ${old?.uses ?? "?"} -> ${result.uses} | ${pair("medianMs")} | ${pair("p95Ms")} | ${same ? "same" : "DIFFERS"} |`,
		);
	}
	return isSame;
}

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		checkout: { type: "string", default: repositoryRoot },
		corpora: { type: "string", default: path.join(repositoryRoot, ".corpora") },
		build: { type: "string", default: "native" },
		runs: { type: "string", default: "15" },
		out: {
			type: "string",
			default: path.join(repositoryRoot, "artifacts/reference-benchmark.json"),
		},
		compare: { type: "boolean", default: false },
	},
});

if (values.compare) {
	process.exitCode = compare(...positionals) ? 0 : 1;
} else {
	const options = {
		checkout: path.resolve(values.checkout),
		build: values.build,
		runs: Number(values.runs),
	};
	const results = [];
	for (const workspace of [synthetic(), npsp(path.resolve(values.corpora))]) {
		try {
			results.push(...(await measure(options, workspace)));
		} finally {
			if (workspace.isTemporary) {
				rmSync(workspace.folder, { recursive: true, force: true });
			}
		}
	}
	mkdirSync(path.dirname(values.out), { recursive: true });
	writeFileSync(
		values.out,
		`${JSON.stringify({ build: values.build, runs: options.runs, results }, null, "\t")}\n`,
	);
	console.table(
		results.map(({ digest, ...shown }) => shown),
		["label", "uses", "medianMs", "p95Ms"],
	);
}
