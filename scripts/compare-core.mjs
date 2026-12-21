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
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
	},
});

// pnpm is a `.cmd` script on Windows, which only a shell runs.
const run = (command, args, cwd, env = process.env) =>
	execFileSync(command, args, {
		cwd,
		env,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
const baseline = path.join(repositoryRoot, "scripts", "core-baseline.mjs");
const corpora = path.resolve(values.corpora);
const recordEnv = values.full
	? { ...process.env, TZ_BASELINE_FULL: "1" }
	: process.env;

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
