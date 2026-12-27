// How accurately Apex names resolve on pinned public projects, with limits
// that may only be tightened: member accesses resolved, bare names resolved,
// and accesses that contradict valid code. The limits were set by the
// TypeScript engine; the Rust one is held to them.
//
//   node scripts/accuracy.mjs <folder for clones>
//
// Scans each project as the language server does, then has the crate's
// `accuracy` test count. Needs git, cargo, and core and native built.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const core = require("../packages/core/dist/index.js");
const native = require("../packages/native/dist/index.js");
const repositoryRoot = path.resolve(import.meta.dirname, "..");
const runtime = native.loadBackend("wasm").createRuntime();
const CORPORA = [
	{
		name: "NPSP",
		repository: "SalesforceFoundation/NPSP",
		commit: "f5072b4",
		contradictions: 2,
		resolved: 41252,
		// 43965 until e57cd8c: it counted 32 type names in type positions
		// (`GiftBatch(GiftBatchId giftBatchId)`) read as same-named variables.
		// 43933 until #173: it counted `Id` in `WHERE Id = :id`, a field, as the
		// class's member `id`.
		// 43932 until #363: it counted `extends ElevateBatchService` and
		// `implements Gateway` as properties spelled like the supertype.
		bareNames: 43930,
	},
	{
		name: "NebulaLogger",
		repository: "jongpie/NebulaLogger",
		commit: "b792ac8",
		contradictions: 95,
		resolved: 15228,
		bareNames: 7189,
	},
	{
		name: "apex-recipes",
		repository: "trailheadapps/apex-recipes",
		commit: "2b45b37",
		contradictions: 1,
		resolved: 1150,
		// 1264 until #173: it counted `NamespacePrefix` in a query's WHERE, an
		// Organization field, as the class's member of that name.
		bareNames: 1263,
	},
	{
		name: "fflib-apex-common",
		repository: "apex-enterprise-patterns/fflib-apex-common",
		commit: "69ad914",
		contradictions: 0,
		resolved: 1395,
		bareNames: 1828,
	},
];
const folder = path.resolve(process.argv[2] ?? ".corpora");
mkdirSync(folder, { recursive: true });
const scratch = mkdtempSync(path.join(tmpdir(), "tatzeroko-accuracy-"));
let failed = false;

/** What a project's files see of its objects, as the engine would ask. */
function objectView(schema, file) {
	const objects = {};
	const childRelationships = {};
	for (const name of schema.objectNames(file)) {
		const object = schema.object(name, file);
		if (object) {
			objects[name.toLowerCase()] = object;
		}
		for (const relationship of schema.childRelationshipNames(name, file)) {
			const child = schema.childRelationship(name, relationship, file);
			if (child !== undefined) {
				childRelationships[`${name}.${relationship}`.toLowerCase()] = child;
			}
		}
	}
	return { objects, childRelationships };
}

/** Scans a project and writes what the crate needs to resolve its names. */
async function scan(root, output) {
	const found = await core.scanWorkspace([root]);
	let schema;
	let layout;
	const workspace = new core.HostWorkspace((asked) => {
		schema = asked;
		const engine = runtime.createSemanticWorkspace(asked);
		return {
			...engine,
			setLayout: (given) => {
				layout = given;
				engine.setLayout(given);
			},
		};
	});
	workspace.setModel(found.model);
	workspace.updateAll(
		found.sobjectFiles.map((file) => [file, readFileSync(file, "utf8")]),
	);
	const views = [];
	const viewOf = new Map();
	const files = {};
	for (const file of found.apexFiles) {
		const project = found.model.projectOf(file);
		if (!viewOf.has(project)) {
			viewOf.set(project, views.length);
			views.push(objectView(schema, file));
		}
		files[file] = viewOf.get(project);
	}
	writeFileSync(output, JSON.stringify({ layout, files, views }));
}

/** Counts by the crate's `accuracy` test, in an optimised build. */
function count(input) {
	const output = execFileSync(
		"cargo",
		[
			..."test --release --locked -p tatzeroko-core --lib --".split(" "),
			..."--ignored --exact --nocapture".split(" "),
			"semantic_db::resolver::accuracy::accuracy",
		],
		{
			cwd: repositoryRoot,
			encoding: "utf8",
			env: { ...process.env, TATZEROKO_ACCURACY: input },
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const counted = /^ACCURACY (.*)$/m.exec(output);
	if (!counted) {
		throw new Error(`the accuracy test counted nothing:\n${output}`);
	}
	return JSON.parse(counted[1]);
}

for (const corpus of CORPORA) {
	const root = path.join(folder, corpus.name);
	const git = (...args) =>
		execFileSync(
			"git",
			["-C", root, "-c", "core.hooksPath=/dev/null", ...args],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
	if (!existsSync(path.join(root, ".git")))
		execFileSync(
			"git",
			[
				"clone",
				"-q",
				"--filter=blob:none",
				"--no-checkout",
				`https://github.com/${corpus.repository}.git`,
				root,
			],
			{ stdio: "inherit" },
		);
	if (
		!git("rev-parse", "HEAD").startsWith(corpus.commit) ||
		!existsSync(path.join(root, "sfdx-project.json"))
	)
		git("checkout", "-q", corpus.commit);

	const started = performance.now();
	const input = path.join(scratch, `${corpus.name}.json`);
	await scan(root, input);
	const found = count(input);
	const problems = [];
	if (found.contradictions > corpus.contradictions)
		problems.push(
			`contradictions ${found.contradictions} > ${corpus.contradictions}`,
		);
	if (found.resolved < corpus.resolved)
		problems.push(`resolved ${found.resolved} < ${corpus.resolved}`);
	if (found.bareNames < corpus.bareNames)
		problems.push(`bareNames ${found.bareNames} < ${corpus.bareNames}`);
	// A supertype clause names types only, so any other answer is wrong.
	if (found.supertypeMembers !== 0)
		problems.push(`supertypeMembers ${found.supertypeMembers} > 0`);
	if (problems.length) failed = true;
	console.log(
		problems.length ? "FAIL" : "ok  ",
		corpus.name,
		JSON.stringify(found),
		`${Math.round(performance.now() - started)}ms`,
		problems.join("; "),
	);
}
runtime.dispose();
rmSync(scratch, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
