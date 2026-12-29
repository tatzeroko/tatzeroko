import assert from "node:assert/strict";
import test from "node:test";
import {
	findMissingTargets,
	parseSha256Sums,
	targetFromVsix,
	verifyOpenVsx,
} from "../check-open-vsx.mjs";

const extensionId = "tatzeroko.tatzeroko-vscode";
const version = "0.4.0";
const targets = ["linux-x64", "darwin-arm64", "universal"];

const sha256ByTarget = Object.fromEntries(
	targets.map((target) => [target, `hash-of-${target}`]),
);

const response = (status, body = {}) => ({
	status,
	ok: status >= 200 && status < 300,
	json: async () => body,
	text: async () => body,
});

/** The registry's answers: a target's record, and the hash its record links. */
const published = (url, hashOf = (target) => `hash-of-${target}`) => {
	if (url.endsWith(".sha256")) {
		return response(200, `${hashOf(url.slice(0, -".sha256".length))}\n`);
	}
	const target = url.split("/").at(-2);
	return response(200, {
		version,
		targetPlatform: target,
		files: { sha256: `${target}.sha256` },
	});
};

test("targetFromVsix reads platform and universal artifact names", () => {
	assert.equal(targetFromVsix("tatzeroko-vscode-linux-x64.vsix"), "linux-x64");
	assert.equal(targetFromVsix("tatzeroko-vscode-universal.vsix"), "universal");
	assert.equal(targetFromVsix("SHA256SUMS"), undefined);
});

test("findMissingTargets checks each exact target record", async () => {
	const missing = await findMissingTargets({
		extensionId,
		version,
		expectedTargets: targets,
		sha256ByTarget,
		fetchImpl: async (url) => {
			if (url.endsWith("/universal/0.4.0")) {
				return response(404);
			}
			return published(url);
		},
	});
	assert.deepEqual(missing, ["universal"]);
});

test("verifyOpenVsx retries an incomplete publication and succeeds when it settles", async () => {
	let attempt = 0;
	const messages = [];
	await verifyOpenVsx({
		extensionId,
		version,
		expectedTargets: targets,
		sha256ByTarget,
		attempts: 2,
		delayMs: 0,
		fetchImpl: async (url) => {
			if (attempt === 0 && url.endsWith("/universal/0.4.0")) {
				return response(404);
			}
			return published(url);
		},
		sleepImpl: async () => {
			attempt++;
		},
		log: (message) => messages.push(message),
	});
	assert.match(messages[0], /lacks universal/);
	assert.match(messages[1], /linux-x64, darwin-arm64, universal/);
});

test("verifyOpenVsx fails after bounded retries when a target is missing", async () => {
	await assert.rejects(
		verifyOpenVsx({
			extensionId,
			version,
			expectedTargets: targets,
			sha256ByTarget,
			attempts: 1,
			fetchImpl: async (url) =>
				url.endsWith("/universal/0.4.0") ? response(404) : published(url),
			log: () => {},
		}),
		/Open VSX does not list .* universal/,
	);
});

test("verifyOpenVsx retries transient registry failures", async () => {
	let failed = true;
	await verifyOpenVsx({
		extensionId,
		version,
		expectedTargets: targets,
		sha256ByTarget,
		attempts: 2,
		delayMs: 0,
		fetchImpl: async (url) => {
			if (failed) {
				failed = false;
				throw new Error("network reset");
			}
			return published(url);
		},
		sleepImpl: async () => {},
		log: () => {},
	});
});

test("verifyOpenVsx reports registry read failure after bounded retries", async () => {
	await assert.rejects(
		verifyOpenVsx({
			extensionId,
			version,
			expectedTargets: targets,
			sha256ByTarget,
			attempts: 1,
			fetchImpl: async () => {
				throw new Error("network reset");
			},
			log: () => {},
		}),
		/could not verify Open VSX publication: network reset/,
	);
});

test("parseSha256Sums reads each target's hash", () => {
	assert.deepEqual(
		parseSha256Sums(
			"aa  tatzeroko-vscode-linux-x64.vsix\nbb  tatzeroko-vscode-universal.vsix\n",
		),
		{ "linux-x64": "aa", universal: "bb" },
	);
});

test("verifyOpenVsx fails at once on a published file that differs", async () => {
	let waits = 0;
	await assert.rejects(
		verifyOpenVsx({
			extensionId,
			version,
			expectedTargets: targets,
			sha256ByTarget,
			attempts: 3,
			fetchImpl: async (url) => published(url, () => "rebuilt"),
			sleepImpl: async () => waits++,
			log: () => {},
		}),
		/Open VSX holds rebuilt, the release hash-of-/,
	);
	assert.equal(waits, 0);
});
