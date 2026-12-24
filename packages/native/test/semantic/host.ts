import { HostWorkspace } from "../../../core/src";
import { type BackendKind, loadBackend } from "../../src";

/** The build under test: `TATZEROKO_BUILD=wasm`, or else native. */
export const BUILD: BackendKind =
	process.env.TATZEROKO_BUILD === "wasm" ? "wasm" : "native";

const runtime = loadBackend(
	BUILD,
	process.env.TATZEROKO_ARTIFACTS,
).createRuntime(1);

/** What generated SObject classes declare, read by the build under test. */
export const describeObjects = runtime.describeObjects;

/** An engine without objects, for questions that need no workspace. */
export const createEngine = () =>
	runtime.createSemanticWorkspace({
		object: () => undefined,
		childRelationship: () => undefined,
		objectNames: () => [],
		childRelationshipNames: () => [],
	});

/**
 * An empty workspace over the build under test, freed with the process.
 * `crossProjectApex` lets Apex resolve types of projects a file's own neither
 * is nor declares.
 */
export const createWorkspace = (
	options: { readonly crossProjectApex?: boolean } = {},
): HostWorkspace =>
	new HostWorkspace(
		(schema) => runtime.createSemanticWorkspace(schema),
		options,
	);
