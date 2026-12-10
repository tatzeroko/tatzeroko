// Builds tatzeroko-core's bindings into artifacts/: the Node-API addon for
// this platform and the WebAssembly module with its wasm-bindgen glue.
// Needs the pinned toolchain (rust-toolchain.toml) and wasm-bindgen-cli at
// the version Cargo.lock pins.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const artifacts = join(root, "packages", "native", "artifacts");
const target = join(root, "target");
const run = (command, args) =>
	execFileSync(command, args, { cwd: root, stdio: "inherit" });

run("cargo", ["build", "--release", "--locked", "-p", "tatzeroko-node"]);
run("cargo", [
	"build",
	"--release",
	"--locked",
	"-p",
	"tatzeroko-wasm",
	"--target",
	"wasm32-unknown-unknown",
]);

rmSync(artifacts, { recursive: true, force: true });
mkdirSync(artifacts, { recursive: true });
const library = {
	darwin: "libtatzeroko_node.dylib",
	linux: "libtatzeroko_node.so",
	win32: "tatzeroko_node.dll",
}[process.platform];
if (!library) {
	throw new Error(`no addon file name for ${process.platform}`);
}
copyFileSync(
	join(target, "release", library),
	join(artifacts, `tatzeroko.${process.platform}-${process.arch}.node`),
);
run("wasm-bindgen", [
	"--target",
	"nodejs",
	"--out-dir",
	join(artifacts, "wasm"),
	join(target, "wasm32-unknown-unknown", "release", "tatzeroko_wasm.wasm"),
]);
