import { normalizePath, SemanticWorkspace } from "@tatzeroko/core";
import { documentChanged, documentClosed, filesChanged } from "./documents";
import { changeWorkspaceFolders } from "./folders";
import { readText, rescan } from "./indexing";
import { storedPositionSyntax, storedSoqlPlace } from "./open-documents";
import {
	apexCompletion,
	apexHover,
	declaresDependency,
	definitions,
	describeScriptImport,
	references,
	sameProject,
	signatureHelp,
	templateCompletion,
	templateHover,
} from "./queries";
import { removeRustMetadata, updateRustMetadata } from "./rust-semantic";
import { enqueue, schedulePublish } from "./schedule";
import { createStatus } from "./status";
import type {
	WorkspaceContext,
	WorkspaceService,
	WorkspaceServiceOptions,
} from "./types";
import { publishTypings } from "./typings";

export type { DocumentVersion, WorkspaceService } from "./types";

/**
 * Creates a service that keeps a semantic workspace in step with files and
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
			workspace: new SemanticWorkspace(),
			openDocuments: new Map(),
			openDocumentVersions: new Map(),
			rustApexFiles: new Set(),
			schemaSnapshots: new Map(),
			unreadableFiles: new Set(),
			publishedJson: "",
			typings: [],
			queue: Promise.resolve(),
			isDisposed: false,
			isIndexing: false,
			indexingMetrics: {
				scanMs: 0,
				sourceReadMs: 0,
				typeScriptIndexMs: 0,
				rustIndexMs: 0,
				rustMetadataMs: 0,
			},
			...(options.rustSemantic
				? {
						rustSemantic: {
							backend: options.rustSemantic,
							runtime: options.rustSemanticRuntime,
							unsupportedRequests: 0,
							bindingCalls: 0,
							bindingMilliseconds: 0,
							updateMilliseconds: 0,
							typingMilliseconds: 0,
							typingCalls: 0,
							documentStoreMilliseconds: 0,
							loweringMilliseconds: 0,
							dependencyPrepareMilliseconds: 0,
							dependencyPreparedBodies: 0,
							dependencyPreparedEdges: 0,
							dependencyBodyNamesMilliseconds: 0,
							dependencyEdgeBuildMilliseconds: 0,
							dependencySortDedupMilliseconds: 0,
							dependencyReverseInsertMilliseconds: 0,
							dependencyClearMilliseconds: 0,
							dependencyPathStagingMilliseconds: 0,
							dependencyStateInsertMilliseconds: 0,
							dependencyCountMilliseconds: 0,
							invalidationMilliseconds: 0,
							dependencyRefreshMilliseconds: 0,
							refreshedBodies: 0,
							deltaUpdates: 0,
							deltaAccepted: 0,
							deltaFallbacks: 0,
							deltaReusedBodies: 0,
							deltaLoweredBodies: 0,
						},
					}
				: {}),
		},
	};
	const { state } = context;

	return {
		initialize: async () => {
			await enqueue(context, () => rescan(context));
			if (state.disposePromise) {
				await state.disposePromise;
			}
		},

		dispose: () => {
			if (state.disposePromise) {
				return state.disposePromise;
			}
			state.isDisposed = true;
			clearTimeout(state.publishTimer);
			state.publishTimer = undefined;
			state.disposePromise = (async () => {
				await state.queue;
				state.rustSemantic?.workspace?.dispose();
				options.apexFacts?.documents?.dispose();
				options.apexFacts?.dispose();
				state.rustSemantic?.runtime?.dispose();
				options.apexFacts?.runtime?.dispose();
			})();
			return state.disposePromise;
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

		definitions: (file, text, offset, version) =>
			definitions(
				state,
				file,
				text,
				offset,
				state.rustSemantic?.workspace
					? undefined
					: storedSoqlPlace(context, file, version, offset),
			),
		references: (file, text, offset, version, read) =>
			references(
				context,
				file,
				text,
				offset,
				state.rustSemantic?.workspace
					? undefined
					: storedSoqlPlace(context, file, version, offset),
				read,
			),
		templateCompletion: (file, text, offset) =>
			templateCompletion(state, file, text, offset),
		apexCompletion: (file, text, offset, version) =>
			apexCompletion(
				state,
				file,
				text,
				offset,
				state.rustSemantic?.workspace
					? undefined
					: storedPositionSyntax(context, file, version, offset),
			),
		signatureHelp: (file, text, offset, version) =>
			signatureHelp(
				state,
				file,
				text,
				offset,
				state.rustSemantic?.workspace
					? undefined
					: storedPositionSyntax(context, file, version, offset),
			),
		apexHover: (file, text, offset, version) =>
			apexHover(
				state,
				file,
				text,
				offset,
				state.rustSemantic?.workspace
					? undefined
					: storedSoqlPlace(context, file, version, offset),
			),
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
			const hadRustWorkspace = Boolean(state.rustSemantic?.workspace);
			for (const [root, snapshot] of snapshots) {
				const key = normalizePath(root);
				if (snapshot) {
					const previous = state.schemaSnapshots.get(key);
					if (previous) {
						removeRustMetadata(state, key);
					}
					state.schemaSnapshots.set(key, snapshot);
					updateRustMetadata(state, key, snapshot);
				} else {
					const previous = state.schemaSnapshots.get(key);
					state.schemaSnapshots.delete(key);
					if (previous) {
						removeRustMetadata(state, key);
					}
				}
				state.workspace.setSchemaSnapshot(key, snapshot);
			}
			if (
				hadRustWorkspace &&
				!state.rustSemantic?.workspace &&
				!state.isIndexing &&
				!state.isDisposed
			) {
				void enqueue(context, () => rescan(context));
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
