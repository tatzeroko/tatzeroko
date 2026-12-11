// Starts and ends the Node-API build many times, the ways a host ends it: in
// processes and in worker threads, with its objects disposed, collected, or
// left to the environment's teardown. Each mode runs in a process of its own,
// so that a crash names the mode that caused it.
//
//   node scripts/lifecycle-stress.mjs [rounds]
//
// Needs `build:rust` and `build`. Exits with 1 when any mode's process does
// not exit cleanly, or, on Linux, when a disposed extractor leaves a thread.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const SCRIPT = fileURLToPath(import.meta.url);
const DEFAULT_ROUNDS = 40;
/** Extractors and stores each round makes, each extractor with its own threads. */
const OBJECTS_PER_ROUND = 8;
const THREADS_PER_EXTRACTOR = 2;
const SAMPLE = `public class Sample {
	private Integer count;
	public Integer next(Integer step) { count += step; return count; }
}
`;

/** Linux's thread name of an extractor's threads, cut to 15 bytes. */
const EXTRACTOR_THREAD = "tatzeroko-facts";

/** How a round lets go of what it made. */
const RELEASES = ["dispose", "collect", "teardown"];
const HOSTS = ["process", "worker"];

/**
 * Makes and uses extractors and stores (or only `objects`: `extractors` or
 * `documents`), then lets go of them as `release` says.
 */
function exercise(release, objects = "both") {
	const require = createRequire(import.meta.url);
	const { loadBackend } = require("../dist/index.js");
	const backend = loadBackend("native");
	let kept = [];
	for (let n = 0; n < OBJECTS_PER_ROUND; n++) {
		if (objects !== "documents") {
			const extractor = backend.createFactsExtractor(THREADS_PER_EXTRACTOR);
			extractor.extract([SAMPLE, SAMPLE]);
			kept.push(extractor);
		}
		if (objects !== "extractors" && backend.createDocuments) {
			const documents = backend.createDocuments();
			documents.open("Sample.cls", 1, SAMPLE);
			documents.change("Sample.cls", 2, [{ start: 0, end: 0, text: " " }]);
			kept.push(documents);
		}
	}
	if (release === "dispose") {
		for (const object of kept) {
			object.dispose();
		}
		const left = extractorThreads();
		if (left > 0) {
			throw new Error(`${left} extractor threads outlived dispose`);
		}
	} else if (release === "collect") {
		kept = [];
		globalThis.gc();
	}
	return kept.length;
}

/** This process's extractor threads, counted on Linux only (0 elsewhere). */
function extractorThreads() {
	if (process.platform !== "linux") {
		return 0;
	}
	return readdirSync("/proc/self/task").filter(
		(task) =>
			readFileSync(`/proc/self/task/${task}/comm`, "utf8").trim() ===
			EXTRACTOR_THREAD,
	).length;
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
