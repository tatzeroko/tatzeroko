import {
	type ApexSymbolKey,
	completeInTemplate,
	type IncomingCallsReport,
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
): Promise<ReadonlyArray<Span>> =>
	(
		await search(
			context,
			"reference",
			(workspace) => workspace.references(file, text, offset, read, signal),
			(found) => found.stale,
		)
	)?.references ?? [];

/**
 * The calls of the Apex method or constructor a key names, from the
 * files that mention its name, read with `read`. Undefined when no
 * declaration has the key, or the search failed.
 */
export const incomingCalls = (
	context: WorkspaceContext,
	key: ApexSymbolKey,
	read: (file: string) => Promise<string | undefined>,
	signal?: AbortSignal,
): Promise<IncomingCallsReport | undefined> =>
	search(
		context,
		"incoming calls",
		(workspace) => workspace.incomingCalls(key, read, signal),
		(found) => found?.stale,
	);

/**
 * Runs a search that reads the engine across awaits. Files it found
 * changed on disk, whose change is not indexed yet, are left out of its
 * answer and indexed again as a watcher event would, so that the next
 * search answers for them. Undefined when the search failed.
 */
const search = async <Answer>(
	context: WorkspaceContext,
	label: string,
	start: (workspace: WorkspaceState["workspace"]) => Promise<Answer>,
	staleOf: (answer: Answer) => ReadonlyArray<string> | undefined,
): Promise<Answer | undefined> => {
	const { searches, workspace } = context.state;
	const running = start(workspace);
	searches.add(running);
	try {
		const answer = await running;
		for (const staleFile of staleOf(answer) ?? []) {
			void enqueue(context, () => refreshFile(context, staleFile));
		}
		return answer;
	} catch (error) {
		if (workspace !== context.state.workspace) {
			// A rescan replaced the workspace during this search; its engine is
			// freed once its searches end, and the current one is not affected.
			// The store is shared, and a failure that reached it is replaced.
			context.options.log?.(
				`[tatzeroko] a ${label} search failed after a rescan replaced its Apex engine: ${error instanceof Error ? error.message : String(error)}`,
			);
			replaceRefusingDocuments(context);
		} else if (workspace.apex) {
			// Another question may have stopped the engine during this search.
			stopApex(context, workspace, error);
		}
		return undefined;
	} finally {
		searches.delete(running);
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
