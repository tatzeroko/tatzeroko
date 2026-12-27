// Records what core and its Apex engine answer on `main` (or another revision) and on the working
// tree, and compares them with core-baseline.mjs:
//
//   pnpm baseline:compare [--base <revision>] [--expect <section>,...]
//                         [--corpora <folder>] [--full]
//
// The base is built in a temporary worktree outside the repository, which is
// removed afterwards; the working tree, uncommitted changes included, is built
// in place, Rust included. `--base rust-dual-engine-c15a5e9` compares with the
// TypeScript engine, which that tag still has. Fails when a record differs outside the `--expect` sections; see
// docs/benchmarking.md for when to run it and how to read the result.
//
//   pnpm baseline:time [--base <revision>] [--corpora <folder>]
//                      [--rounds 2] [--runs 3] [--requests 5000]
//
// Times the same two builds instead: `core-baseline.mjs time` and
// `overlay-memory.mjs`, alternately, the base first in one round and the
// working tree first in the next, after one round that is discarded. It prints
// the range of each number over the rounds.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const { values } = parseArgs({
	options: {
		base: { type: "string", default: "main" },
		expect: { type: "string", default: "" },
		corpora: { type: "string", default: path.join(repositoryRoot, ".corpora") },
		full: { type: "boolean", default: false },
		time: { type: "boolean", default: false },
		rounds: { type: "string", default: "2" },
		runs: { type: "string", default: "3" },
		requests: { type: "string", default: "5000" },
	},
});
for (const option of ["rounds", "runs", "requests"]) {
	if (
		!(Number.isInteger(Number(values[option])) && Number(values[option]) > 0)
	) {
		console.error(`--${option} must be a positive whole number`);
		process.exit(2);
	}
}

