import { join } from "node:path";
import type { ApexSchema } from "@tatzeroko/core";
import {
	type RawDocuments,
	type RawSemanticWorkspace,
	type SemanticWorkspace,
	wrapSemanticWorkspace,
} from "./semantic-workspace";

export type {
	AskedDocument,
	SemanticWorkspace,
	UpdateReport,
} from "./semantic-workspace";

/** Which build of tatzeroko-core answers: the Node-API addon or WebAssembly. */
export type BackendKind = "native" | "wasm";

/**
 * Owns the threads that parse files and the workspaces made with it. In
 * WebAssembly there are no threads, but its workspaces hold memory that only
 * disposal returns.
 */
export type ComputeRuntime = {
	readonly kind: BackendKind;
	readonly threads: number;
	/** Starts an empty workspace that asks `schema` for Salesforce objects. */
	readonly createSemanticWorkspace: (schema: ApexSchema) => SemanticWorkspace;
	/** Disposes its workspaces, waits for work under way and joins its threads. */
	readonly dispose: () => void;
};

/**
 * The tokens of one text. Offsets are UTF-16 code units, as JavaScript counts
 * them.
 */
export type NativeTokens = {
	readonly count: number;
	readonly kind: Uint8Array;
	readonly start: Uint32Array;
	readonly end: Uint32Array;
	/** Block comments as `[next token, start, end]` triples. */
	readonly docs: Uint32Array;
};

/** An annotation as written: `args` is the trimmed text inside its parentheses, or empty. */
export type NativeAnnotation = { readonly name: string; readonly args: string };

/** A member as declared. */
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

/** A type as declared. */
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
 * What one file declares and mentions: identifiers are lower case and unique,
 * in order of first appearance.
 */
export type NativeFacts = {
	readonly types: ReadonlyArray<NativeType>;
	readonly identifiers: ReadonlyArray<string>;
};

/**
 * A content change with its range as UTF-16 offsets into the text as it is
 * when the change applies. The language server converts LSP's positions
 * with the text document it keeps, so both read a position alike.
 */
export type OffsetChange = {
	/** `[start, end)`; absent for the whole text. */
	readonly range?: readonly [start: number, end: number];
	readonly text: string;
};

/** What a change did to an open document. */
export type DocumentChange = {
	/** Edits that re-parsed one block. */
	readonly blockReparses: number;
	/** Edits that re-parsed the whole text. */
	readonly fullReparses: number;
	/** Whether the facts differ at all, offsets and identifiers included. */
	readonly facts: boolean;
	/** Whether the declared types and members differ, wherever they are. */
	readonly interface: boolean;
	/**
	 * Whether what generated declarations show differs: the interface, a
	 * declaration's line or column, or a doc comment's text.
	 */
	readonly declarations: boolean;
	/** Edits whose tree differed from a fresh parse, when verifying. */
	readonly mismatches: number;
};

/** A syntax error at a UTF-16 offset. */
export type SyntaxDiagnostic = {
	readonly offset: number;
	readonly message: string;
};

/** A declaration around an offset; offsets are UTF-16 code units. */
export type EnclosingDeclaration = {
	readonly kind:
		| "class"
		| "interface"
		| "enum"
		| "trigger"
		| "method"
		| "constructor"
		| "property"
		| "field";
	/** Empty when the source has no name there yet. */
	readonly name: string;
	readonly nameOffset: number;
	readonly start: number;
	readonly end: number;
};

/**
 * The Apex documents an editor has open, each kept with its syntax tree and
 * facts across requests and changed in place.
 */
export type ApexDocuments = {
	/** Opens a document, or replaces one open under the same name. */
	open(name: string, version: number, text: string): void;
	/**
	 * Applies one notification's content changes in order.
	 *
	 * @throws When the document is not open, the version is not newer, or a
	 * range is outside the text or splits a surrogate pair. The document is
	 * closed then, to be opened again with its whole text.
	 */
	change(
		name: string,
		version: number,
		changes: ReadonlyArray<OffsetChange>,
	): DocumentChange;
	/** Closes a document; false when it was not open. */
	close(name: string): boolean;
	version(name: string): number | undefined;
	text(name: string): string | undefined;
	/** Syntax errors in order of offset. */
	diagnostics(name: string): SyntaxDiagnostic[] | undefined;
	/** The declarations around an offset, innermost first. */
	enclosing(name: string, offset: number): EnclosingDeclaration[] | undefined;
	/** How many documents are open. */
	readonly size: number;
	/** Bytes the documents keep: texts, trees and offset maps. */
	readonly heapBytes: number;
	/** Frees the store; it must not be used afterwards. */
	dispose(): void;
};

/** A build of `tatzeroko-core`, loaded. */
export type Backend = {
	readonly kind: BackendKind;
	/** Lexes one file. */
	readonly tokenize: (text: string) => NativeTokens;
	readonly extractFacts: (text: string) => NativeFacts;
	/** `threads` parse files together; by default, one per processor. */
	readonly createRuntime: (threads?: number) => ComputeRuntime;
	/** An empty store; with `verify`, every edit is checked against a fresh parse. */
	readonly createDocuments: (verify?: boolean) => ApexDocuments;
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
	extractFacts(text: string): string;
	ComputeRuntime: new (
		threads?: number,
	) => {
		readonly threads: number;
		dispose(): void;
		createSemanticWorkspace(): RawSemanticWorkspace & { dispose(): void };
	};
	ApexDocuments: new (
		verify?: boolean,
	) => {
		open(name: string, version: number, text: string): void;
		change(
			name: string,
			version: number,
			changes: ReadonlyArray<OffsetChange>,
		): DocumentChange;
		close(name: string): boolean;
		version(name: string): number | null;
		generation(name: string): number | null;
		text(name: string): string | null;
		diagnostics(name: string): SyntaxDiagnostic[] | null;
		enclosing(name: string, offset: number): EnclosingDeclaration[] | null;
		readonly size: number;
		readonly heapBytes: number;
	};
};

