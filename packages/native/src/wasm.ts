import { join } from "node:path";
import type {
	ApexDocuments,
	Backend,
	DocumentChange,
	EnclosingDeclaration,
	NativeFacts,
	OffsetChange,
	SemanticWorkspace,
	SyntaxDiagnostic,
} from ".";
import {
	parseDescribed,
	type RawDocuments,
	type RawSemanticWorkspace,
	wrapSemanticWorkspace,
} from "./semantic-workspace";

/**
 * What wasm-bindgen generates for an object in WebAssembly memory: `free`
 * frees it there; `__destroy_into_raw` only forgets it, without calling into
 * the module, and stops JavaScript's collector from freeing it later.
 */
type WasmObject = { free(): void; __destroy_into_raw(): number };

/** What wasm-bindgen generates. Structured values cross as JSON. */
type WasmExports = {
	extractFacts(text: string): string;
	describeObjects(texts: string[]): string;
	ApexDocuments: new (
		verify?: boolean,
	) => WasmObject & {
		open(name: string, version: number, text: string): void;
		change(name: string, version: number, changes: string): string;
		close(name: string): boolean;
		version(name: string): number | undefined;
		generation(name: string): number | undefined;
		text(name: string): string | undefined;
		holds(name: string, text: string): boolean;
		diagnostics(name: string): string | undefined;
		enclosing(name: string, offset: number): string | undefined;
		readonly size: number;
		readonly heapBytes: number;
	};
	SemanticWorkspace: new () => WasmObject & RawSemanticWorkspace;
};

/**
 * One instance of the module: its exports, and how to forget each object
 * that lives in its memory.
 */
type Instance = {
	readonly exports: WasmExports;
	readonly forgets: Set<() => void>;
	/** Why it was discarded; every call into it is refused from then on. */
	failure?: string;
};

/**
 * Loads the WebAssembly build from `artifacts`.
 *
 * A panic traps, and the instance's memory may be half-changed: the call
 * throws, and the instance is discarded with every object in it, which then
 * refuse calls. The next object made comes from a new instance. Objects are
 * forgotten rather than freed, as freeing calls into the instance.
 *
 * @throws When the build is missing or cannot load.
 */
export function loadWasm(
	artifacts: string,
	rawDocuments: WeakMap<ApexDocuments, RawDocuments>,
): Backend {
	const glue = join(artifacts, "wasm", "tatzeroko_wasm.js");
	const instantiate = (): Instance => {
		// The glue instantiates the module as it loads, once per load.
		delete require.cache[require.resolve(glue)];
		return { exports: require(glue) as WasmExports, forgets: new Set() };
	};
	let instance = instantiate();
	const current = (): Instance => {
		if (instance.failure !== undefined) {
			instance = instantiate();
		}
		return instance;
	};

	const extractFacts = (text: string) =>
		JSON.parse(
			call(current(), ({ extractFacts }) => extractFacts(text)),
		) as NativeFacts;

	const describeObjects = (texts: ReadonlyArray<string>) =>
		parseDescribed(
			call(current(), (exports) => exports.describeObjects([...texts])),
		);

	return {
		kind: "wasm",
		extractFacts,
		createRuntime() {
			const workspaces = new Set<SemanticWorkspace>();
			let isDisposed = false;
			return {
				kind: "wasm",
				threads: 1,
				describeObjects(texts) {
					if (isDisposed) {
						throw new Error("the compute runtime is disposed");
					}
					return describeObjects(texts);
				},
				createSemanticWorkspace(schema) {
					if (isDisposed) {
						throw new Error("the compute runtime is disposed");
					}
					const owner = current();
					const raw = call(owner, (exports) => new exports.SemanticWorkspace());
					const forget = () => raw.__destroy_into_raw();
					owner.forgets.add(forget);
					const workspace = wrapSemanticWorkspace(guardWorkspace(owner, raw), {
						schema,
						extractFacts,
						describeObjects,
						rawDocuments,
						dispose() {
							workspaces.delete(workspace);
							owner.forgets.delete(forget);
							if (owner.failure === undefined) {
								raw.free();
							}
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
			const owner = current();
			const documents = call(
				owner,
				(exports) => new exports.ApexDocuments(verify),
			);
			const inOwner = <T>(work: () => T): T => call(owner, work);
			const json = <T>(text: string | undefined): T | undefined =>
				text === undefined ? undefined : (JSON.parse(text) as T);
			const wrapped: ApexDocuments = {
				open: (name, version, text) =>
					inOwner(() => documents.open(name, version, text)),
				change: (name, version, changes: ReadonlyArray<OffsetChange>) =>
					JSON.parse(
						inOwner(() =>
							documents.change(name, version, JSON.stringify(changes)),
						),
					) as DocumentChange,
				close: (name) => inOwner(() => documents.close(name)),
				version: (name) => inOwner(() => documents.version(name)),
				generation: (name) => inOwner(() => documents.generation(name)),
				text: (name) => inOwner(() => documents.text(name)),
				holds: (name, text) => inOwner(() => documents.holds(name, text)),
				diagnostics: (name) =>
					json<SyntaxDiagnostic[]>(inOwner(() => documents.diagnostics(name))),
				enclosing: (name, offset) =>
					json<EnclosingDeclaration[]>(
						inOwner(() => documents.enclosing(name, offset)),
					),
				get size() {
					return inOwner(() => documents.size);
				},
				get heapBytes() {
					return inOwner(() => documents.heapBytes);
				},
				// WebAssembly memory is not collected: the store must be freed.
				dispose() {
					if (!rawDocuments.has(wrapped)) {
						return;
					}
					rawDocuments.delete(wrapped);
					owner.forgets.delete(forget);
					if (owner.failure === undefined) {
						documents.free();
					}
				},
			};
			const forget = () => {
				rawDocuments.delete(wrapped);
				documents.__destroy_into_raw();
			};
			owner.forgets.add(forget);
			rawDocuments.set(wrapped, documents);
			return wrapped;
		},
	};
}

/** The workspace's methods, each a call into `owner`. */
const guardWorkspace = (
	owner: Instance,
	raw: RawSemanticWorkspace,
): RawSemanticWorkspace => ({
	setLayout: (layout) => call(owner, () => raw.setLayout(layout)),
	indexFiles: (paths, texts) => call(owner, () => raw.indexFiles(paths, texts)),
	updateFile: (path, text) => call(owner, () => raw.updateFile(path, text)),
	updateFileFromDocument: (path, documents) =>
		call(owner, () => raw.updateFileFromDocument(path, documents)),
	removeFile: (path) => call(owner, () => raw.removeFile(path)),
	ask: (question, text, schema) =>
		call(owner, () => raw.ask(question, text, schema)),
	askDocument: (question, documents, name, generation, length, schema) =>
		call(owner, () =>
			raw.askDocument(question, documents, name, generation, length, schema),
		),
});

/**
 * Runs one call into `owner`, refused once it is discarded. A trap
 * discards it. So does running out of stack, which may stop Rust part-way
 * as a trap does.
 */
const call = <T>(owner: Instance, work: (exports: WasmExports) => T): T => {
	if (owner.failure !== undefined) {
		throw new Error(owner.failure);
	}
	try {
		return work(owner.exports);
	} catch (error) {
		if (
			!(
				error instanceof WebAssembly.RuntimeError || error instanceof RangeError
			)
		) {
			throw error;
		}
		owner.failure = `the Apex engine's WebAssembly instance failed and was discarded: ${error.message}`;
		for (const forget of owner.forgets) {
			forget();
		}
		owner.forgets.clear();
		throw new Error(owner.failure, { cause: error });
	}
};
