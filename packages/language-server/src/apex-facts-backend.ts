import { cpus } from "node:os";
import { ARTIFACTS, loadBackend } from "@tatzeroko/native";
import type { ApexFactsBackend } from "./workspace/types";

/**
 * Which build extracts Apex facts and keeps open Apex documents parsed:
 * `tatzeroko.experimental.apexFactsBackend`. TypeScript is the default and
 * the reference; the others are experimental.
 */
export type ApexFactsBackendKind = "typescript" | "native" | "wasm";

export const APEX_FACTS_BACKEND_KINDS: ReadonlyArray<ApexFactsBackendKind> = [
	"typescript",
	"native",
	"wasm",
];

/**
 * Threads the native build extracts on at most. On the five public corpora
 * four gave nearly all that eight did (70 against 68 ms for 1,497 files in batches of 32),
 * and an editor shares the machine.
 */
const MAX_FACTS_THREADS = 4;

/**
 * The configured build, or undefined for TypeScript. `artifacts` is the
 * folder holding the addons and the WebAssembly module, as `build:rust` lays
 * it out. A build that cannot load is returned as one whose every call
 * throws why, so that the service logs and reports it as it does a failure
 * while indexing, and TypeScript takes over.
 */
export const loadApexFactsBackend = (
	kind: ApexFactsBackendKind,
	artifacts: string = ARTIFACTS,
): ApexFactsBackend | undefined => {
	if (kind === "typescript") {
		return undefined;
	}

	try {
		const threads = Math.max(1, Math.min(MAX_FACTS_THREADS, cpus().length - 1));
		const backend = loadBackend(kind, artifacts);
		const extractor = backend.createFactsExtractor(threads);
		return {
			name: `${kind} (${extractor.threads} ${extractor.threads === 1 ? "thread" : "threads"})`,
			extract: (texts) => extractor.extract(texts),
			documents: backend.createDocuments(),
			dispose: () => extractor.dispose(),
		};
	} catch (error) {
		const reason = `cannot load: ${error instanceof Error ? error.message : String(error)}`;
		return {
			name: kind,
			extract: () => {
				throw new Error(reason);
			},
			dispose: () => {},
		};
	}
};
