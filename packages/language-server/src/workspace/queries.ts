import {
	completeInTemplate,
	lwcImports,
	normalizePath,
	type Span,
	type TemplateCompletion,
} from "@tatzeroko/core";
import {
	readText,
	refreshFile,
	replaceRefusingDocuments,
	stopApex,
} from "./indexing";
import { enqueue } from "./schedule";
import type {
	ScriptSignature,
	WorkspaceContext,
	WorkspaceState,
} from "./types";

/** Shape references are written `_.Name`; hovers name the shape itself. */
const SHAPE_PREFIX_PATTERN = /\b_\./g;

export const definitions = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
): Span[] => state.workspace.definitions(file, text, offset);

export const references = async (
	context: WorkspaceContext,
	file: string,
	text: string,
	offset: number,
	read: (file: string) => Promise<string | undefined> = (path) =>
		readText(context, path),
	signal?: AbortSignal,
): Promise<ReadonlyArray<Span>> => {
	const { searches, workspace } = context.state;
	const search = workspace.references(file, text, offset, read, signal);
	searches.add(search);
	try {
		const { references, stale = [] } = await search;
		// Files changed on disk whose change is not indexed yet: their uses are
		// left out, and they are indexed again as a watcher event would, so
		// that the next search answers for them.
		for (const staleFile of stale) {
			void enqueue(context, () => refreshFile(context, staleFile));
		}
		return references;
	} catch (error) {
		if (workspace !== context.state.workspace) {
			// A rescan replaced the workspace during this search; its engine is
			// freed once its searches end, and the current one is not affected.
			// The store is shared, and a failure that reached it is replaced.
			context.options.log?.(
				`[tatzeroko] a reference search failed after a rescan replaced its Apex engine: ${error instanceof Error ? error.message : String(error)}`,
			);
			replaceRefusingDocuments(context);
		} else if (workspace.apex) {
			// Another question may have stopped the engine during this search.
			stopApex(context, workspace, error);
		}
		return [];
	} finally {
		searches.delete(search);
	}
};

export const templateCompletion = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
): TemplateCompletion | undefined => {
	const { lwc, model } = state.workspace;
	return completeInTemplate(lwc, model, file, text, offset);
};

export const templateHover = (
	context: WorkspaceContext,
	file: string,
	text: string,
	offset: number,
): Promise<string | undefined> =>
	context.state.workspace.templateHover(file, text, offset, (path) =>
		readText(context, path),
	);

/**
 * What a script's import refers to, for hovers TypeScript cannot give: the
 * declaration of an Apex method, or a label's or field's type and text.
 *
 * Read from what core records while it generates the declarations, so it
 * agrees with what TypeScript is told and does not parse their text.
 */
export const describeScriptImport = (
	state: WorkspaceState,
	file: string,
	text: string,
	offset: number,
): ScriptSignature | undefined => {
	const { workspace } = state;

	const module = workspace.moduleAt(file, text, offset);
	const projectRoot = workspace.model.projectOf(file)?.root;
	const typings = state.typings.find(({ root }) => root === projectRoot);
	if (!module || !typings) {
		return undefined;
	}

	const declaration = typings.declarations[module];
	if (!declaration) {
		return undefined;
	}

	if (declaration.kind === "method") {
		return {
			signature: declaration.signature.replace(SHAPE_PREFIX_PATTERN, ""),
		};
	}

	const localName =
		lwcImports(text).find((entry) => entry.module === module)?.local ??
		"default";

	return {
		signature: `const ${localName}: ${declaration.type}`,
		...(declaration.documentation
			? { documentation: declaration.documentation }
			: {}),
	};
};

/** True when both files belong to the same Salesforce project. */
export const sameProject = (
	state: WorkspaceState,
	sourceFile: string,
	targetFile: string,
): boolean => {
	const { model } = state.workspace;
	return model.projectOf(sourceFile) === model.projectOf(targetFile);
};

/**
 * True when the package of `sourceFile` declares a dependency on the package
 * of `targetFile`, so the org compiles one against the other.
 */
export const declaresDependency = (
	state: WorkspaceState,
	sourceFile: string,
	targetFile: string,
): boolean => {
	const { model } = state.workspace;
	const sourceUnit = model.unitOf(normalizePath(sourceFile));
	const targetUnit = model.unitOf(normalizePath(targetFile));

	if (sourceUnit === undefined || targetUnit === undefined) {
		return false;
	}

	return model.visibility(sourceUnit, targetUnit) === "declared";
};
