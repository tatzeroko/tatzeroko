import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { needsCodeValidation } from "../ci-classify.mjs";

const root = new URL("../../", import.meta.url);
const workflow = readFileSync(
	new URL(".github/workflows/ci.yml", root),
	"utf8",
);
const verdictPath = new URL("../ci-verdict.mjs", import.meta.url);

function runVerdict(needs, { draft = false, alwaysSuccess = "" } = {}) {
	return spawnSync(process.execPath, [verdictPath.pathname], {
		encoding: "utf8",
		env: {
			...process.env,
			NEEDS: JSON.stringify(needs),
			CI_PULL_REQUEST_DRAFT: String(draft),
			ALWAYS_SUCCESS: alwaysSuccess,
		},
	});
}

test("classification skips only non-empty documentation-only pull request diffs", () => {
	assert.equal(needsCodeValidation(["README.md", "docs/releasing.md"]), false);
	assert.equal(
		needsCodeValidation(["README.md", "packages/core/src/index.ts"]),
		true,
	);
	assert.equal(needsCodeValidation([]), true);
});

test("non-pull-request events always classify as code", () => {
	const output = execFileSync(
		process.execPath,
		[fileURLToPath(new URL("../ci-classify.mjs", import.meta.url))],
		{
			encoding: "utf8",
			env: { ...process.env, EVENT: "push", BASE: "", HEAD: "" },
		},
	);
	assert.equal(output, "code=true\n");
});

test("workflow explicitly handles all requested draft transitions", () => {
	assert.match(
		workflow,
		/types:\s*\[opened, synchronize, reopened, ready_for_review, converted_to_draft\]/,
	);
	assert.equal(
		(workflow.match(/github\.event\.pull_request\.draft != true/g) ?? [])
			.length,
		8,
	);
	assert.equal((workflow.match(/CI_PULL_REQUEST_DRAFT:/g) ?? []).length, 2);
	assert.match(
		workflow,
		/code:\s*\$\{\{\s*steps\.classify\.outputs\.code\s*\}\}/,
	);
	assert.match(
		workflow,
		/name: Classify the pull request changes\s+id: classify/,
	);
});

test("draft verdicts fail closed even when expensive jobs are skipped", () => {
	const needs = {
		changes: { result: "success", outputs: { code: "true" } },
		build: { result: "skipped" },
	};
	const result = runVerdict(needs, { draft: true });
	assert.notEqual(result.status, 0);
	assert.match(
		result.stderr,
		/draft; full validation starts when it is ready for review/,
	);
});

test("ready code changes require every validation job to succeed", () => {
	const needs = {
		changes: { result: "success", outputs: { code: "true" } },
		build: { result: "success" },
		editor: { result: "success" },
	};
	assert.equal(runVerdict(needs).status, 0);
	needs.editor.result = "skipped";
	assert.notEqual(runVerdict(needs).status, 0);
});

test("documentation-only changes may skip suites, but failures and cancellations fail", () => {
	const needs = {
		changes: { result: "success", outputs: { code: "false" } },
		build: { result: "skipped" },
		vscode: { result: "success" },
	};
	assert.equal(runVerdict(needs, { alwaysSuccess: "vscode" }).status, 0);
	for (const result of ["failure", "cancelled"]) {
		needs.build.result = result;
		assert.notEqual(runVerdict(needs, { alwaysSuccess: "vscode" }).status, 0);
	}
});

test("a failed or cancelled classifier fails the required verdict", () => {
	for (const result of ["failure", "cancelled"]) {
		const verdict = runVerdict({
			changes: { result, outputs: { code: "false" } },
			build: { result: "skipped" },
		});
		assert.notEqual(verdict.status, 0);
	}
});

test("ready-for-review is an explicit event, so a draft verdict cannot stand in for it", () => {
	assert.match(workflow, /ready_for_review/);
	const draft = runVerdict(
		{
			changes: { result: "success", outputs: { code: "true" } },
			build: { result: "skipped" },
		},
		{ draft: true },
	);
	assert.notEqual(draft.status, 0);
	const ready = runVerdict({
		changes: { result: "success", outputs: { code: "true" } },
		build: { result: "success" },
	});
	assert.equal(ready.status, 0);
});
