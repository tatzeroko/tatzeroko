// Builds the VS Code extension's VSIX from this checkout: the workspace's own
// packages and the versions pinned in pnpm-lock.yaml, nothing fetched by
// range. CI, the release workflow and release candidates all use this script,
// so the VSIX that is tested is the VSIX that is published.
//
//   node scripts/package-vsix.mjs --version 0.3.0 [--target linux-x64]
//     [--out file.vsix] [--skip-build]
//
// --target makes a platform-specific VSIX (vsce's targets, as in TARGETS)
// with that platform's Node-API addon from packages/native/artifacts, which
// `build:rust` fills. Without it the VSIX is universal and has no addon: it
// is what VS Code installs where no target matches, and there the native
// build is reported missing and the WebAssembly build, which every VSIX has,
// reads Apex. Build the artifacts first; this script does not.
//
// Every VSIX carries the notices of its third-party code: what esbuild
// bundled, and the Rust crates and standard library in its binaries
// (scripts/rust-notices.mjs, which needs the pinned Rust toolchain).
//
// Steps:
//  1. pnpm build, then the extension's production bundle (unless --skip-build;
//     run `pnpm install --frozen-lockfile` first).
//  2. pnpm deploy --prod of the extension into a temporary folder, with a flat
//     node_modules (as npm lays it out, which vsce reads): the language server
//     and TypeScript plugin are copied from the workspace, everything else is
//     taken from the lockfile. What the extension's bundle already holds, such
//     as vscode-languageclient, is a development dependency, so not copied.
//  3. In that copy only: the bundle, the version, exact dependency versions,
//     no prepublish step.
//  3a. The target's addon and the WebAssembly build into artifacts/.
//  4. vsce package, then checks that every file the extension loads at run
//     time is inside, and writes <vsix>.sha256 and <vsix>.json: the VSIX's
//     checksum, its source revision, and what its Rust builds were built
//     from (toolchain, Cargo.lock) with each one's checksum.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
	addonBuild,
	crateNotices,
	linkedCrates,
	STD_NOTICES_FILE,
	stdNotices,
	WASM_BUILD,
} from "./rust-notices.mjs";
import {
	bundledPackageFolders,
	bundleRuntime,
	missingFiles,
	NOTICES_FILE,
	thirdPartyNotices,
	unwantedFiles,
} from "./vsix-contents.mjs";

const { values } = parseArgs({
	options: {
		version: { type: "string" },
		out: { type: "string" },
		"skip-build": { type: "boolean", default: false },
		"keep-folder": { type: "boolean", default: false },
		target: { type: "string" },
	},
});

/**
 * vsce's targets this script packages, and for each the Rust target of the
 * addon it carries and that addon's file.
 */
const TARGETS = {
	"darwin-arm64": ["aarch64-apple-darwin", "tatzeroko.darwin-arm64.node"],
	"darwin-x64": ["x86_64-apple-darwin", "tatzeroko.darwin-x64.node"],
	"linux-x64": ["x86_64-unknown-linux-gnu", "tatzeroko.linux-x64-gnu.node"],
	"linux-arm64": [
		"aarch64-unknown-linux-gnu",
		"tatzeroko.linux-arm64-gnu.node",
	],
	"alpine-x64": ["x86_64-unknown-linux-musl", "tatzeroko.linux-x64-musl.node"],
	"alpine-arm64": [
		"aarch64-unknown-linux-musl",
		"tatzeroko.linux-arm64-musl.node",
	],
	"win32-x64": ["x86_64-pc-windows-msvc", "tatzeroko.win32-x64.node"],
	"win32-arm64": ["aarch64-pc-windows-msvc", "tatzeroko.win32-arm64.node"],
};
const target = values.target;
if (target !== undefined && !(target in TARGETS)) {
	throw new Error(`--target must be one of ${Object.keys(TARGETS).join(", ")}`);
}
const [rustTarget, addon] = target ? TARGETS[target] : [];
/** The WebAssembly build's files, which every VSIX carries. */
const WASM_FILES = ["tatzeroko_wasm.js", "tatzeroko_wasm_bg.wasm"];
const version = values.version;
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
	throw new Error(
		"--version must be MAJOR.MINOR.PATCH (VS Code has no prerelease versions)",
	);
}
const repo = path.resolve(import.meta.dirname, "..");
const extension = path.join(repo, "packages", "tatzeroko-vscode");
const out = path.resolve(
	values.out ??
		path.join(
			repo,
			"vsix",
			`tatzeroko-vscode-${target ? `${target}-` : ""}${version}.vsix`,
		),
);
const windows = process.platform === "win32";

const run = (cmd, args, cwd) => {
	console.log(
		`$ (${path.relative(repo, cwd) || "."}) ${cmd} ${args.join(" ")}`,
	);
	return execFileSync(cmd, args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
		shell: windows,
		env: { ...process.env, HUSKY: "0" },
		maxBuffer: 256 << 20,
	});
};
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) =>
	writeFileSync(file, `${JSON.stringify(value, null, "\t")}\n`);

// A copy of the repository without git names its source itself.
const inGit = existsSync(path.join(repo, ".git"));
const revision = inGit
	? run("git", ["rev-parse", "HEAD"], repo).trim()
	: (process.env.TZ_REVISION ?? "unknown");
const dirty = inGit
	? run("git", ["status", "--porcelain"], repo).trim() !== ""
	: undefined;
if (dirty) console.warn("warning: the working tree has uncommitted changes");

