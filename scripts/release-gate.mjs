// Checks the release workflows make before they publish anything. Each exits
// 1 with a reason when the check fails, and never assumes success.
//
//   node scripts/release-gate.mjs ci-passed <commit> [<CI run id>]
//     The required jobs of CI passed on that commit, in the given run or in
//     the latest CI run of a push of that commit.
//   node scripts/release-gate.mjs main-tip <commit>
//     Prints "true" if the commit is the tip of main, otherwise "false".
//   node scripts/release-gate.mjs protected <environment>
//     The environment exists and needs a reviewer's approval. A workflow job
//     that names a missing environment would create it without protection.
//
// Reads GITHUB_REPOSITORY and GH_TOKEN (or GITHUB_TOKEN) from the environment.

/**
 * The CI jobs a release needs, by the names GitHub gives them. Broader than
 * the ruleset's required checks: a release also needs the oldest supported
 * Node and VS Code to pass. `salesforce-native` is left out because it
 * depends on other publishers' releases from the Marketplace.
 */
const RELEASE_JOBS = [
	"checks",
	"accuracy",
	"vscode",
	"vscode-minimum",
	"node-minimum (oldest)",
	"node-minimum (newest)",
];

const repository = process.env.GITHUB_REPOSITORY ?? "tatzeroko/tatzeroko";
const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;

class GateError extends Error {}

async function api(route) {
	const response = await fetch(
		`https://api.github.com/repos/${repository}/${route}`,
		{
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
		},
	);
	if (!response.ok) {
		throw new GateError(`GET ${route}: HTTP ${response.status}`);
	}
	return response.json();
}

async function ciPassed(commit, runId) {
	let run;
	if (runId === undefined) {
		const { workflow_runs: runs } = await api(
			`actions/workflows/ci.yml/runs?head_sha=${commit}&event=push&per_page=20`,
		);
		// Newest first; a re-run keeps its id and reports its latest attempt.
		run = runs[0];
		if (run === undefined) {
			throw new GateError(`no CI run of a push of ${commit}`);
		}
	} else {
		run = await api(`actions/runs/${runId}`);
	}
	// A pull request from a fork can name its branch main, so the run must be
	// of a push to this repository, not merely of a commit called main.
	if (
		run.path !== ".github/workflows/ci.yml" ||
		run.head_sha !== commit ||
		run.event !== "push" ||
		run.head_repository?.full_name !== repository
	) {
		throw new GateError(
			`run ${run.id} is not a CI run of a push of ${commit} to ${repository}`,
		);
	}

	const { jobs } = await api(
		`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
	);
	const failures = [];
	for (const name of RELEASE_JOBS) {
		const job = jobs.find((candidate) => candidate.name === name);
		if (job === undefined) {
			failures.push(`${name}: not in run ${run.id}`);
		} else if (job.conclusion !== "success") {
			failures.push(`${name}: ${job.conclusion ?? job.status}`);
		}
	}
	if (failures.length > 0) {
		throw new GateError(
			`CI run ${run.id} of ${commit} did not pass every job a release needs:\n  ${failures.join("\n  ")}`,
		);
	}
	console.log(
		`CI run ${run.id} of ${commit}: ${RELEASE_JOBS.join(", ")} passed`,
	);
}

async function mainTip(commit) {
	const tip = await api("commits/main");
	console.log(tip.sha === commit ? "true" : "false");
}

async function isProtected(name) {
	const environment = await api(`environments/${encodeURIComponent(name)}`);
	const approval = environment.protection_rules?.find(
		(rule) => rule.type === "required_reviewers",
	);
	if (approval === undefined) {
		throw new GateError(
			`environment "${name}" requires no reviewer, so nothing would wait for approval`,
		);
	}
	console.log(`environment "${name}" requires a reviewer's approval`);
}

const [command, ...args] = process.argv.slice(2);
try {
	if (command === "ci-passed" && (args.length === 1 || args.length === 2)) {
		await ciPassed(args[0], args[1]);
	} else if (command === "main-tip" && args.length === 1) {
		await mainTip(args[0]);
	} else if (command === "protected" && args.length === 1) {
		await isProtected(args[0]);
	} else {
		console.error(
			"usage: release-gate.mjs ci-passed <commit> [<run id>] | main-tip <commit> | protected <environment>",
		);
		process.exit(2);
	}
} catch (error) {
	if (!(error instanceof GateError)) {
		throw error;
	}
	console.error(`::error::${error.message}`);
	process.exit(1);
}
