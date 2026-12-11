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

/** An annotation as written: `args` is the trimmed text inside its parentheses, or empty. */
export type NativeAnnotation = { readonly name: string; readonly args: string };

/** A member in the shape of core's `ApexMember`, without `exposed`. */
export type NativeMember = {
	readonly kind: "method" | "constructor" | "field" | "property" | "enumValue";
	readonly name: string;
	/** Declared type, whitespace removed; empty for constructors and enum values. */
	readonly type: string;
	readonly params: ReadonlyArray<{
		readonly name: string;
		readonly type: string;
	}>;
	/** Lower case. */
	readonly modifiers: ReadonlyArray<string>;
	readonly annotations: ReadonlyArray<NativeAnnotation>;
	/** Offset of the name. */
	readonly offset: number;
	/** Range of the directly preceding block comment. */
	readonly doc?: readonly [number, number];
};

/** A type in the shape of core's `ApexType`. */
export type NativeType = {
	readonly kind: "class" | "interface" | "enum" | "trigger";
	readonly name: string;
	readonly outer?: string;
	readonly modifiers: ReadonlyArray<string>;
	readonly annotations: ReadonlyArray<NativeAnnotation>;
	readonly superTypes: ReadonlyArray<string>;
	readonly members: ReadonlyArray<NativeMember>;
	/** Offset of the name. */
	readonly offset: number;
	/** End of the last token the declaration consumed. */
	readonly end: number;
};

/**
 * One file's facts in the shape of core's `extractApexFacts` before
 * interning: identifiers are strings, lower case and unique, in order of
 * first appearance, where core gives their symbol ids.
 */
export type NativeFacts = {
	readonly types: ReadonlyArray<NativeType>;
	readonly identifiers: ReadonlyArray<string>;
};

/**
 * Facts of a batch of files as `crates/tatzeroko-core/src/batch.rs` encodes
 * them; core's `decodeApexFacts` reads them.
 */
export type EncodedFacts = {
	readonly text: string;
	readonly lengths: Uint32Array;
	readonly data: Uint32Array;
};

/** Extracts facts of many files in one call. */
export type FactsExtractor = {
	/** How many threads it extracts on; 1 for WebAssembly. */
	readonly threads: number;
	/** The facts of every text, in order; blocks until the batch is done. */
	extract(texts: ReadonlyArray<string>): EncodedFacts;
	/**
	 * Stops its threads and waits for them; it must not extract afterwards.
	 * Collection does the same, but only disposing says when.
	 */
	dispose(): void;
};

/** The operations both builds offer, with identical results. */
export type Backend = {
	readonly kind: BackendKind;
	tokenize(text: string): NativeTokens;
	/** One file's facts, for conformance: indexing uses `createFactsExtractor`. */
	extractFacts(text: string): NativeFacts;
	/**
	 * An extractor with its own threads: `threads` of them, or one per core
	 * when absent. WebAssembly always uses one.
	 */
	createFactsExtractor(threads?: number): FactsExtractor;
};

/** Where `build:rust` puts the addon and the WebAssembly module. */
export const ARTIFACTS = join(__dirname, "..", "artifacts");

/** The C library a Linux addon links against; one build runs on one only. */
export type Libc = "gnu" | "musl";

/**
 * This process's C library on Linux. Node reports the glibc version it runs
 * on and nothing under musl, as on Alpine.
 */
export const linuxLibc = (): Libc => {
	const report = process.report?.getReport() as
		| { header?: { glibcVersionRuntime?: string } }
		| undefined;
	return report?.header?.glibcVersionRuntime ? "gnu" : "musl";
};

/**
 * The addon's file name for a platform, as `build:rust` names it:
 * `tatzeroko.darwin-arm64.node`, `tatzeroko.linux-x64-musl.node`. A Linux
 * name carries the C library, as builds for glibc and musl differ.
 */
export const addonName = (
	platform: string = process.platform,
	arch: string = process.arch,
	libc: Libc | undefined = platform === "linux" ? linuxLibc() : undefined,
) => `tatzeroko.${platform}-${arch}${libc ? `-${libc}` : ""}.node`;

type AddonExports = {
	tokenize(text: string): NativeTokens;
	extractFacts(text: string): NativeFacts;
	FactsExtractor: new (
		threads?: number,
	) => {
		readonly threads: number;
		extract(texts: ReadonlyArray<string>): EncodedFacts;
		dispose(): void;
	};
};

/** What wasm-bindgen generates: the result owns WebAssembly memory until freed. */
type WasmExports = {
	tokenize(text: string): NativeTokens & { free(): void };
	/** JSON: one string crosses the boundary instead of a call per value. */
	extractFacts(text: string): string;
	extractEncodedFacts(texts: ReadonlyArray<string>): {
		readonly text: string;
		readonly lengths: Uint32Array;
		readonly data: Uint32Array;
		free(): void;
	};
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
		return {
			kind,
			tokenize: (text) => addon.tokenize(text),
			extractFacts: (text) => addon.extractFacts(text),
			createFactsExtractor(threads) {
				const extractor = new addon.FactsExtractor(threads);
				return {
					threads: extractor.threads,
					extract: (texts) => extractor.extract(texts),
					dispose: () => extractor.dispose(),
				};
			},
		};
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
		extractFacts: (text) => JSON.parse(wasm.extractFacts(text)) as NativeFacts,
		createFactsExtractor: () => ({
			threads: 1,
			extract(texts) {
				const encoded = wasm.extractEncodedFacts(texts);
				try {
					// Each getter copies its value out of WebAssembly memory.
					const { text, lengths, data } = encoded;
					return { text, lengths, data };
				} finally {
					encoded.free();
				}
			},
			// One WebAssembly instance, on the calling thread: nothing to stop.
			dispose: () => {},
		}),
	};
}
