import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { generateWorkspace } from "../synthetic-workspace.mjs";

const scripts = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const checkout = path.resolve(scripts, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "tatzeroko-measure-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Every file below a folder, relative, with a hash of its content. */
function digest(folder) {
	const hash = createHash("sha256");
	const visit = (current) => {
		for (const name of readdirSync(current).sort()) {
			const file = path.join(current, name);
			if (statSync(file).isDirectory()) {
				visit(file);
			} else {
				hash.update(path.relative(folder, file));
				hash.update(readFileSync(file));
			}
		}
	};
	visit(folder);
	return hash.digest("hex");
}

test("the generator writes the same workspace for the same seed", () => {
	const first = path.join(scratch, "first");
	const second = path.join(scratch, "second");
	const other = path.join(scratch, "other");
	const written = generateWorkspace(first, "tiny", 7);
	generateWorkspace(second, "tiny", 7);
	generateWorkspace(other, "tiny", 8);

	assert.ok(written.classes >= 100);
	assert.equal(digest(first), digest(second));
	assert.notEqual(digest(first), digest(other));
});

test("the generator refuses a folder that is not empty and writes nothing", () => {
	const folder = path.join(scratch, "occupied");
	mkdirSync(folder);
	writeFileSync(path.join(folder, "keep.txt"), "kept");
	const before = digest(folder);

	assert.throws(() => generateWorkspace(folder, "tiny"), /not empty/);
	assert.deepEqual(readdirSync(folder), ["keep.txt"]);
	assert.equal(digest(folder), before);
});

test(
	"private output holds no path or identifier",
	{ skip: !builtNative() && "packages/core or packages/native not built" },
	() => {
		const workspace = path.join(scratch, "private");
		const { knownNames } = generateWorkspace(workspace, "tiny", 3);
		const out = path.join(scratch, "private.json");
		const run = spawnSync(
			process.execPath,
			[
				path.join(scripts, "navigation-measure.mjs"),
				"measure",
				checkout,
				out,
				"--root",
				workspace,
				"--label",
				"private project",
				"--private",
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		assert.equal(run.status, 0);
		const written = readFileSync(out, "utf8");
		const [result] = JSON.parse(written).results;

		// Real measurements, not an empty or failed run.
		assert.equal(result.error, undefined);
		assert.ok(result.load.apexFiles > 100);
		assert.ok(result.incomingCalls.asked > 0);
		// stdout carries the summary, stderr the parent's progress lines.
		for (const text of [written, run.stdout, run.stderr]) {
			assert.ok(text.includes("private project"));
			for (const secret of [
				workspace,
				scratch,
				tmpdir(),
				...knownNames,
				"core-app",
				"plugin",
				"synco",
				".cls",
			]) {
				assert.ok(
					!text.toLowerCase().includes(secret.toLowerCase()),
					`output names ${secret}`,
				);
			}
		}
	},
);

function builtNative() {
	try {
		statSync(path.join(checkout, "packages/core/dist/index.js"));
		statSync(path.join(checkout, "packages/native/dist/index.js"));
		return true;
	} catch {
		return false;
	}
}