/** What wasm-bindgen generates: the result owns WebAssembly memory until freed. */
type WasmExports = {
	tokenize(text: string): NativeTokens & { free(): void };
	/** JSON: one string crosses the boundary instead of a call per value. */
	extractFacts(text: string): string;
	ApexDocuments: new (
		verify?: boolean,
	) => {
		open(name: string, version: number, text: string): void;
		/** JSON in and out. */
		change(name: string, version: number, changes: string): string;
		close(name: string): boolean;
		version(name: string): number | undefined;
		generation(name: string): number | undefined;
		text(name: string): string | undefined;
		diagnostics(name: string): string | undefined;
		/** JSON. */
		enclosing(name: string, offset: number): string | undefined;
		readonly size: number;
		readonly heapBytes: number;
		free(): void;
	};
	SemanticWorkspace: new () => RawSemanticWorkspace & { free(): void };
};

/** The raw store behind each wrapped one, for the workspace that reads it. */
const rawDocuments = new WeakMap<ApexDocuments, RawDocuments>();

/**
 * Loads one build from `artifacts`.
 *
 * @throws When that build is missing or cannot load on this platform.
 */
export function loadBackend(
	kind: BackendKind,
	artifacts: string = ARTIFACTS,
): Backend {
	return kind === "native" ? loadAddon(artifacts) : loadWasm(artifacts);
}

function loadAddon(artifacts: string): Backend {
	const addon = require(join(artifacts, addonName())) as AddonExports;
	const extractFacts = (text: string) =>
		JSON.parse(addon.extractFacts(text)) as NativeFacts;
	return {
		kind: "native",
		tokenize: (text) => addon.tokenize(text),
		extractFacts,
		createRuntime(threads) {
			const runtime = new addon.ComputeRuntime(threads);
			return {
				kind: "native",
				threads: runtime.threads,
				createSemanticWorkspace(schema) {
					const workspace = runtime.createSemanticWorkspace();
					return wrapSemanticWorkspace(workspace, {
						schema,
						extractFacts,
						rawDocuments,
						dispose: () => workspace.dispose(),
					});
				},
				dispose: () => runtime.dispose(),
			};
		},
		createDocuments(verify) {
			const documents = new addon.ApexDocuments(verify);
			const wrapped: ApexDocuments = {
				open: (name, version, text) => documents.open(name, version, text),
				change: (name, version, changes) =>
					documents.change(name, version, changes),
				close: (name) => documents.close(name),
				version: (name) => documents.version(name) ?? undefined,
				text: (name) => documents.text(name) ?? undefined,
				diagnostics: (name) => documents.diagnostics(name) ?? undefined,
				enclosing: (name, offset) =>
					documents.enclosing(name, offset) ?? undefined,
				get size() {
					return documents.size;
				},
				get heapBytes() {
					return documents.heapBytes;
				},
				// The addon's store is freed when it is collected; workspaces no
				// longer read it.
				dispose: () => {
					rawDocuments.delete(wrapped);
				},
			};
			rawDocuments.set(wrapped, documents);
			return wrapped;
		},
	};
}

function loadWasm(artifacts: string): Backend {
	const wasm = require(
		join(artifacts, "wasm", "tatzeroko_wasm.js"),
	) as WasmExports;
	const extractFacts = (text: string) =>
		JSON.parse(wasm.extractFacts(text)) as NativeFacts;
	return {
		kind: "wasm",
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
		extractFacts,
		createRuntime() {
			const workspaces = new Set<SemanticWorkspace>();
			let isDisposed = false;
			return {
				kind: "wasm",
				threads: 1,
				createSemanticWorkspace(schema) {
					if (isDisposed) {
						throw new Error("the compute runtime is disposed");
					}
					const raw = new wasm.SemanticWorkspace();
					const workspace = wrapSemanticWorkspace(raw, {
						schema,
						extractFacts,
						rawDocuments,
						dispose() {
							workspaces.delete(workspace);
							raw.free();
						},
					});
					workspaces.add(workspace);
					return workspace;
				},
				dispose() {
					isDisposed = true;
					for (const workspace of [...workspaces]) {
						workspace.dispose();
					}
				},
			};
		},
		createDocuments(verify) {
			const documents = new wasm.ApexDocuments(verify);
			const wrapped: ApexDocuments = {
				open: (name, version, text) => documents.open(name, version, text),
				change: (name, version, changes) =>
					JSON.parse(
						documents.change(name, version, JSON.stringify(changes)),
					) as DocumentChange,
				close: (name) => documents.close(name),
				version: (name) => documents.version(name),
				text: (name) => documents.text(name),
				diagnostics(name) {
					const json = documents.diagnostics(name);
					return json === undefined
						? undefined
						: (JSON.parse(json) as SyntaxDiagnostic[]);
				},
				enclosing(name, offset) {
					const json = documents.enclosing(name, offset);
					return json === undefined
						? undefined
						: (JSON.parse(json) as EnclosingDeclaration[]);
				},
				get size() {
					return documents.size;
				},
				get heapBytes() {
					return documents.heapBytes;
				},
				// WebAssembly memory is not collected: the store must be freed.
				dispose() {
					rawDocuments.delete(wrapped);
					documents.free();
				},
			};
			rawDocuments.set(wrapped, documents);
			return wrapped;
		},
	};
}
