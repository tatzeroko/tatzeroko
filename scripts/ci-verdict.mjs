// The verdict behind CI's required `checks` and `vscode` contexts (decision
// 10). The context must not go green while a mandatory job of the policy is
// red, cancelled or unexpectedly skipped, and must still report on a
// documentation-only pull request, where the suites are skipped by design.
//
// Reads Actions' `toJSON(needs)` for the jobs this verdict depends on:
//
// - the change classification (`changes`) must have succeeded and reported
//   `code=true` or `code=false`; anything else fails closed, so a broken
//   classification can never skip every job and pass;
// - `code=true`: every needed job must have succeeded;
// - `code=false`: every needed job must have succeeded or been skipped —
//   the documented policy for a pull request that touches only `*.md` and
//   `docs/**` — and a failure or cancellation still fails. Jobs named in
//   ALWAYS_SUCCESS must succeed even then: a context that reports in both
//   modes can never be the one that was skipped.
//
// env: CI_VERDICT_CONTEXT — this check's own name, for the message.
//      NEEDS — `toJSON(needs)` of the verdict job.
//      ALWAYS_SUCCESS — comma-separated jobs required in both modes.

const context = process.env.CI_VERDICT_CONTEXT ?? "checks";

/** Fail the check with a workflow error annotation. */
function fail(message) {
	console.error(`::error::${context}: ${message}`);
	process.exit(1);
}

let needs;
try {
	needs = JSON.parse(process.env.NEEDS ?? "");
} catch {
	fail("no parseable needs payload");
}
if (needs === null || typeof needs !== "object" || Array.isArray(needs)) {
	fail("the needs payload is not an object");
}

const changes = needs.changes;
if (changes === undefined) {
	fail("the change classification is not among the verdict's needs");
}
if (changes.result !== "success") {
	fail(`the change classification is ${changes.result ?? "absent"}`);
}
const code = changes.outputs?.code;
if (code !== "true" && code !== "false") {
	fail(`the change classification reported ${JSON.stringify(code)}`);
}
if (process.env.CI_PULL_REQUEST_DRAFT === "true") {
	fail(
		"the pull request is a draft; full validation starts when it is ready for review",
	);
}

const wrong = [];
const alwaysSuccess = (process.env.ALWAYS_SUCCESS ?? "")
	.split(",")
	.filter(Boolean);
for (const [name, job] of Object.entries(needs)) {
	const result = job?.result ?? "absent";
	const acceptable =
		code === "true" || alwaysSuccess.includes(name)
			? ["success"]
			: ["success", "skipped"];
	if (!acceptable.includes(result)) {
		wrong.push(`${name}: ${result}`);
	}
}
if (wrong.length > 0) {
	fail(
		`${code === "true" ? "a code change" : "a documentation-only change"}, but ${wrong.join(", ")}`,
	);
}
console.log(
	`${context}: ${code === "true" ? "a code change, every needed job succeeded" : "a documentation-only change, the skipped jobs are the policy"}`,
);
