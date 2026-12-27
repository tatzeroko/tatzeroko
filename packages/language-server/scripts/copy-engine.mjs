// Puts the WebAssembly build of the Apex engine where the bundled server
// looks for one when it is started without the extension: this package's
// artifacts/ folder. WebAssembly runs wherever Node does, so the npm package
// needs no build per platform; the extension names its own folder instead.
//
//   node scripts/copy-engine.mjs [--required]
//
// --required also writes beside the build the notices of the Rust code in it
// (scripts/rust-notices.mjs), so that no package is made without them.
//
// `build:rust` in packages/native makes the build. Without it a server
// started from here answers nothing about Apex and says so; packing the
// package passes --required, so such a package is never made.
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import {
	crateNotices,
	linkedCrates,
	STD_NOTICES_FILE,
	stdNotices,
	WASM_BUILD,
} from "../../../scripts/rust-notices.mjs";

const FILES = ["tatzeroko_wasm.js", "tatzeroko_wasm_bg.wasm"];

const root = path.resolve(import.meta.dirname, "..");
const built = path.join(root, "../native/artifacts/wasm");
const target = path.join(root, "artifacts/wasm");

rmSync(target, { recursive: true, force: true });
if (FILES.every((file) => existsSync(path.join(built, file)))) {
	mkdirSync(target, { recursive: true });
	for (const file of FILES) {
		copyFileSync(path.join(built, file), path.join(target, file));
	}
	if (process.argv.includes("--required")) {
		writeFileSync(
			path.join(target, "ThirdPartyNotices.txt"),
			crateNotices(linkedCrates([WASM_BUILD])).text,
		);
		writeFileSync(path.join(target, STD_NOTICES_FILE), stdNotices());
	}
} else {
	const problem = `no Apex engine in ${built}: run pnpm -C packages/native build:rust`;
	if (process.argv.includes("--required")) {
		throw new Error(problem);
	}
	console.warn(`warning: ${problem}`);
}
