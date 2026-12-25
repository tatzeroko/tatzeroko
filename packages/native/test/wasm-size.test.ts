import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ARTIFACTS } from "../src";

/**
 * V8 recompiles a hot WebAssembly function with TurboFan, whose memory grows
 * faster than the function and stays as peak RSS. The limit sits below the
 * size at which a single question reader raised fflib's peak RSS past its
 * budget. It measures the wasm `build:rust` last wrote: run it after the
 * release build, not after `--fault-injection`.
 */
const LARGEST_FUNCTION_BYTES = 40_000;
const CODE_SECTION = 10;

/** The size of each function body in a module's code section. */
function functionSizes(module: Uint8Array): number[] {
	let at = 8;
	const leb = () => {
		let value = 0;
		for (let shift = 0; ; shift += 7) {
			const byte = module[at++];
			value += (byte & 0x7f) * 2 ** shift;
			if (byte < 0x80) {
				return value;
			}
		}
	};
	for (let id = module[at++]; at < module.length; id = module[at++]) {
		const end = leb() + at;
		if (id === CODE_SECTION) {
			return Array.from({ length: leb() }, () => {
				const size = leb();
				at += size;
				return size;
			});
		}
		at = end;
	}
	throw new Error("the module has no code section");
}

it("keeps every WebAssembly function small enough to tier up cheaply", () => {
	const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;
	const module = readFileSync(
		join(artifacts, "wasm", "tatzeroko_wasm_bg.wasm"),
	);
	expect(Math.max(...functionSizes(module))).toBeLessThanOrEqual(
		LARGEST_FUNCTION_BYTES,
	);
});
