import { existsSync } from "node:fs";
import { join } from "node:path";

/** Which build of tatzeroko-core answers: the Node-API addon or WebAssembly. */
export type BackendKind = "native" | "wasm";

/**
 * Tokens in the shape of core's `ReadonlyTokens`, without the text: offsets
 * are UTF-16 code units, as JavaScript counts them.
 */
export type NativeTokens = {
	readonly count: number;
	readonly kind: Uint8Array;
	readonly start: Uint32Array;
	readonly end: Uint32Array;
	/** Block comments as `[next token, start, end]` triples. */
	readonly docs: ArrayLike<number>;
};

/** The operations both builds offer, with identical results. */
export type Backend = {
	readonly kind: BackendKind;
	tokenize(text: string): NativeTokens;
};

/** Where `build:rust` puts the addon and the WebAssembly module. */
export const ARTIFACTS = join(__dirname, "..", "artifacts");

/** The addon's file name for this platform, as `build:rust` names it. */
export const addonName = (
	platform: string = process.platform,
	arch: string = process.arch,
) => `tatzeroko.${platform}-${arch}.node`;

type AddonExports = { tokenize(text: string): NativeTokens };

/** What wasm-bindgen generates: the result owns WebAssembly memory until freed. */
type WasmExports = {
	tokenize(text: string): NativeTokens & { free(): void };
};

/**
 * Loads one build from `artifacts`.
 *
 * @throws When that build is missing or cannot load on this platform.
 */
export function loadBackend(
	kind: BackendKind,
	artifacts: string = ARTIFACTS,
): Backend {
	if (kind === "native") {
		const addon = require(join(artifacts, addonName())) as AddonExports;
		return { kind, tokenize: (text) => addon.tokenize(text) };
	}

	const wasm = require(
		join(artifacts, "wasm", "tatzeroko_wasm.js"),
	) as WasmExports;
	return {
		kind,
		tokenize(text) {
			const tokens = wasm.tokenize(text);
			try {
				// Each getter copies its array out of WebAssembly memory.
				const { count, kind, start, end, docs } = tokens;
				return { count, kind, start, end, docs };
			} finally {
				tokens.free();
			}
		},
	};
}

/**
 * The addon when this platform has one, otherwise WebAssembly, or undefined
 * when neither was built: callers then keep their TypeScript implementation.
 */
export function loadPreferredBackend(
	artifacts: string = ARTIFACTS,
): Backend | undefined {
	if (existsSync(join(artifacts, addonName()))) {
		try {
			return loadBackend("native", artifacts);
		} catch {
			// An addon built for another Node-API or libc: fall back to WebAssembly.
		}
	}
	if (existsSync(join(artifacts, "wasm", "tatzeroko_wasm.js"))) {
		return loadBackend("wasm", artifacts);
	}
	return undefined;
}
