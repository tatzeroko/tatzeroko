import { cpus, homedir } from "node:os";
import { basename } from "node:path";
import {
	ARTIFACTS,
	type Backend,
	type ComputeRuntime,
	loadBackend,
} from "@tatzeroko/native";
import type { ApexFactsBackend, ApexFactsFallback } from "./workspace/types";

/**
 * Which build extracts Apex facts and keeps open Apex documents parsed:
 * `tatzeroko.experimental.apexFactsBackend`. Native Rust is the default;
 * TypeScript remains an explicit reference and recovery backend.
 */
export type ApexFactsBackendKind = "typescript" | "native" | "wasm";

export const DEFAULT_APEX_FACTS_BACKEND: Exclude<
	ApexFactsBackendKind,
	"typescript"
> = "native";

export const APEX_FACTS_BACKEND_KINDS: ReadonlyArray<ApexFactsBackendKind> = [
	"typescript",
	"native",
	"wasm",
];

/** Reads a Rust build from the artifacts folder: `loadBackend`, replaced in tests. */
export type LoadBuild = (kind: Backend["kind"], artifacts: string) => Backend;

/**
 * The Rust builds tried for each requested one, in order; TypeScript comes
 * after the last. Native falls back to WebAssembly, which gives the same
 * answers wherever Node runs WebAssembly, before TypeScript.
 */
const BUILDS_TRIED: Readonly<
	Record<
		Exclude<ApexFactsBackendKind, "typescript">,
		ReadonlyArray<Backend["kind"]>
	>
> = {
	native: ["native", "wasm"],
	wasm: ["wasm"],
};

/**
 * Threads the native build extracts on at most. On the five public corpora
 * four gave nearly all that eight did (70 against 68 ms for 1,497 files in batches of 32),
 * and an editor shares the machine.
 */
const MAX_FACTS_THREADS = 4;

/**
 * The requested build, or the first of the builds it falls back to that
 * loads, or undefined for TypeScript. `artifacts` is the folder holding the
 * addons and the WebAssembly module, as `build:rust` lays it out.
 *
 * A build counts as loaded once its module, its extractor and its document
 * store all exist; one that fails part-way is disposed before the next is
 * tried. Each build passed over is listed in `fallbacks` with why. When none
 * loads, the result is a backend whose every call throws why, so that the
 * service logs and reports it as it does a failure while indexing, and
 * TypeScript takes over.
 *
 * Only loading falls back. A build that fails after it loaded hands over to
 * TypeScript, never to another build, so a defect in one build is reported
 * rather than hidden behind another.
 */
export const loadApexFactsBackend = (
	kind: ApexFactsBackendKind,
	artifacts: string = ARTIFACTS,
	load: LoadBuild = loadBackend,
	runtime?: ComputeRuntime,
): ApexFactsBackend | undefined => {
	if (kind === "typescript") {
		return undefined;
	}

	const fallbacks: ApexFactsFallback[] = [];
	for (const build of BUILDS_TRIED[kind]) {
		const loaded = tryLoad(build, artifacts, load, runtime);
		if ("reason" in loaded) {
			fallbacks.push({ backend: build, reason: loaded.reason });
			continue;
		}
		return {
			...loaded,
			requested: kind,
			...(fallbacks.length > 0 ? { fallbacks } : {}),
		};
	}

	// Nothing loaded: the last build's reason is the failure the service
	// reports, and the builds before it are the fallbacks passed over.
	const last = fallbacks.pop();
	const reason = `cannot load: ${last?.reason}`;
	return {
		name: last?.backend ?? kind,
		requested: kind,
		...(fallbacks.length > 0 ? { fallbacks } : {}),
		extract: () => {
			throw new Error(reason);
		},
		dispose: () => {},
	};
};

/** One build with its extractor and document store, or why it has none. */
const tryLoad = (
	kind: Backend["kind"],
	artifacts: string,
	load: LoadBuild,
	runtime?: ComputeRuntime,
): Omit<ApexFactsBackend, "requested"> | { readonly reason: string } => {
	let backend: Backend;
	try {
		backend = load(kind, artifacts);
	} catch (error) {
		return { reason: describeLoadFailure(error, artifacts) };
	}

	let extractor: ReturnType<Backend["createFactsExtractor"]> | undefined;
	try {
		const threads = Math.max(1, Math.min(MAX_FACTS_THREADS, cpus().length - 1));
		const started =
			runtime?.kind === kind
				? runtime.createFactsExtractor()
				: backend.createFactsExtractor(threads);
		extractor = started;
		const documents = backend.createDocuments();
		return {
			name: `${kind} (${started.threads} ${started.threads === 1 ? "thread" : "threads"})`,
			extract: (texts) => started.extract(texts),
			documents,
			dispose: () => started.dispose(),
			...(runtime?.kind === kind ? { runtime } : {}),
		};
	} catch (error) {
		extractor?.dispose();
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
