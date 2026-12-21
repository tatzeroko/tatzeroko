// Starts and ends the Node-API build many times, the ways a host ends it: in
// processes and in worker threads, with its objects disposed, collected, or
// left to the environment's teardown. Each mode runs in a process of its own,
// so that a crash names the mode that caused it.
//
//   node scripts/lifecycle-stress.mjs [rounds]
//
// Needs `build:rust` and `build`. Exits with 1 when any mode's process does
// not exit cleanly. Without joined runtime threads, every worker mode
// crashed on Windows in its first round (0xC0000005).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const SCRIPT = fileURLToPath(import.meta.url);
const DEFAULT_ROUNDS = 40;
/** Runtimes and stores each round makes. */
const OBJECTS_PER_ROUND = 8;
const THREADS_PER_RUNTIME = 2;
const SAMPLE = `public class Sample {
	private Integer count;
	public Integer next(Integer step) { count += step; return count; }
}
`;

/** No objects: a workspace asks its host for them. */
const SCHEMA = {
	object: () => undefined,
	childRelationship: () => undefined,
	objectNames: () => [],
	childRelationshipNames: () => [],
};

const QUERY = "class Q { void m() { x = [SELECT Id FROM ";

/** How a round lets go of what it made. */
const RELEASES = ["dispose", "collect", "teardown"];
const HOSTS = ["process", "worker"];

/**
 * Makes and uses runtimes with a workspace each, and stores (or only
 * `objects`: `runtimes` or `documents`), then lets go of them as `release`
 * says.
 */
function exercise(release, objects = "both") {
	const require = createRequire(import.meta.url);
	const { loadBackend } = require("../dist/index.js");
	const backend = loadBackend("native");
	let kept = [];
	let runtimes = [];
	for (let n = 0; n < OBJECTS_PER_ROUND; n++) {
		if (objects !== "documents") {
			const runtime = backend.createRuntime(THREADS_PER_RUNTIME);
			const workspace = runtime.createSemanticWorkspace(SCHEMA);
			workspace.indexFiles([
				["/workspace/One.cls", SAMPLE],
				["/workspace/Two.cls", SAMPLE.replace("Sample", "Other")],
			]);
			workspace.updateFile(`/workspace/Sample${n}.cls`, SAMPLE);
			// Asks the host, so the callback's reference is released too.
			workspace.completionAt("/workspace/One.cls", QUERY, QUERY.length);
			runtimes.push(runtime);
			kept.push(workspace);
		}
		if (objects !== "runtimes") {
			const documents = backend.createDocuments();
			documents.open("Sample.cls", 1, SAMPLE);
			documents.change("Sample.cls", 2, [{ range: [0, 0], text: " " }]);
			kept.push(documents);
		}
	}
	if (release === "dispose") {
		for (const object of kept) {
			object.dispose();
		}
		for (const runtime of runtimes) {
			runtime.dispose();
		}
	} else if (release === "collect") {
		kept = [];
		runtimes = [];
		globalThis.gc();
	}
	return kept.length;
}

/** Runs `rounds` worker threads one after another, each exercising the build. */
async function inWorkers(release, rounds, objects) {
	for (let round = 0; round < rounds; round++) {
		// V8's flags are the process's: workers see `gc` from the mode's process.
		const worker = new Worker(SCRIPT, { argv: ["round", release, objects] });
		const code = await new Promise((resolve, reject) => {
			worker.once("error", reject);
			worker.once("exit", resolve);
		});
		if (code !== 0) {
			throw new Error(`worker round ${round} exited with ${code}`);
		}
	}
}

function inProcesses(release, rounds) {
	for (let round = 0; round < rounds; round++) {
		const result = spawnSync(
			process.execPath,
			["--expose-gc", SCRIPT, "round", release],
			{ stdio: "inherit" },
		);
		if (result.status !== 0) {
			throw new Error(
				`process round ${round} ended with ${result.status ?? result.signal}`,
			);
		}
	}
}

const [command, ...rest] = process.argv.slice(2);
if (command === "round") {
	exercise(rest[0], rest[1]);
} else if (command === "mode") {
	const [host, release, rounds, objects] = rest;
	if (host === "worker") {
		await inWorkers(release, Number(rounds), objects);
	} else {
		inProcesses(release, Number(rounds));
	}
} else {
	const rounds = command === undefined ? DEFAULT_ROUNDS : Number(command);
	let failures = 0;
	for (const host of HOSTS) {
		for (const release of RELEASES) {
			const started = performance.now();
			const result = spawnSync(
				process.execPath,
				["--expose-gc", SCRIPT, "mode", host, release, String(rounds)],
				{ stdio: ["ignore", "inherit", "inherit"] },
			);
			const status = result.status ?? result.signal;
			const exitCode =
				typeof status === "number" && status > 255
					? `0x${status.toString(16).toUpperCase()}`
					: status;
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			console.log(
				`${host} ${release} x${rounds}: exit ${exitCode} (${seconds} s)`,
			);
			if (status !== 0) {
				failures++;
			}
		}
	}
	process.exitCode = failures === 0 ? 0 : 1;
}
