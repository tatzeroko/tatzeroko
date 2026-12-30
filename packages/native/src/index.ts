import { join } from "node:path";
import type { ApexEngine, ApexSchema } from "@tatzeroko/core";
import {
	parseDescribed,
	type RawDocuments,
	type RawSemanticWorkspace,
	type SemanticWorkspace,
	wrapSemanticWorkspace,
} from "./semantic-workspace";
import { loadWasm } from "./wasm";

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
	/** What generated SObject classes declare, read on the runtime's threads. */
	readonly describeObjects: ApexEngine["describeObjects"];
	/** Starts an empty workspace that asks `schema` for Salesforce objects. */
	readonly createSemanticWorkspace: (schema: ApexSchema) => SemanticWorkspace;
	/** Disposes its workspaces, waits for work under way and joins its threads. */
	readonly dispose: () => void;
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
	/**
	 * Set when the parameter list was recovered from unfinished text: `params`
	 * are those read so far, not the member's signature.
	 */
	readonly incomplete?: true;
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
	/**
	 * How many of `superTypes`, from the first, the `extends` clause named;
	 * absent when it named none.
	 */
	readonly extendsCount?: number;
	/**
	 * A class's `extends` clause was cut off: it ends in its keyword or holds
	 * a type that could not be read, so a superclass may still follow.
	 */
	readonly incompleteSuperclass?: true;
	/**
	 * A list of interfaces was cut off: an `implements` clause, or an
	 * interface's `extends` clause, that ends in a comma or its keyword, or
	 * holds a type that could not be read. Another may follow `superTypes`.
	 */
	readonly incompleteInterfaces?: true;
	/**
	 * The parser reported a syntax error inside the declaration, so recovery
	 * may have placed its members otherwise than the text means.
	 */
	readonly hasSyntaxErrors?: true;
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
	/**
	 * The parser reported a syntax error outside every type, so code there,
	 * such as a member after a stray closing brace, belongs to no
	 * declaration.
	 */
	readonly hasSyntaxErrorsOutsideTypes?: true;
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
	/**
	 * Changes whenever the document opens or changes; never repeats in one
	 * store.
	 */
	generation(name: string): number | undefined;
	text(name: string): string | undefined;
	/** Whether the document is open with exactly this text, not copied out. */
	holds(name: string, text: string): boolean;
	/** Syntax errors in order of offset. */
	diagnostics(name: string): SyntaxDiagnostic[] | undefined;
	/** The declarations around an offset, innermost first. */
	enclosing(name: string, offset: number): EnclosingDeclaration[] | undefined;
	/** How many documents are open. */
	readonly size: number;
	/** Bytes the documents keep: texts, trees and offset maps. */
	readonly heapBytes: number;
	/** Frees the store; every later call throws. A second call does nothing. */
	dispose(): void;
};

/** A build of `tatzeroko-core`, loaded. */
export type Backend = {
	readonly kind: BackendKind;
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
	extractFacts(text: string): string;
	ComputeRuntime: new (
		threads?: number,
	) => {
		readonly threads: number;
		dispose(): void;
		describeObjects(texts: string[]): string;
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
		holds(name: string, text: string): boolean;
		diagnostics(name: string): SyntaxDiagnostic[] | null;
		enclosing(name: string, offset: number): EnclosingDeclaration[] | null;
		readonly size: number;
		readonly heapBytes: number;
		dispose(): void;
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
	/** A store may only be passed to workspaces from this loaded backend. */
	const rawDocuments = new WeakMap<ApexDocuments, RawDocuments>();
	return kind === "native"
		? loadAddon(artifacts, rawDocuments)
		: loadWasm(artifacts, rawDocuments);
}

function loadAddon(
	artifacts: string,
	rawDocuments: WeakMap<ApexDocuments, RawDocuments>,
): Backend {
	const addon = require(join(artifacts, addonName())) as AddonExports;
	const extractFacts = (text: string) =>
		JSON.parse(addon.extractFacts(text)) as NativeFacts;
	return {
		kind: "native",
		extractFacts,
		createRuntime(threads) {
			const runtime = new addon.ComputeRuntime(threads);
			const describeObjects = (texts: ReadonlyArray<string>) =>
				parseDescribed(runtime.describeObjects([...texts]));
			return {
				kind: "native",
				threads: runtime.threads,
				describeObjects,
				createSemanticWorkspace(schema) {
					const workspace = runtime.createSemanticWorkspace();
					return wrapSemanticWorkspace(workspace, {
						schema,
						extractFacts,
						describeObjects,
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
				generation: (name) => documents.generation(name) ?? undefined,
				text: (name) => documents.text(name) ?? undefined,
				holds: (name, text) => documents.holds(name, text),
				diagnostics: (name) => documents.diagnostics(name) ?? undefined,
				enclosing: (name, offset) =>
					documents.enclosing(name, offset) ?? undefined,
				get size() {
					return documents.size;
				},
				get heapBytes() {
					return documents.heapBytes;
				},
				// Freed now rather than when JavaScript collects the store; the
				// addon ignores a second call.
				dispose: () => {
					rawDocuments.delete(wrapped);
					documents.dispose();
				},
			};
			rawDocuments.set(wrapped, documents);
			return wrapped;
		},
	};
}
