// `core-baseline.mjs compare` on hand-written recordings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"core-baseline.mjs",
);
const scratch = mkdtempSync(path.join(tmpdir(), "core-baseline-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let recordings = 0;
/** A recording of one corpus, from `[section, key, value]` records. */
const recording = (records) => {
	const folder = path.join(scratch, String(recordings++));
	mkdirSync(folder);
	const lines = records.map(([section, key, value]) =>
		JSON.stringify({ section, key, value }),
	);
	writeFileSync(path.join(folder, "corpus.jsonl"), `${lines.join("\n")}\n`);
	return folder;
};

const compare = (a, b, expected = []) => {
	const args = [script, "compare", a, b];
	if (expected.length > 0) {
		args.push("--expect", expected.join(","));
	}
	const { status, stdout } = spawnSync(process.execPath, args, {
		encoding: "utf8",
	});
	return { status, stdout };
};

const base = [
	["facts", "A.cls", 1],
	["definitions", "A.cls", 2],
];

test("passes identical recordings", () => {
	assert.equal(compare(recording(base), recording(base)).status, 0);
});

test("fails a section a change adds, unless it is expected", () => {
	const added = [...base, ["document symbols", "A.cls", 3]];
	const before = recording(base);
	const now = recording(added);
	const unexpected = compare(before, now);
	assert.equal(unexpected.status, 1);
	assert.match(unexpected.stdout, /only in B: document symbols A\.cls/);
	const expected = compare(before, now, ["document symbols"]);
	assert.equal(expected.status, 0, expected.stdout);
	assert.match(expected.stdout, /^EXPECTED corpus\.jsonl/m);
});

test("passes a section a change removes only when expected", () => {
	const removed = [base[0]];
	assert.equal(compare(recording(base), recording(removed)).status, 1);
	assert.equal(
		compare(recording(base), recording(removed), ["definitions"]).status,
		0,
	);
});

test("fails a key written twice, even in an expected section", () => {
	const twice = [...base, ["definitions", "A.cls", 2]];
	const result = compare(recording(base), recording(twice), ["definitions"]);
	assert.equal(result.status, 1);
	assert.match(result.stdout, /written twice in B: definitions A\.cls/);
});

test("fails a changed record outside the expected sections", () => {
	const changed = [base[0], ["definitions", "A.cls", 9]];
	assert.equal(
		compare(recording(base), recording(changed), ["facts"]).status,
		1,
	);
	assert.equal(
		compare(recording(base), recording(changed), ["definitions"]).status,
		0,
	);
});

test("fails a corpus that one recording lacks, whatever is expected", () => {
	const missing = path.join(scratch, String(recordings++));
	mkdirSync(missing);
	const result = compare(recording(base), missing, ["facts", "definitions"]);
	assert.equal(result.status, 1);
	assert.match(result.stdout, /no corpus\.jsonl in B/);
});
