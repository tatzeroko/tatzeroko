import {
	type ApexSymbolKey,
	HostWorkspace,
	normalizePath,
} from "@tatzeroko/core";
import { documentChanged, documentClosed, filesChanged } from "./documents";
import { changeWorkspaceFolders } from "./folders";
import { answerApex, readText, rescan } from "./indexing";
import {
	declaresDependency,
	definitions,
	describeScriptImport,
	incomingCalls,
	references,
	sameProject,
	templateCompletion,
	templateHover,
} from "./queries";
import { enqueue, schedulePublish } from "./schedule";
import { createStatus } from "./status";
import {
	isWorkspaceSymbolLimit,
	readSymbolKey,
	toWellFormed,
	WORKSPACE_SYMBOL_LIMIT,
} from "./symbol-keys";
import type {
	WorkspaceContext,
	WorkspaceService,
	WorkspaceServiceOptions,
} from "./types";
import { publishTypings } from "./typings";

export type { DocumentVersion, WorkspaceService } from "./types";

/**
 * Creates a service that keeps a workspace in step with files and
 * editors and publishes TypeScript declarations for it. Nothing is indexed
 * until `initialize` is called. Never writes to the workspace.
 *
 * Scans and refreshes run one at a time in a task queue. Unsaved editor text
 * is applied immediately and outranks the file on disk.
 */
export const createWorkspaceService = (
	options: WorkspaceServiceOptions,
): WorkspaceService => {
	const context: WorkspaceContext = {
		options,
		state: {
			roots: options.roots.map(normalizePath),
			workspace: new HostWorkspace(undefined, {
				lwcTemplateNavigation: options.lwcTemplateNavigation,
			}),
			openDocuments: new Map(),
			schemaSnapshots: new Map(),
			unreadableFiles: new Set(),
			searches: new Set(),
			...(options.apex && "documents" in options.apex
				? { documents: options.apex.documents }
				: {}),
			hasPublished: false,
			typingsCache: new Map(),
			typings: [],
			queue: Promise.resolve(),
			isDisposed: false,
			isIndexing: false,
		},
	};
	const { state } = context;

	return {
		initialize: () => enqueue(context, () => rescan(context)),

		dispose: () => {
			state.disposal ??= stop(context);
			return state.disposal;
		},

		idle: async () => {
			await state.queue;

			if (state.publishTimer) {
				clearTimeout(state.publishTimer);
				state.publishTimer = undefined;
				publishTypings(context);
			}
		},

		documentChanged: (path, text, version) =>
			documentChanged(context, path, text, version),
		documentClosed: (path) => documentClosed(context, path),
		filesChanged: (paths) => filesChanged(context, paths),
		workspaceFoldersChanged: (added, removed) =>
			void enqueue(context, () =>
				changeWorkspaceFolders(context, added, removed),
			),

		definitions: (file, text, offset) =>
			answerApex(context, () => definitions(state, file, text, offset)) ?? [],
		references: (file, text, offset, read, signal) =>
			references(context, file, text, offset, read, signal),
		templateCompletion: (file, text, offset) =>
			templateCompletion(state, file, text, offset),
		apexCompletion: (file, text, offset) =>
			answerApex(context, () =>
				state.workspace.apexCompletion(file, text, offset),
			),
		signatureHelp: (file, text, offset) =>
			answerApex(context, () =>
				state.workspace.signatureHelp(file, text, offset),
			),
		apexDocumentSymbols: (file, text) =>
			answerApex(context, () =>
				state.workspace.apexDocumentSymbols(file, text),
			),
		// The checks run outside `answerApex`: the engine fails on a question
		// it cannot read, and `answerApex` would stop it as broken.
		apexWorkspaceSymbols: (query, limit) => {
			if (!isWorkspaceSymbolLimit(limit)) {
				throw new RangeError(
					`a workspace symbol limit is an integer from 0 to ${WORKSPACE_SYMBOL_LIMIT}, not ${limit}`,
				);
			}
			const readable = toWellFormed(query);
			return answerApex(context, () =>
				state.workspace.apexWorkspaceSymbols(readable, limit),
			);
		},
		apexWorkspaceSymbol: (key) => {
			const readable = readSymbolKey(key);
			if (!readable) {
				throw new TypeError("not a workspace symbol key the engine can read");
			}
			return answerApex(context, () =>
				state.workspace.apexWorkspaceSymbol(readable),
			);
		},
		apexHoldsText: (file, text) =>
			answerApex(context, () => state.workspace.apexHoldsText(file, text)) ??
			false,
		apexItemsAt: (file, text, offset) =>
			answerApex(context, () =>
				state.workspace.apexItemsAt(file, text, offset),
			),
		apexSupertypes: (key) => {
			const readable = readableKey(key);
			return answerApex(context, () =>
				state.workspace.apexSupertypes(readable),
			);
		},
		apexSubtypes: (key) => {
			const readable = readableKey(key);
			return answerApex(context, () => state.workspace.apexSubtypes(readable));
		},
		apexCallsFrom: (key, text) => {
			const readable = readableKey(key);
			return answerApex(context, () =>
				state.workspace.apexCallsFrom(readable, text),
			);
		},
		apexRelations: (file, offset) =>
			answerApex(context, () => state.workspace.apexRelations(file, offset)),
		apexIncomingCalls: (key, read, signal) =>
			incomingCalls(context, readableKey(key), read, signal),
		apexImplementationsAt: (file, text, offset) =>
			answerApex(context, () =>
				state.workspace.apexImplementationsAt(file, text, offset),
			),
		apexHover: (file, text, offset) =>
			answerApex(context, () => state.workspace.apexHover(file, text, offset)),
		templateHover: (file, text, offset) =>
			templateHover(context, file, text, offset),
		signature: (file, text, offset) =>
			describeScriptImport(state, file, text, offset),

		projectRootOf: (file) => state.workspace.model.projectOf(file)?.root,
		sameProject: (sourceFile, targetFile) =>
			sameProject(state, sourceFile, targetFile),
		declaresDependency: (sourceFile, targetFile) =>
			declaresDependency(state, sourceFile, targetFile),

		setSchemaSnapshots: (snapshots) => {
			for (const [root, snapshot] of snapshots) {
				const key = normalizePath(root);
				if (snapshot) {
					state.schemaSnapshots.set(key, snapshot);
				} else {
					state.schemaSnapshots.delete(key);
				}
				state.workspace.setSchemaSnapshot(key, snapshot);
			}
			if (snapshots.size > 0) {
				schedulePublish(context);
			}
		},

		openText: (file) => state.openDocuments.get(file),
		readText: (file) => readText(context, file),
		status: () => createStatus(context),
	};
};

/**
 * `key` when the engine can read it (`readSymbolKey`). Any other throws a
 * `TypeError` before the engine is asked: the engine fails on a question it
 * cannot read, and `answerApex` would stop it as broken.
 */
const readableKey = (key: ApexSymbolKey): ApexSymbolKey => {
	const readable = readSymbolKey(key);
	if (!readable) {
		throw new TypeError("not an Apex item key the engine can read");
	}
	return readable;
};

/**
 * Stops a service: no queued task or publication starts any more, and the
 * Apex engine stops once the task and searches under way have left it.
 */
const stop = async ({ options, state }: WorkspaceContext): Promise<void> => {
	state.isDisposed = true;
	clearTimeout(state.publishTimer);
	await state.queue;
	await Promise.allSettled(state.searches);
	state.engine?.dispose();
	state.documents?.dispose();
	if (options.apex && "dispose" in options.apex) {
		options.apex.dispose();
	}
};
