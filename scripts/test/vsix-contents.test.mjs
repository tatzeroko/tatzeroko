import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { STD_NOTICES_FILE } from "../rust-notices.mjs";
import {
	bundledPackageFolders,
	bundleRuntime,
	missingFiles,
	NOTICES_FILE,
	thirdPartyNotices,
	unwantedFiles,
} from "../vsix-contents.mjs";

const SERVER = "node_modules/@tatzeroko/language-server";
const PLUGIN = "node_modules/@tatzeroko/typescript-plugin";

let root;
beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "tz-vsix-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (file, content) => {
	const at = path.join(root, file);
	mkdirSync(path.dirname(at), { recursive: true });
	writeFileSync(
		at,
		typeof content === "string" ? content : JSON.stringify(content),
	);
};

const installPackage = (folder, name, files = {}) => {
	write(`${folder}/package.json`, {
		name,
		version: "1.0.0",
		license: "MIT",
		main: "main.js",
	});
	write(`${folder}/main.js`, `exports.name = "${name}";`);
	for (const [file, content] of Object.entries(files)) {
		write(`${folder}/${file}`, content);
	}
};

/** The extension as `pnpm deploy` leaves it, cut down to what bundling reads. */
const deploy = () => {
	for (const folder of [SERVER, PLUGIN]) {
		write(`${folder}/package.json`, {
			name: folder.slice("node_modules/".length),
			main: "dist/index.js",
			dependencies: { used: "^1.0.0" },
		});
	}
	write(
		`${SERVER}/dist/index.js`,
		'exports.startServer = () => require("used").name;',
	);
	write(`${SERVER}/dist/org-sync.js`, "exports.runSyncProcess = () => {};");
	write(`${SERVER}/dist/index.d.ts`, "");
	write(
		`${PLUGIN}/dist/index.js`,
		'const part = require("./part");\nmodule.exports = () => part;',
	);
	write(`${PLUGIN}/dist/part.js`, "exports.ok = true;");
	installPackage("node_modules/used", "used", { "License.txt": "MIT: used" });
	installPackage("node_modules/unused", "unused");
};

describe("bundleRuntime", () => {
	// As `pnpm deploy` may link the copy's files to the checkout's.
	it("leaves a hard linked original unchanged", async () => {
		deploy();
		const linked = [
			`${SERVER}/package.json`,
			`${SERVER}/dist/index.js`,
			`${PLUGIN}/dist/index.js`,
		].map((file, at) => {
			const original = path.join(root, `original-${at}`);
			linkSync(path.join(root, file), original);
			return [original, readFileSync(original, "utf8")];
		});

		(await bundleRuntime(root)).remove();

		for (const [original, content] of linked) {
			assert.equal(readFileSync(original, "utf8"), content);
		}
	});

	it("leaves bundles that load without the packages they replaced", async () => {
		deploy();
		const runtime = await bundleRuntime(root);
		const { names } = thirdPartyNotices(runtime.folders);
		runtime.remove();

		assert.deepEqual(names, ["used@1.0.0"]);
		for (const gone of [
			"node_modules/used",
			"node_modules/unused",
			`${PLUGIN}/dist/part.js`,
			`${SERVER}/dist/index.d.ts`,
		]) {
			assert.equal(existsSync(path.join(root, gone)), false, gone);
		}
		const require = createRequire(path.join(root, "package.json"));
		assert.equal(require("@tatzeroko/language-server").startServer(), "used");
		assert.deepEqual(require("@tatzeroko/typescript-plugin")(), { ok: true });
		const manifest = JSON.parse(
			readFileSync(path.join(root, SERVER, "package.json"), "utf8"),
		);
		assert.equal(manifest.dependencies, undefined);
	});
});

describe("thirdPartyNotices", () => {
	it("holds each package's licence and notices, found from a metafile", () => {
		installPackage("node_modules/@scope/b", "@scope/b", {
			LICENSE: "Licence of b\r\n",
			"thirdpartynotices.txt": "Notices of b",
		});
		installPackage("node_modules/.pnpm/a@1.0.0/node_modules/a", "a", {
			"LICENCE.md": "Licence of a",
		});
		const folders = bundledPackageFolders(
			{
				outputs: {
					"out.js": {
						inputs: {
							"src/own.js": {},
							"(disabled):node:crypto": {},
							"node_modules/@scope/b/main.js": {},
							"node_modules/.pnpm/a@1.0.0/node_modules/a/main.js": {},
						},
					},
				},
			},
			root,
		);
		const { names, text } = thirdPartyNotices(folders);
		assert.deepEqual(names, ["@scope/b@1.0.0", "a@1.0.0"]);
		assert.match(text, /@scope\/b@1\.0\.0\nLicense: MIT\n\nLicence of b\n\n/);
		assert.match(text, /Notices of b[\s\S]*Licence of a/);
	});

	it("fails for a package with no licence text", () => {
		installPackage("node_modules/bare", "bare", { NOTICE: "not a licence" });
		installPackage("node_modules/empty", "empty", { LICENSE: "\n" });
		assert.throws(
			() =>
				thirdPartyNotices([
					path.join(root, "node_modules/bare"),
					path.join(root, "node_modules/empty"),
				]),
			/no licence text for bundled packages: bare@1\.0\.0, empty@1\.0\.0/,
		);
	});
});

describe("the VSIX's file list", () => {
	const artifacts = ["wasm/tatzeroko_wasm.js", "tatzeroko.darwin-arm64.node"];
	const complete = [
		"package.json",
		"dist/extension.js",
		NOTICES_FILE,
		STD_NOTICES_FILE,
		`${SERVER}/package.json`,
		`${SERVER}/bin/server.js`,
		`${SERVER}/bin/org-sync.js`,
		`${SERVER}/dist/index.js`,
		`${SERVER}/dist/org-sync.js`,
		`${PLUGIN}/package.json`,
		`${PLUGIN}/dist/index.js`,
		...artifacts.map((file) => `artifacts/${file}`),
	];

	it("accepts a complete one", () => {
		assert.deepEqual(missingFiles(complete, artifacts), []);
		assert.deepEqual(unwantedFiles(complete, artifacts), []);
	});

	it("names each file a VSIX lacks", () => {
		for (const file of complete) {
			const listing = complete.filter((other) => other !== file);
			assert.deepEqual(missingFiles(listing, artifacts), [file]);
		}
	});

	it("names what does not belong", () => {
		const unwanted = [
			"node_modules/vscode-jsonrpc/package.json",
			"node_modules/@tatzeroko/core/dist/index.js",
			"dist/extension.meta.json",
			"dist/extension.js.map",
			"esbuild.mjs",
			"artifacts/tatzeroko.win32-x64.node",
		];
		assert.deepEqual(
			unwantedFiles([...complete, ...unwanted], artifacts),
			unwanted,
		);
	});
});