// 1. Build.
if (!values["skip-build"]) {
	run("pnpm", ["build"], repo);
	run("pnpm", ["--filter", "tatzeroko-vscode", "run", "package"], repo);
}
const bundle = path.join(extension, "dist", "extension.js");
// What esbuild put into it, for the notices.
const bundleInputs = path.join(extension, "dist", "extension.meta.json");
for (const file of [bundle, bundleInputs]) {
	if (!existsSync(file)) throw new Error(`missing ${file}: build first`);
}

// 2. Deploy. A folder without UUID-like names: npm masks those in
// `npm list --parseable`, which vsce reads, and then packages nothing.
const folder = mkdtempSync(path.join(os.tmpdir(), "tz-vsix-"));
const copy = path.join(folder, "extension");
try {
	run(
		"pnpm",
		[
			"--filter",
			"tatzeroko-vscode",
			"deploy",
			"--prod",
			"--config.node-linker=hoisted",
			"--config.inject-workspace-packages=true",
			copy,
		],
		repo,
	);

	// 2a. Bundle what the extension loads from node_modules.
	const runtime = await bundleRuntime(copy);
	const notices = thirdPartyNotices([
		...new Set([
			...bundledPackageFolders(readJson(bundleInputs), extension),
			...runtime.folders,
		]),
	]);
	const rust = crateNotices(
		linkedCrates([WASM_BUILD, ...(target ? [addonBuild(rustTarget)] : [])]),
	);
	writeFileSync(path.join(copy, NOTICES_FILE), `${notices.text}\n${rust.text}`);
	writeFileSync(path.join(copy, STD_NOTICES_FILE), stdNotices());
	runtime.remove();

	// 3. The copy's manifest: version, exact versions of what was installed.
	cpSync(path.join(extension, "dist"), path.join(copy, "dist"), {
		recursive: true,
		filter: (file) => !/\.(map|meta\.json)$/.test(file),
	});
	rmSync(path.join(copy, "pnpm-lock.yaml"), { force: true });
	const manifest = readJson(path.join(copy, "package.json"));
	manifest.version = version;
	manifest.private = undefined;
	// Built already; and development tools are not part of the extension.
	manifest.scripts = undefined;
	manifest.devDependencies = undefined;
	const installed = {};
	for (const name of Object.keys(manifest.dependencies ?? {})) {
		installed[name] = readJson(
			path.join(copy, "node_modules", name, "package.json"),
		).version;
		manifest.dependencies[name] = installed[name];
	}
	writeJson(path.join(copy, "package.json"), manifest);

	// 3a. The Rust builds the language server loads from the extension's
	// artifacts/ folder: one addon at most, and WebAssembly.
	const built = path.join(repo, "packages", "native", "artifacts");
	const shipped = path.join(copy, "artifacts");
	rmSync(shipped, { recursive: true, force: true });
	// The server's own copy, for when it runs without the extension.
	rmSync(
		path.join(copy, "node_modules", "@tatzeroko/language-server/artifacts"),
		{ recursive: true, force: true },
	);
	mkdirSync(path.join(shipped, "wasm"), { recursive: true });
	for (const file of WASM_FILES) {
		cpSync(path.join(built, "wasm", file), path.join(shipped, "wasm", file));
	}
	if (addon) cpSync(path.join(built, addon), path.join(shipped, addon));
	const shippedArtifacts = [
		...WASM_FILES.map((file) => `wasm/${file}`),
		...(addon ? [addon] : []),
	];

	// 4. Package with the workspace's pinned vsce.
	const vsce = path.join(
		extension,
		"node_modules",
		".bin",
		windows ? "vsce.cmd" : "vsce",
	);
	mkdirSync(path.dirname(out), { recursive: true });
	run(
		vsce,
		["package", ...(target ? ["--target", target] : []), "--out", out],
		copy,
	);
	const listing = run(vsce, ["ls"], copy)
		.split(/\r?\n/)
		.map((line) => line.trim().replace(/\\/g, "/"))
		.filter(Boolean);
	const missing = missingFiles(listing, shippedArtifacts);
	if (missing.length > 0)
		throw new Error(`the VSIX lacks runtime files: ${missing.join(", ")}`);
	// Another platform's addon would only add size; one at all in a
	// universal VSIX would be loaded where it may not belong.
	const forbidden = unwantedFiles(listing, shippedArtifacts);
	if (forbidden.length > 0)
		throw new Error(
			`the VSIX contains files it should not: ${forbidden.join(", ")}`,
		);

	const sha256Of = (file) =>
		createHash("sha256").update(readFileSync(file)).digest("hex");
	const sha256 = sha256Of(out);
	writeFileSync(`${out}.sha256`, `${sha256}  ${path.basename(out)}\n`);
	const info = {
		vsix: path.basename(out),
		sha256,
		version,
		target: target ?? "universal",
		rustToolchain: /^channel\s*=\s*"([^"]+)"/m.exec(
			readFileSync(path.join(repo, "rust-toolchain.toml"), "utf8"),
		)?.[1],
		cargoLock: sha256Of(path.join(repo, "Cargo.lock")),
		artifacts: Object.fromEntries(
			shippedArtifacts.map((file) => [
				file,
				sha256Of(path.join(shipped, file)),
			]),
		),
		revision,
		dirty,
		dependencies: installed,
		bundled: notices.names,
		crates: rust.names,
		files: listing.length,
		node: process.version,
		builtAt: new Date().toISOString(),
	};
	writeJson(`${out}.json`, info);
	console.log(JSON.stringify(info, null, 2));
} finally {
	if (values["keep-folder"]) console.log(`kept ${copy}`);
	else rmSync(folder, { recursive: true, force: true });
}
