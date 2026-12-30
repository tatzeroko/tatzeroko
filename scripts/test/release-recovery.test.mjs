// The checks release.extensions.yml makes before it publishes, each run as the
// workflow runs it, on synthetic API answers shaped like GitHub's and on
// stand-in VSIXs. `gh` and `vsce` are replaced by scripts that only answer from
// a file and record their arguments: nothing is published or requested.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
const script = (name) => path.join(repositoryRoot, "scripts", name);

/** The scripts need these; the release job (Linux) has them all. */
const missing = ["bash", "jq", "sha256sum"].filter(
	(tool) => spawnSync(tool, ["--version"]).error,
);
const skip =
	process.platform === "win32" ||
	(process.platform !== "linux" && missing.length > 0)
		? "needs bash, jq and sha256sum"
		: false;

const scratch = mkdtempSync(path.join(tmpdir(), "release-recovery-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let folders = 0;
const folder = () => {
	const created = path.join(scratch, String(folders++));
	mkdirSync(created);
	return created;
};

const executable = (file, text) => {
	writeFileSync(file, text);
	chmodSync(file, 0o755);
};

/** `gh api [--paginate] <route> [--jq <filter>]`, answered from a file. */
const FAKE_GH = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2).filter((arg) => arg !== "api");
const at = args.indexOf("--jq");
const filter = at === -1 ? undefined : args.splice(at, 2)[1];
const paginate = args.includes("--paginate");
const route = args.find((arg) => arg !== "--paginate");
const pages = JSON.parse(require("node:fs").readFileSync(process.env.FAKE_GH, "utf8"))[route];
if (!pages) {
	console.error("gh: Not Found (HTTP 404) " + route);
	process.exit(1);
}
for (const page of paginate ? pages : pages.slice(0, 1)) {
	if (page === null) {
		console.error("gh: Server Error (HTTP 502)");
		process.exit(1);
	}
	const json = JSON.stringify(page);
	process.stdout.write(
		filter ? execFileSync("jq", ["-r", "-c", filter], { input: json }) : json,
	);
}
`;

const REPOSITORY = "tatzeroko/tatzeroko";
const REVISION = "a".repeat(40);
const SHA256 = "b".repeat(64);
const RUN_ROUTE = `repos/${REPOSITORY}/actions/runs/7`;
const JOBS_ROUTE = `${RUN_ROUTE}/jobs?per_page=100`;
const ALL_JOBS_ROUTE = `${RUN_ROUTE}/jobs?per_page=100&filter=all`;
const TAG_ROUTE = `repos/${REPOSITORY}/commits/refs/tags/extension-1.2.3`;
const COMPARE_ROUTE = `repos/${REPOSITORY}/compare/${REVISION}...main`;
const EXCUSABLE = "Targets / Install linux-x64";
const BY_HAND = `linux-x64 ${SHA256}`;

const passed = (name) => ({
	name,
	conclusion: "success",
	runner_id: 1,
	runner_name: "runner",
	steps: [{ name: "step" }],
});
const neverStarted = {
	name: EXCUSABLE,
	conclusion: "cancelled",
	runner_id: 0,
	runner_name: "",
	steps: [],
};

/** A tag run whose every job passed but publishing. */
const tagRun = () => ({
	path: ".github/workflows/release.extensions.yml",
	event: "push",
	head_repository: { full_name: REPOSITORY },
	head_branch: "extension-1.2.3",
	head_sha: REVISION,
});
const jobs = () => [
	...Array.from({ length: 19 }, (_, index) => passed(`Targets / ${index}`)),
	passed(EXCUSABLE),
	{ name: "Publish VSIX", conclusion: "failure" },
];
const replaced = (list, job) =>
	list.map((other) => (other.name === job.name ? job : other));

/**
 * Runs the check of the earlier run with the answers GitHub would give,
 * changed by `change`.
 */
const checkRun = ({ change = () => {}, env = {} } = {}) => {
	const answers = {
		run: tagRun(),
		jobs: jobs(),
		allJobs: undefined,
		tag: { sha: REVISION },
		status: { status: "identical" },
	};
	change(answers);
	const work = folder();
	const bin = path.join(work, "bin");
	mkdirSync(bin);
	executable(path.join(bin, "gh"), FAKE_GH);
	const routes = {
		[RUN_ROUTE]: [answers.run],
		[JOBS_ROUTE]: [{ jobs: answers.jobs }],
		[ALL_JOBS_ROUTE]: answers.allJobs ?? [{ jobs: answers.jobs }],
		[TAG_ROUTE]: [answers.tag],
		[COMPARE_ROUTE]: [answers.status],
	};
	writeFileSync(path.join(work, "answers.json"), JSON.stringify(routes));
	const output = path.join(work, "output");
	writeFileSync(output, "");
	const result = spawnSync("bash", [script("release-tested-run.sh")], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${bin}${path.delimiter}${process.env.PATH}`,
			FAKE_GH: path.join(work, "answers.json"),
			GITHUB_REF: "refs/heads/main",
			GITHUB_REPOSITORY: REPOSITORY,
			GITHUB_OUTPUT: output,
			TESTED_RUN: "7",
			TESTED_SHA256: SHA256,
			BY_HAND: "",
			...env,
		},
	});
	return { ...result, githubOutput: readFileSync(output, "utf8") };
};

