import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	addonBuild,
	crateNotices,
	linkedCrates,
	stdNotices,
	WASM_BUILD,
} from "../rust-notices.mjs";

let root;
beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "tz-rust-notices-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A crate as `cargo metadata` describes it, with these files. */
const crate = (name, files = {}, rest = {}) => {
	const folder = path.join(root, name);
	mkdirSync(folder, { recursive: true });
	for (const [file, content] of Object.entries(files)) {
		writeFileSync(path.join(folder, file), content);
	}
	return {
		name,
		version: "1.0.0",
		license: "MIT",
		manifest_path: path.join(folder, "Cargo.toml"),
		...rest,
	};
};

const NAPI = { repository: "https://github.com/napi-rs/napi-rs.git" };

describe("crateNotices", () => {
	it("holds every licence and notice text of each crate", () => {
		const { names, text } = crateNotices([
			crate("zeta", { "license-mit": "zeta MIT", COPYRIGHT: "zeta authors" }),
			crate("alpha", {
				"LICENSE-APACHE": "alpha Apache\r\n",
				UNLICENSE: "alpha Unlicense",
				"lib.rs": "not a licence",
			}),
		]);
		assert.deepEqual(names, ["alpha@1.0.0", "zeta@1.0.0"]);
		for (const part of [
			"alpha Apache",
			"alpha Unlicense",
			"zeta MIT",
			"zeta authors",
		]) {
			assert.ok(text.includes(part), part);
		}
		assert.ok(!text.includes("not a licence"));
		assert.ok(!text.includes("\r"));
	});

	it("reads the licence file a manifest names", () => {
		const { text } = crateNotices([
			crate("odd", { TERMS: "odd terms" }, { license_file: "TERMS" }),
		]);
		assert.ok(text.includes("odd terms"));
	});

	it("fails for every crate without a licence text", () => {
		assert.throws(
			() =>
				crateNotices([
					crate("bare", { NOTICE: "only a notice" }),
					crate("blank", { LICENSE: "\n" }),
				]),
			/no licence text for linked crates: bare@1\.0\.0, blank@1\.0\.0/,
		);
	});

	it("supplies the text of a listed crate that publishes none", () => {
		const { text } = crateNotices([crate("napi", {}, NAPI)]);
		assert.ok(text.includes("Copyright (c) 2020-present LongYinan"));
	});

	it("fails for a listed crate that changed licence or repository", () => {
		for (const change of [
			{ license: "Apache-2.0" },
			{ repository: "https://example.com/napi" },
		]) {
			assert.throws(
				() => crateNotices([crate("napi", {}, { ...NAPI, ...change })]),
				/napi@1\.0\.0/,
			);
		}
	});
});

// The real graph, so that a new dependency without a licence text fails here
// and not at a release. Needs cargo and the pinned toolchain.
describe("the shipped builds", () => {
	const namesOf = (builds) =>
		crateNotices(linkedCrates(builds)).names.map((id) => id.split("@")[0]);

	it("lists what each target links, and nothing only the compiler runs", () => {
		const wasm = namesOf([WASM_BUILD]);
		assert.ok(wasm.includes("wasm-bindgen"));
		assert.ok(wasm.includes("serde_json"));
		assert.ok(!wasm.includes("napi"));
		const windows = namesOf([addonBuild("x86_64-pc-windows-msvc")]);
		assert.ok(windows.includes("napi"));
		assert.ok(windows.includes("windows-link"));
		for (const target of [
			"aarch64-apple-darwin",
			"x86_64-apple-darwin",
			"x86_64-unknown-linux-gnu",
			"aarch64-unknown-linux-gnu",
			"x86_64-unknown-linux-musl",
			"aarch64-unknown-linux-musl",
			"aarch64-pc-windows-msvc",
		]) {
			const addon = namesOf([addonBuild(target)]);
			assert.ok(addon.includes("rayon"), target);
			assert.ok(!addon.includes("windows-link") || target.includes("windows"));
			for (const name of ["serde_derive", "napi-derive", "napi-build"]) {
				assert.ok(!addon.includes(name), `${name} on ${target}`);
			}
		}
	});

	it("finds the standard library's notices in the toolchain", () => {
		assert.match(stdNotices(), /The Rust Standard Library/);
	});
});
