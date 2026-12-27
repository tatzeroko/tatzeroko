// The notices of the Rust code compiled into what the packages ship: the
// third-party crates linked into the Node-API addon and the WebAssembly
// module, and the Rust standard library. scripts/package-vsix.mjs and the
// language server's prepack write them beside the binaries.
//
// The crates come from Cargo's own dependency graph, per shipped target:
// normal dependencies only. Build and development dependencies, and procedural
// macros with what they alone depend on, run in the compiler and are not in
// the binaries.
//
// The standard library's notices are the file the pinned toolchain ships for
// the purpose, which holds the licence texts of the library and of the crates
// it is built from. It covers every target, so it lists more than one needs.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");

/** The file name of the standard library's notices, beside the others. */
export const STD_NOTICES_FILE = "ThirdPartyNotices-rust-std.html";

export const WASM_BUILD = {
	crate: "tatzeroko-wasm",
	target: "wasm32-unknown-unknown",
};

/** The addon built for a Rust target triple. */
export const addonBuild = (target) => ({ crate: "tatzeroko-node", target });

const LICENCE_PATTERN = /^(licen[cs]e|copying|unlicense)([._-].*)?$/i;
const NOTICE_PATTERN = /^(notice|copyright|third-?party-?notices)([._-].*)?$/i;

/**
 * Crates that publish no licence file, with the text their repository has at
 * the published commit. An entry applies only while the crate declares the
 * licence and repository recorded here, so a change to either fails packaging.
 */
const NAPI_RS = {
	license: "MIT",
	repository: "https://github.com/napi-rs/napi-rs",
	file: path.join(import.meta.dirname, "licences", "napi-rs.txt"),
};
const SUPPLIED_LICENCES = { napi: NAPI_RS, "napi-sys": NAPI_RS };

const readText = (file) =>
	readFileSync(file, "utf8").replace(/\r\n/g, "\n").trim();

const run = (command, args) =>
	execFileSync(command, args, {
		cwd: repo,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
		maxBuffer: 64 << 20,
	});

/**
 * The third-party crates linked into `builds`, as Cargo's metadata describes
 * them.
 */
export const linkedCrates = (builds) => {
	const linked = new Set();
	for (const { crate, target } of builds) {
		const tree = run("cargo", [
			"tree",
			"--locked",
			...["--package", crate, "--target", target],
			...["--edges", "normal,no-proc-macro"],
			...["--prefix", "none", "--format", "{p}"],
		]);
		for (const line of tree.split("\n").filter(Boolean)) {
			const [name, version] = line.split(" ");
			linked.add(`${name}@${version.slice(1)}`);
		}
	}
	const { packages } = JSON.parse(
		run("cargo", ["metadata", "--locked", "--format-version", "1"]),
	);
	// The workspace's own crates have no source.
	return packages.filter(
		(crate) =>
			crate.source !== null && linked.has(`${crate.name}@${crate.version}`),
	);
};

/** The licence and notice texts a crate ships, or those supplied for it. */
const textsOf = (crate) => {
	const folder = path.dirname(crate.manifest_path);
	const files = readdirSync(folder, { withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name)
		.sort();
	const licences = files.filter((file) => LICENCE_PATTERN.test(file));
	if (crate.license_file && !licences.includes(crate.license_file)) {
		licences.push(crate.license_file);
	}
	const read = (file) => readText(path.resolve(folder, file));
	const notices = files.filter((file) => NOTICE_PATTERN.test(file)).map(read);
	const texts = licences.map(read).filter(Boolean);
	if (texts.length > 0) return [...texts, ...notices];
	const supplied = SUPPLIED_LICENCES[crate.name];
	if (
		supplied &&
		crate.license === supplied.license &&
		crate.repository?.replace(/(\.git|\/)$/, "") === supplied.repository
	) {
		return [readText(supplied.file), ...notices];
	}
	return undefined;
};

/**
 * The notices text for `crates`, one section for each name and version, and
 * those names. Throws for a crate with no licence text.
 */
export const crateNotices = (crates) => {
	const sections = new Map();
	const missing = [];
	for (const crate of crates) {
		const id = `${crate.name}@${crate.version}`;
		const texts = textsOf(crate);
		if (!texts) {
			missing.push(id);
			continue;
		}
		sections.set(id, [
			id,
			...(crate.license ? [`License: ${crate.license}`] : []),
			"",
			texts.join("\n\n"),
		]);
	}
	if (missing.length > 0) {
		throw new Error(
			`no licence text for linked crates: ${missing.sort().join(", ")}`,
		);
	}
	const names = [...sections.keys()].sort();
	const rule = "-".repeat(72);
	const text = [
		[
			"Third-party Rust crates compiled into the Apex engine's binaries. The",
			`Rust standard library's notices are in ${STD_NOTICES_FILE}.`,
		].join("\n"),
		...names.map((id) => [rule, ...sections.get(id)].join("\n")),
	].join("\n\n");
	return { names, text: `${text}\n` };
};

/**
 * The standard library's notices from the toolchain rust-toolchain.toml pins,
 * which built the binaries. Throws if that toolchain has none.
 */
export const stdNotices = () =>
	readFileSync(
		path.join(
			run("rustc", ["--print", "sysroot"]).trim(),
			"share/doc/rust/COPYRIGHT-library.html",
		),
		"utf8",
	);