const rejects = (result, reason) => {
	assert.equal(result.status, 1, result.stdout + result.stderr);
	assert.match(result.stdout + result.stderr, reason);
	assert.equal(
		result.githubOutput ?? "",
		"",
		"nothing is passed on to publish",
	);
};

test("accepts a tested tag run and passes on its tag", { skip }, () => {
	const result = checkRun();
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(
		result.githubOutput,
		`tag=extension-1.2.3\nversion=1.2.3\nrevision=${REVISION}\n`,
	);
});

test(
	"ignores how the tag run's checking and publishing jobs ended",
	{ skip },
	() => {
		const result = checkRun({
			change: (answers) => {
				answers.jobs.push(
					{ name: "Verify release VSIXs", conclusion: "failure" },
					{ name: "Publish Marketplace", conclusion: "failure" },
					{ name: "Publish Open VSX", conclusion: "skipped" },
					{ name: "Open VSX readiness", conclusion: "skipped" },
					{ name: "Attach GitHub release assets", conclusion: "cancelled" },
				);
			},
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
	},
);

test("rejects a dispatch that is not on main", { skip }, () => {
	rejects(
		checkRun({ env: { GITHUB_REF: "refs/heads/topic" } }),
		/dispatch on main/,
	);
});

test("rejects inputs that are not full SHA-256s", { skip }, () => {
	for (const sha of ["", "b".repeat(63), "B".repeat(64)]) {
		rejects(checkRun({ env: { TESTED_SHA256: sha } }), /full SHA-256/);
	}
	for (const byHand of ["linux-x64", `linux-x64 ${"b".repeat(8)}`]) {
		rejects(checkRun({ env: { BY_HAND: byHand } }), /<target> <full sha256>/);
	}
});

test(
	"rejects a run of another workflow, event, repository or branch",
	{
		skip,
	},
	() => {
		for (const wrong of [
			{ path: ".github/workflows/ci.yml" },
			{ event: "workflow_dispatch" },
			{ head_repository: { full_name: "someone/tatzeroko" } },
			{ head_branch: "main" },
			{ head_branch: "extension-1.2" },
		]) {
			rejects(
				checkRun({ change: (answers) => Object.assign(answers.run, wrong) }),
				/not a release tag run/,
			);
		}
	},
);

test("rejects a run with fewer jobs than a release has", { skip }, () => {
	rejects(
		checkRun({ change: (answers) => answers.jobs.splice(0, 1) }),
		/fewer jobs/,
	);
});

test("rejects a run with a failed, cancelled or skipped job", { skip }, () => {
	for (const conclusion of ["failure", "cancelled", "skipped", null]) {
		rejects(
			checkRun({
				change: (answers) => {
					answers.jobs[0].conclusion = conclusion;
				},
			}),
			/not every build and test/,
		);
	}
});

test(
	"excuses the one job tested by hand that never got a runner",
	{
		skip,
	},
	() => {
		const result = checkRun({
			env: { BY_HAND },
			change: (answers) => {
				answers.jobs = replaced(answers.jobs, neverStarted);
			},
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /never got a runner; tested by hand/);
	},
);

test(
	"rejects excusing a job that ran, is missing or is listed twice",
	{
		skip,
	},
	() => {
		for (const change of [
			// Passed, so it needed no excuse.
			(answers) => answers,
			(answers) => {
				answers.jobs = replaced(answers.jobs, {
					...neverStarted,
					conclusion: "failure",
				});
			},
			(answers) => {
				answers.jobs = replaced(answers.jobs, {
					...neverStarted,
					runner_id: 5,
				});
			},
			(answers) => {
				answers.jobs = replaced(answers.jobs, {
					...neverStarted,
					steps: [{ name: "set up job" }],
				});
			},
			(answers) => {
				answers.jobs = answers.jobs.map((job) =>
					job.name === EXCUSABLE ? passed("Targets / other") : job,
				);
			},
			(answers) => {
				answers.jobs = [
					...replaced(answers.jobs, neverStarted),
					{ ...neverStarted },
				];
			},
		]) {
			rejects(
				checkRun({ env: { BY_HAND }, change }),
				/not a single job that was cancelled/,
			);
		}
	},
);

const X64 = "Targets / Install darwin-x64";
const ARM64 = "Targets / Install darwin-arm64";
const macJobs = (answers) => {
	answers.jobs.splice(0, 2);
	answers.jobs.push(
		{ ...neverStarted, name: ARM64 },
		{ ...neverStarted, name: X64 },
	);
};

test("excuses one macOS job tested by hand", { skip }, () => {
	const result = checkRun({
		env: { BY_HAND: `darwin-arm64 ${SHA256}` },
		change: (answers) => {
			answers.jobs.splice(0, 1);
			answers.jobs.push({ ...neverStarted, name: ARM64 });
		},
	});
	assert.equal(result.status, 0, result.stdout + result.stderr);
});

test(
	"rejects pairs and requires every other macOS job to pass",
	{ skip },
	() => {
		for (const byHand of [
			`linux-x64 ${SHA256},darwin-x64 ${SHA256}`,
			`darwin-arm64 ${SHA256},darwin-arm64 ${SHA256}`,
		]) {
			rejects(checkRun({ env: { BY_HAND: byHand } }), /<target> <full sha256>/);
		}
		rejects(
			checkRun({
				env: { BY_HAND: `darwin-arm64 ${SHA256}` },
				change: macJobs,
			}),
			/not every build and test/,
		);
		// The second of the two was not excused and failed.
		rejects(
			checkRun({
				env: { BY_HAND: `darwin-arm64 ${SHA256}` },
				change: (answers) => {
					macJobs(answers);
					answers.jobs.at(-1).conclusion = "failure";
				},
			}),
			/not every build and test/,
		);
	},
);

test("rejects excusing a job that ran in an earlier attempt", { skip }, () => {
	rejects(
		checkRun({
			env: { BY_HAND },
			change: (answers) => {
				answers.jobs = replaced(answers.jobs, neverStarted);
				// The failure is on the second page of all attempts' jobs.
				answers.allJobs = [
					{ jobs: answers.jobs },
					{ jobs: [{ ...passed(EXCUSABLE), conclusion: "failure" }] },
				];
			},
		}),
		/ran or did not end cancelled in an earlier attempt/,
	);
});

test("rejects when a page of the jobs cannot be read", { skip }, () => {
	rejects(
		checkRun({
			env: { BY_HAND },
			change: (answers) => {
				answers.jobs = replaced(answers.jobs, neverStarted);
				answers.allJobs = [{ jobs: answers.jobs }, null];
			},
		}),
		/HTTP 502/,
	);
});

test(
	"rejects a tag that moved and a revision that is not on main",
	{
		skip,
	},
	() => {
		rejects(
			checkRun({
				change: (answers) => {
					answers.tag.sha = "c".repeat(40);
				},
			}),
			/no longer names/,
		);
		for (const status of ["behind", "diverged"]) {
			rejects(
				checkRun({
					change: (answers) => {
						answers.status.status = status;
					},
				}),
				/is not on main/,
			);
		}
	},
);

const TARGETS = [
	"alpine-arm64",
	"alpine-x64",
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"universal",
	"win32-arm64",
	"win32-x64",
];
const sha256 = (content) => createHash("sha256").update(content).digest("hex");

/** A `vsix/` as the targets job uploads it, changed by `change`. */
const checkFiles = ({ change = () => {}, env = {} } = {}) => {
	const work = folder();
	const vsix = path.join(work, "vsix");
	mkdirSync(vsix);
	mkdirSync(path.join(work, "scripts"));
	cpSync(
		script("check-sha256.mjs"),
		path.join(work, "scripts/check-sha256.mjs"),
	);
	const files = TARGETS.map((target) => {
		const name = `tatzeroko-vscode-${target}.vsix`;
		const content = `vsix of ${target}`;
		return {
			name,
			content,
			sum: sha256(content),
			record: {
				vsix: name,
				version: "1.2.3",
				revision: REVISION,
				dirty: false,
				sha256: sha256(content),
			},
		};
	});
	const listed = [...files];
	change({ files, listed });
	for (const { name, content, record } of files) {
		writeFileSync(path.join(vsix, name), content);
		writeFileSync(path.join(vsix, `${name}.json`), JSON.stringify(record));
	}
	const sums = listed.map(({ sum, name }) => `${sum}  ${name}\n`).join("");
	writeFileSync(path.join(vsix, "SHA256SUMS"), sums);
	return spawnSync("bash", [script("release-tested-files.sh")], {
		cwd: work,
		encoding: "utf8",
		env: {
			...process.env,
			VERSION: "1.2.3",
			REVISION,
			TESTED_SHA256: sha256(sums),
			BY_HAND: "",
			...env,
		},
	});
};

test("accepts the nine files as tested", { skip }, () => {
	const result = checkFiles({
		env: {
			BY_HAND: `linux-x64 ${sha256("vsix of linux-x64")}`,
		},
	});
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const dryRun = checkFiles({ env: { TESTED_SHA256: "" } });
	assert.equal(dryRun.status, 0, dryRun.stdout + dryRun.stderr);
});

test("rejects a SHA256SUMS other than the tested one", { skip }, () => {
	rejects(
		checkFiles({ env: { TESTED_SHA256: SHA256 } }),
		/tested-sha256 differs/,
	);
});

test("checks both VSIXs tested by hand", { skip }, () => {
	const arm64 = `darwin-arm64 ${sha256("vsix of darwin-arm64")}`;
	const passes = checkFiles({
		env: { BY_HAND: `${arm64},darwin-x64 ${sha256("vsix of darwin-x64")}` },
	});
	assert.equal(passes.status, 0, passes.stdout + passes.stderr);
	rejects(
		checkFiles({ env: { BY_HAND: `${arm64},darwin-x64 ${SHA256}` } }),
		/darwin-x64 VSIX in SHA256SUMS is not the one tested by hand/,
	);
});

test("rejects a VSIX other than the one tested by hand", { skip }, () => {
	rejects(checkFiles({ env: { BY_HAND } }), /not the one tested by hand/);
});

test(
	"rejects other than nine listed VSIXs, and a changed one",
	{
		skip,
	},
	() => {
		rejects(
			checkFiles({ change: ({ listed }) => listed.pop() }),
			/does not list nine/,
		);
		rejects(
			checkFiles({
				change: ({ files }) => {
					files[0].content = "rebuilt";
				},
			}),
			/alpine-arm64\.vsix: [0-9a-f]{64}, listed/,
		);
	},
);

test(
	"rejects a build record of another release or a dirty tree",
	{
		skip,
	},
	() => {
		for (const wrong of [
			{ version: "1.2.4" },
			{ revision: "c".repeat(40) },
			{ dirty: true },
			{ sha256: SHA256 },
		]) {
			rejects(
				checkFiles({
					change: ({ files }) => Object.assign(files[3].record, wrong),
				}),
				/does not match the release/,
			);
		}
	},
);

/** Runs the platforms' publish step with a `vsce` that records its call. */
const publish = (targets) => {
	const work = folder();
	mkdirSync(path.join(work, "vsix"));
	for (const target of targets) {
		writeFileSync(path.join(work, `vsix/tatzeroko-vscode-${target}.vsix`), "");
	}
	const vsce = path.join(work, "vsce");
	executable(vsce, '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > called\n');
	const result = spawnSync(
		"bash",
		[script("release-publish-platforms.sh"), vsce],
		{ cwd: work, encoding: "utf8" },
	);
	const called = path.join(work, "called");
	return {
		...result,
		called: existsSync(called) ? readFileSync(called, "utf8") : undefined,
	};
};

test(
	"publishes the eight platforms and leaves out the universal VSIX",
	{
		skip,
	},
	() => {
		const result = publish(TARGETS);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.equal(result.called.match(/\.vsix$/gm).length, 8);
		assert.doesNotMatch(result.called, /universal/);
	},
);

test("publishes nothing without eight platforms", { skip }, () => {
	const result = publish(TARGETS.slice(1));
	assert.equal(result.status, 1);
	assert.match(result.stdout, /expected eight platform VSIXs/);
	assert.equal(result.called, undefined);
});

test("the workflow runs these scripts", () => {
	const workflow = readFileSync(
		path.join(repositoryRoot, ".github/workflows/release.extensions.yml"),
		"utf8",
	);
	for (const name of [
		"release-tested-run.sh",
		"release-tested-files.sh",
		"release-publish-platforms.sh",
	]) {
		assert.ok(workflow.includes(`run: bash scripts/${name}`), name);
	}
	// A job renamed here but not in the check would make every tag run whose
	// publishing failed unrecoverable.
	const check = readFileSync(script("release-tested-run.sh"), "utf8");
	const jobNames = workflow
		.slice(workflow.indexOf("\njobs:"))
		.matchAll(/^ {4}name: (.+)$/gm);
	for (const [, name] of jobNames) {
		if (name !== "Version" && name !== "Targets") {
			assert.ok(check.includes(`"${name}"`), name);
		}
	}
});
