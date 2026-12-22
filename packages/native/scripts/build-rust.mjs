// Builds tatzeroko-core's bindings into artifacts/: the Node-API addon and
// the WebAssembly module with its wasm-bindgen glue.
// Needs the pinned toolchain (rust-toolchain.toml) and wasm-bindgen-cli at
// the version Cargo.lock pins.
//
//   node scripts/build-rust.mjs [--target <rust target>] [--addon-only]
//                               [--fault-injection]
//
// Without --target the addon is built for this machine. --addon-only skips
// WebAssembly and keeps what artifacts/ already holds, so that addons built
// for several targets can be collected in one folder. --fault-injection
// builds both bindings with the `fault-injection` feature into
// fault-artifacts/ instead, for test:faults; that build panics on demand and
// never ships.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * The addon's name for each supported Rust target, as `addonName` in
 * src/index.ts gives it on that platform.
 */
const ADDON_NAMES = {
	"aarch64-apple-darwin": "darwin-arm64",
	"x86_64-apple-darwin": "darwin-x64",
	"x86_64-unknown-linux-gnu": "linux-x64-gnu",
	"aarch64-unknown-linux-gnu": "linux-arm64-gnu",
	"x86_64-unknown-linux-musl": "linux-x64-musl",
	"aarch64-unknown-linux-musl": "linux-arm64-musl",
	"x86_64-pc-windows-msvc": "win32-x64",
	"aarch64-pc-windows-msvc": "win32-arm64",
};

const { values } = parseArgs({
	options: {
		target: { type: "string" },
		"addon-only": { type: "boolean", default: false },
		"fault-injection": { type: "boolean", default: false },
	},
});

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const faults = values["fault-injection"];
const artifacts = join(
	root,
	"packages",
	"native",
	faults ? "fault-artifacts" : "artifacts",
);
// Its own profile, so that it never replaces the release build's output.
const profile = faults ? "fault-injection" : "release";
const cargoBuild = ["build", "--profile", profile, "--locked"].concat(
	faults ? ["--features", "fault-injection"] : [],
);
const output = join(root, "target");
const run = (command, args, env = process.env) =>
	execFileSync(command, args, { cwd: root, stdio: "inherit", env });

const host = /^host: (\S+)$/m.exec(
	execFileSync("rustc", ["-vV"], { cwd: root, encoding: "utf8" }),
)?.[1];
const target = values.target ?? host;
const name = ADDON_NAMES[target];
if (!name) {
	throw new Error(
		`no addon name for ${target}; supported: ${Object.keys(ADDON_NAMES).join(", ")}`,
	);
}

// A cdylib on musl must link the C runtime dynamically, as Node does.
const rustflags = [
	process.env.RUSTFLAGS,
	target.endsWith("-musl") ? "-C target-feature=-crt-static" : "",
]
	.filter(Boolean)
	.join(" ");
run("cargo", [...cargoBuild, "-p", "tatzeroko-node", "--target", target], {
	...process.env,
	RUSTFLAGS: rustflags,
});

if (!values["addon-only"]) {
	rmSync(artifacts, { recursive: true, force: true });
}
mkdirSync(artifacts, { recursive: true });
let library = "libtatzeroko_node.so";
if (target.includes("-apple-")) {
	library = "libtatzeroko_node.dylib";
} else if (target.includes("-windows-")) {
	library = "tatzeroko_node.dll";
}
copyFileSync(
	join(output, target, profile, library),
	join(artifacts, `tatzeroko.${name}.node`),
);

if (!values["addon-only"]) {
	run("cargo", [
		...cargoBuild,
		"-p",
		"tatzeroko-wasm",
		"--target",
		"wasm32-unknown-unknown",
	]);
	run("wasm-bindgen", [
		"--target",
		"nodejs",
		"--out-dir",
		join(artifacts, "wasm"),
		join(output, "wasm32-unknown-unknown", profile, "tatzeroko_wasm.wasm"),
	]);
}