// pnpm is a `.cmd` script on Windows, which only a shell runs.
const run = (command, args, cwd, env = process.env) =>
	execFileSync(command, args, {
		cwd,
		env,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
const baseline = path.join(repositoryRoot, "scripts", "core-baseline.mjs");
const overlay = path.join(repositoryRoot, "scripts", "overlay-memory.mjs");
const corpora = path.resolve(values.corpora);
const recordEnv = values.full
	? { ...process.env, TZ_BASELINE_FULL: "1" }
	: process.env;

/**
 * Times the two builds alternately and prints the range of each number. The
 * first round warms the file cache and is not counted.
 */
const timeBoth = (builds, scratchFolder) => {
	const environment = () => ({
		node: process.version,
		os: `${os.type()} ${os.release()} ${os.arch()}`,
		cpu: `${os.cpus()[0]?.model} x${os.cpus().length}`,
		memoryGiB: Math.round(os.totalmem() / 2 ** 30),
		load: os.loadavg().map((load) => Number(load.toFixed(2))),
	});
	const report = {
		base: { revision: values.base, commit: base },
		head: execFileSync(
			"git",
			["describe", "--always", "--dirty", "--exclude=*"],
			{
				cwd: repositoryRoot,
				encoding: "utf8",
			},
		).trim(),
		rounds: Number(values.rounds),
		runs: Number(values.runs),
		requests: Number(values.requests),
		start: environment(),
		samples: { base: [], head: [] },
	};

	for (let round = 0; round <= report.rounds; round++) {
		const order = round % 2 === 0 ? ["base", "head"] : ["head", "base"];
		for (const side of order) {
			console.log(
				`round ${round}${round === 0 ? " (discarded)" : ""}: ${side}, load ${os.loadavg()[0].toFixed(1)}`,
			);
			const file = (name) =>
				path.join(scratchFolder, `${name}-${side}-${round}.json`);
			run(
				"node",
				[
					baseline,
					"time",
					builds[side],
					values.runs,
					corpora,
					"--json",
					file("core"),
				],
				repositoryRoot,
			);
			run(
				"node",
				[
					overlay,
					builds[side],
					values.requests,
					corpora,
					"--json",
					file("overlay"),
				],
				repositoryRoot,
			);
			if (round === 0) {
				continue;
			}
			const core = JSON.parse(readFileSync(file("core"), "utf8"));
			const { digest, ...overlayMetrics } = JSON.parse(
				readFileSync(file("overlay"), "utf8"),
			);
			report.samples[side].push({
				...core,
				"TypeScript 7 overlay": overlayMetrics.NPSP,
				digest,
			});
		}
	}

	report.end = environment();
	const reportFile = path.join(scratchFolder, "run.json");
	writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
	printRanges(report);
	console.log(`numbers kept in ${reportFile}`);
};

/** One line per number: the range in the base, then in the working tree. */
const printRanges = ({ base: { commit }, head, samples, start, end }) => {
	console.log(
		`\nbase ${commit.slice(0, 8)} vs ${head}; ${start.cpu}, ${start.memoryGiB} GiB, Node ${start.node}`,
	);
	console.log(`load average ${start.load.join(" ")} -> ${end.load.join(" ")}`);
	const range = (side, group, metric) => {
		const found = samples[side]
			.map((sample) => sample[group]?.[metric])
			.filter((value) => value !== undefined);
		if (found.length === 0) {
			return "-";
		}
		const format = (value) => value.toFixed(value < 10 ? 3 : 0);
		return `${format(Math.min(...found))}..${format(Math.max(...found))}`;
	};
	const groups = Object.keys(samples.head[0]).filter(
		(group) => group !== "digest",
	);
	for (const group of groups) {
		console.log(`\n${group}`);
		const metrics = new Set(
			[...samples.base, ...samples.head].flatMap((sample) =>
				Object.keys(sample[group] ?? {}),
			),
		);
		for (const metric of metrics) {
			console.log(
				`  ${metric.padEnd(32)} ${range("base", group, metric).padStart(18)} ${range("head", group, metric).padStart(18)}`,
			);
		}
	}
	const digests = (side) => new Set(samples[side].map(({ digest }) => digest));
	const answers = new Set([...digests("base"), ...digests("head")]);
	console.log(
		`\noverlay answers: ${answers.size === 1 ? "same in every round of both" : "DIFFER"}`,
	);
};

/**
 * Builds core in a checkout, and the Rust engine where core has no other. A
 * stale output could outlive a moved module.
 */
const build = (checkout) => {
	rmSync(path.join(checkout, "packages/core/dist"), {
		recursive: true,
		force: true,
	});
	run("pnpm", ["--filter", "@tatzeroko/core", "build"], checkout);
	if (existsSync(path.join(checkout, "packages/core/src/apex/engine.ts"))) {
		run("pnpm", ["--filter", "@tatzeroko/native", "build:rust"], checkout);
		run("pnpm", ["--filter", "@tatzeroko/native", "build"], checkout);
	}
};

const base = execFileSync(
	"git",
	["rev-parse", "--verify", `${values.base}^{commit}`],
	{
		cwd: repositoryRoot,
		encoding: "utf8",
	},
).trim();
const scratch = mkdtempSync(path.join(tmpdir(), "tatzeroko-compare-"));
const baseCheckout = path.join(scratch, "base");
let isSame = false;
let isRecorded = false;
// Ctrl-C stops the running step, whose failure then reaches `finally`.
process.on("SIGINT", () => {});
try {
	console.log(`base ${values.base} (${base.slice(0, 7)}) in ${baseCheckout}`);
	run(
		"git",
		["worktree", "add", "--detach", baseCheckout, base],
		repositoryRoot,
	);
	run(
		"pnpm",
		["install", "--frozen-lockfile", "--prefer-offline"],
		baseCheckout,
	);
	build(baseCheckout);
	build(repositoryRoot);

	if (values.time) {
		timeBoth({ base: baseCheckout, head: repositoryRoot }, scratch);
		isRecorded = true;
		isSame = true;
	} else {
		const baseOut = path.join(scratch, "base-answers");
		const headOut = path.join(scratch, "working-tree-answers");
		run(
			"node",
			[baseline, "record", baseCheckout, baseOut, corpora],
			repositoryRoot,
			recordEnv,
		);
		run(
			"node",
			[baseline, "record", repositoryRoot, headOut, corpora],
			repositoryRoot,
			recordEnv,
		);

		const expected = values.expect ? ["--expect", values.expect] : [];
		try {
			run(
				"node",
				[baseline, "compare", baseOut, headOut, ...expected],
				repositoryRoot,
			);
			isSame = true;
		} catch {
			// compare has printed the differences.
		}
		isRecorded = true;
		console.log(`recordings kept in ${baseOut} and ${headOut}`);
	}
} finally {
	// Errors here would hide the one that ended the run.
	for (const args of [
		["worktree", "remove", "--force", baseCheckout],
		["worktree", "prune"],
	]) {
		try {
			execFileSync("git", args, { cwd: repositoryRoot, stdio: "ignore" });
		} catch {
			// Not created, or already gone.
		}
	}
	if (!isRecorded) {
		rmSync(scratch, { recursive: true, force: true });
	}
}
process.exit(isSame ? 0 : 1);
