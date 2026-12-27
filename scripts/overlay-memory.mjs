// Memory and latency of the language server's TypeScript 7 overlay under a
// sustained workload, to compare two builds.
//
//   node scripts/overlay-memory.mjs <checkout> <requests> [corpora folder] [--json <file>]
//
// <checkout> is a worktree of this repository with packages/core and
// packages/native built. The overlay is bundled from the checkout's source,
// with the TypeScript 7 the checkout installed. It runs on NPSP, the one
// pinned corpus with a `lwc/jsconfig.json`; nothing is written into it. A fixed
// schedule of hovers, diagnostics, unsaved edits and republished declarations
// runs, and every `SAMPLE_EVERY` requests the heap after collections, the
// resident size of this process and of TypeScript 7's are recorded. Answers are
// hashed, so two builds that answer alike report the same digest.
// `pnpm baseline:time` runs it on two builds alternately.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPTS = 20;
const SAMPLES = 10;
/** One request in this many is each of these; the rest are hovers. */
const DIAGNOSTICS_EVERY = 5;
const EDIT_EVERY = 10;
const REPUBLISH_EVERY = 500;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { json: { type: "string" } },
});
const [checkout, requestCount, corporaFolder = ".corpora"] = positionals;
if (!checkout || !(Number(requestCount) > 0)) {
	console.error(
		"usage: overlay-memory.mjs <checkout> <requests> [corpora] [--json <file>]",
	);
	process.exit(2);
}
if (!globalThis.gc) {
	// Retained memory needs collections on demand.
	execFileSync(
		process.execPath,
		["--expose-gc", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
		{ stdio: "inherit" },
	);
	process.exit(0);
}

const root = path.resolve(corporaFolder, "NPSP");
const checkoutFolder = path.resolve(checkout);
const require = createRequire(
	path.join(checkoutFolder, "packages/language-server/package.json"),
);
const scratch = mkdtempSync(path.join(tmpdir(), "tatzeroko-overlay-"));
try {
	await run(Number(requestCount));
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

async function run(requests) {
	const bundle = path.join(scratch, "overlay.js");
	require("esbuild").buildSync({
		entryPoints: [
			path.join(
				checkoutFolder,
				"packages/language-server/src/native-overlay/index.ts",
			),
		],
		bundle: true,
		platform: "node",
		format: "cjs",
		alias: {
			"@tatzeroko/core": path.join(
				checkoutFolder,
				"packages/core/dist/index.js",
			),
		},
		outfile: bundle,
		logLevel: "error",
	});
	const { createNativeOverlay } = require(bundle);
	const core = require(
		path.join(checkoutFolder, "packages/core/dist/index.js"),
	);

	const { scripts, typings } = await load(core);
	const open = new Map();
	const logs = [];
	const overlay = createNativeOverlay({
		typescript: path.dirname(require.resolve("typescript-native/package.json")),
		openText: (file) => open.get(file),
		openFiles: () => [...open.keys()],
		log: (message) => logs.push(message),
		idleMs: 60 * 60 * 1000,
		timeoutMs: 60 * 1000,
	});

	const times = { hover: [], diagnostics: [] };
	const answers = createHash("sha256");
	const samples = [];
	let answered = 0;
	let published = 0;
	let edits = 0;
	overlay.setTypings(typings[0]);
	const sampleEvery = Math.max(1, Math.floor(requests / SAMPLES));
	try {
		for (let request = 1; request <= requests; request++) {
			const script = scripts[request % scripts.length];
			if (request % REPUBLISH_EVERY === 0) {
				overlay.setTypings(typings[++published % typings.length]);
			}
			if (request % EDIT_EVERY === 0) {
				const text = `${script.text}\n// edit ${++edits % 2}\n`;
				open.set(script.file, text);
				overlay.documentChanged(script.file);
			}
			const kind = request % DIAGNOSTICS_EVERY === 0 ? "diagnostics" : "hover";
			const offset = script.offsets[request % script.offsets.length];
			const started = performance.now();
			const answer =
				kind === "hover"
					? await overlay.hover(script.file, offset)
					: await overlay.diagnostics(script.file);
			times[kind].push(performance.now() - started);
			if (answer !== undefined) {
				answered++;
			}
			answers.update(
				JSON.stringify(answer ?? null)
					.split(root)
					.join("<root>"),
			);
			if (request % sampleEvery === 0) {
				samples.push({ request, ...(await memory()) });
			}
		}
	} finally {
		overlay.dispose();
	}

	const metrics = {};
	for (const [kind, durations] of Object.entries(times)) {
		durations.sort((first, second) => first - second);
		metrics[`${kind} p50 ms`] = durations[Math.floor(durations.length / 2)];
		metrics[`${kind} p95 ms`] = durations[Math.floor(durations.length * 0.95)];
	}
	const first = samples[0];
	const last = samples.at(-1);
	for (const meter of ["js MiB", "rss MiB", "typescript rss MiB"]) {
		if (last[meter] !== undefined) {
			metrics[`${meter} first`] = first[meter];
			metrics[`${meter} last`] = last[meter];
		}
	}
	metrics.answered = answered;
	metrics["logged messages"] = logs.length;

	console.log(`TypeScript 7 overlay: ${requests} requests on NPSP`);
	for (const sample of samples) {
		console.log(
			`  ${Object.entries(sample)
				.map(([name, value]) => `${name} ${value.toFixed(0)}`)
				.join(", ")}`,
		);
	}
	for (const [name, value] of Object.entries(metrics)) {
		console.log(`  ${name}: ${value.toFixed(3)}`);
	}
	const digest = answers.digest("hex").slice(0, 24);
	console.log(`  answers sha256:${digest}`);
	for (const message of [...new Set(logs)].slice(0, 5)) {
		console.log(`  log: ${message}`);
	}
	if (values.json) {
		writeFileSync(
			values.json,
			`${JSON.stringify({ NPSP: metrics, digest }, null, 2)}\n`,
		);
	}
}

/**
 * The scripts that import from Salesforce modules, and two sets of
 * declarations to publish in turn: the second moves one Apex declaration.
 */
async function load(core) {
	const backend = require(
		path.join(checkoutFolder, "packages/native/dist/index.js"),
	).loadBackend("native");
	const runtime = backend.createRuntime(4);
	const workspace = new core.HostWorkspace((schema) =>
		runtime.createSemanticWorkspace(schema),
	);
	const scan = await core.scanWorkspace([root]);
	workspace.setModel(scan.model);
	const texts = new Map();
	for (const file of [
		...scan.apexFiles,
		...scan.lwcFiles,
		...scan.sobjectFiles,
		...scan.linkFiles,
	].sort()) {
		const text = core.isNamedByPath(file) ? "" : readFileSync(file, "utf8");
		texts.set(file, text);
		workspace.update(file, text);
	}
	const generate = () =>
		scan.model.projects.map((project) => {
			const { model, apex, lwc, sobjects, named } = workspace;
			return core.generateTypings(
				{ model, index: apex, apex, lwc, sobjects, named },
				project,
			);
		});

	const scripts = scan.lwcFiles
		.filter((file) => file.endsWith(".js"))
		.sort()
		.map((file) => ({
			file,
			text: texts.get(file),
			offsets: [...texts.get(file).matchAll(/[A-Za-z_$][\w$]*/g)].map(
				(match) => match.index,
			),
		}))
		.filter(({ text }) => text.includes("@salesforce/"))
		.slice(0, SCRIPTS);
	const first = generate();
	const imported = scripts
		.map(({ text }) => /@salesforce\/apex\/([A-Za-z0-9_]+)\./.exec(text)?.[1])
		.find(Boolean);
	const apex = scan.apexFiles.find(
		(file) => path.basename(file, ".cls") === imported,
	);
	if (apex) {
		workspace.update(apex, `// moved\n${texts.get(apex)}`);
	}
	return { scripts, typings: [first, generate()] };
}

/** Retained memory of this process and of TypeScript 7's. */
async function memory() {
	for (let pass = 0; pass < 3; pass++) {
		await new Promise((resolve) => setImmediate(resolve));
		globalThis.gc();
	}
	const { heapUsed, external, rss } = process.memoryUsage();
	const sample = {
		"js MiB": (heapUsed + external) / 1048576,
		"rss MiB": rss / 1048576,
	};
	const child = childRssMiB();
	if (child !== undefined) {
		sample["typescript rss MiB"] = child;
	}
	return sample;
}

/** Resident size of this process's children; unknown where `ps` is not. */
function childRssMiB() {
	if (process.platform === "win32") {
		return undefined;
	}
	const rows = execFileSync("ps", ["-axo", "ppid=,rss=,comm="], {
		encoding: "utf8",
	})
		.split("\n")
		.map((row) => row.trim().split(/\s+/))
		.filter(
			([ppid, , command]) =>
				Number(ppid) === process.pid && !command?.endsWith("ps"),
		);
	return rows.length === 0
		? undefined
		: rows.reduce((sum, [, rss]) => sum + Number(rss), 0) / 1024;
}
