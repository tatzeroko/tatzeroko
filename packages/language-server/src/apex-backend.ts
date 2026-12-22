import { cpus, homedir } from "node:os";
import { basename } from "node:path";
import {
	type ApexDocuments,
	ARTIFACTS,
	type Backend,
	type ComputeRuntime,
	loadBackend,
} from "@tatzeroko/native";

/**
 * Which build of the Rust engine reads Apex:
 * `tatzeroko.experimental.apexFactsBackend`. Native is the default.
 */
export type ApexBackendKind = Backend["kind"];

export const APEX_BACKEND_KINDS: ReadonlyArray<ApexBackendKind> = [
	"native",
	"wasm",
];

export const DEFAULT_APEX_BACKEND: ApexBackendKind = "native";

/** A build that was tried and passed over, and why. */
export type ApexBackendFallback = {
	readonly backend: ApexBackendKind;
	readonly reason: string;
};

type StartedBackend = {
	/** Its name in the status, such as `native (4 threads)`. */
	readonly name: string;
	readonly runtime: ComputeRuntime;
	/**
	 * The first store of open Apex documents, kept parsed between changes.
	 * The workspace service uses it until the engine fails.
	 */
	readonly documents: ApexDocuments;
	/**
	 * A new store, to replace one that failed with the engine: a panic
	 * leaves what it was changing half-changed.
	 */
	readonly createDocuments: () => ApexDocuments;
	/** Stops the build's threads and frees its memory. */
	readonly dispose: () => void;
};

/** The engine a server runs on, or why it has none. */
export type ApexBackend = {
	/** The build asked for. */
	readonly requested: ApexBackendKind;
	/** The builds tried before this one. */
	readonly fallbacks: ReadonlyArray<ApexBackendFallback>;
} & (
	| StartedBackend
	| { readonly name: ApexBackendKind; readonly failure: string }
);

/** Reads a build from the artifacts folder: `loadBackend`, replaced in tests. */
export type LoadBuild = (kind: ApexBackendKind, artifacts: string) => Backend;

/**
 * The builds tried for each requested one, in order. WebAssembly gives the
 * same answers as native wherever Node runs it.
 */
const BUILDS_TRIED: Readonly<
	Record<ApexBackendKind, ReadonlyArray<ApexBackendKind>>
> = {
	native: ["native", "wasm"],
	wasm: ["wasm"],
};

/**
 * Threads the native build parses files on at most. On the five public corpora
 * four gave nearly all that eight did (70 against 68 ms for 1,497 files in
 * batches of 32), and an editor shares the machine.
 */
const MAX_THREADS = 4;

/**
 * The requested build, or the first of the builds it falls back to that
 * starts. `artifacts` is the folder holding the addons and the WebAssembly
 * module, as `build:rust` lays it out.
 *
 * A build counts as started once its module, its runtime and its document
 * store all exist; one that fails part-way is disposed before the next is
 * tried. When none starts, the result says why, for the status and the log:
 * Apex questions then have no answer.
 *
 * Only starting falls back. A build that fails later is reported, not
 * replaced, so a defect in one build is never hidden behind another.
 */
export const loadApexBackend = (
	kind: ApexBackendKind,
	artifacts: string = ARTIFACTS,
	load: LoadBuild = loadBackend,
): ApexBackend => {
	const fallbacks: ApexBackendFallback[] = [];
	for (const build of BUILDS_TRIED[kind]) {
		const started = tryStart(build, artifacts, load);
		if ("reason" in started) {
			fallbacks.push({ backend: build, reason: started.reason });
			continue;
		}
		return { ...started, requested: kind, fallbacks };
	}

	// The last build's reason is the failure; the builds before it were
	// passed over.
	const last = fallbacks.pop();
	return {
		name: last?.backend ?? kind,
		requested: kind,
		fallbacks,
		failure: `cannot load: ${last?.reason}`,
	};
};

/** One build with its runtime and document store, or why it has none. */
const tryStart = (
	kind: ApexBackendKind,
	artifacts: string,
	load: LoadBuild,
): StartedBackend | { readonly reason: string } => {
	let backend: Backend;
	try {
		backend = load(kind, artifacts);
	} catch (error) {
		return { reason: describeLoadFailure(error, artifacts) };
	}

	let runtime: ComputeRuntime | undefined;
	try {
		const started = backend.createRuntime(
			Math.max(1, Math.min(MAX_THREADS, cpus().length - 1)),
		);
		runtime = started;
		const documents = backend.createDocuments();
		return {
			name: `${kind} (${started.threads} ${started.threads === 1 ? "thread" : "threads"})`,
			runtime: started,
			documents,
			createDocuments: () => backend.createDocuments(),
			dispose: () => {
				documents.dispose();
				started.dispose();
			},
		};
	} catch (error) {
		runtime?.dispose();
		return {
			reason: `failed to start: ${withoutPaths(messageOf(error), artifacts)}`,
		};
	}
};

/**
 * Why a build's module did not load, without the paths it was looked for
 * at: `missing` when the extension has no build for this platform,
 * `incompatible` when the platform refuses the one it has (another
 * architecture or C library, an older Node-API, WebAssembly that does not
 * compile), otherwise what loading threw.
 */
const describeLoadFailure = (error: unknown, artifacts: string): string => {
	const code = (error as { code?: unknown } | undefined)?.code;
	if (code === "MODULE_NOT_FOUND") {
		return `missing: no build for ${process.platform}-${process.arch}`;
	}
	const message = withoutPaths(messageOf(error), artifacts);
	if (
		code === "ERR_DLOPEN_FAILED" ||
		error instanceof WebAssembly.CompileError
	) {
		return `incompatible with ${process.platform}-${process.arch}: ${message}`;
	}
	return `failed to load: ${message}`;
};

/** An error's message, or what was thrown. */
const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/**
 * An absolute file path, quoted or not. Its folders name the user and the
 * machine, which a status report pasted into an issue should not carry.
 */
const ABSOLUTE_PATH = /(['"]?)(?:[A-Za-z]:[\\/]|\/)[^\s'"]*\1/g;

/**
 * The first line of a message, each absolute path reduced to its file name.
 * The artifacts and home folders are removed first wherever they appear, as
 * they may hold spaces (`C:\Users\First Last`), where the pattern stops.
 */
const withoutPaths = (message: string, artifacts: string): string => {
	let line = message.split("\n")[0];
	for (const [folder, name] of [
		[artifacts, "artifacts"],
		[homedir(), "~"],
	]) {
		if (folder.length > 1) {
			line = line
				.replaceAll(`${folder}/`, "")
				.replaceAll(`${folder}\\`, "")
				.replaceAll(folder, name);
		}
	}
	return line
		.replace(ABSOLUTE_PATH, (path) =>
			basename(path.replace(/['"]/g, "").replaceAll("\\", "/")),
		)
		.trim();
};
