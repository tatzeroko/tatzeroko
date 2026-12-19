import { homedir } from "node:os";
import {
	ARTIFACTS,
	type BackendKind,
	loadBackend,
	type NativeWorkspaceLayout,
	type SemanticWorkspace,
} from "@tatzeroko/native";

export type RustSemanticBackendKind = "native" | "wasm";

export type RustSemanticFallback = {
	readonly backend: BackendKind;
	readonly reason: string;
};

export type RustSemanticBackend = {
	readonly name: string;
	readonly requested: RustSemanticBackendKind;
	readonly fallbacks?: ReadonlyArray<RustSemanticFallback>;
	readonly failure?: string;
	readonly createWorkspace: (
		root: string,
		layout: NativeWorkspaceLayout,
	) => SemanticWorkspace;
};

export type LoadRustSemanticBackend = (
	kind: RustSemanticBackendKind,
	artifacts?: string,
) => RustSemanticBackend;

/**
 * Loads the explicitly requested Rust semantic build. Native tries WASM as a
 * visible loading fallback; neither path falls back to TypeScript answers.
 */
export const loadRustSemanticBackend: LoadRustSemanticBackend = (
	kind,
	artifacts = ARTIFACTS,
): RustSemanticBackend => {
	const builds: ReadonlyArray<BackendKind> =
		kind === "native" ? ["native", "wasm"] : ["wasm"];
	const fallbacks: RustSemanticFallback[] = [];

	for (const build of builds) {
		try {
			const backend = loadBackend(build, artifacts);
			return {
				name: build,
				requested: kind,
				...(fallbacks.length > 0 ? { fallbacks } : {}),
				createWorkspace: (root, layout) =>
					backend.createSemanticWorkspace(root, layout),
			};
		} catch (error) {
			fallbacks.push({
				backend: build,
				reason: withoutPaths(
					error instanceof Error ? error.message : String(error),
					artifacts,
				),
			});
		}
	}

	const failure = fallbacks.at(-1)?.reason ?? "unknown loading failure";
	return {
		name: kind,
		requested: kind,
		fallbacks,
		failure: `cannot load Rust semantic backend: ${failure}`,
		createWorkspace: () => {
			throw new Error(`Rust semantic backend is unavailable: ${failure}`);
		},
	};
};

const withoutPaths = (message: string, artifacts: string): string =>
	message
		.split("\n")[0]
		.replaceAll(artifacts, "artifacts")
		.replaceAll(homedir(), "~");
