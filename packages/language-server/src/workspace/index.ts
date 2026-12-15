import { normalizePath, SemanticWorkspace } from "@tatzeroko/core";
import { documentChanged, documentClosed, filesChanged } from "./documents";
import { changeWorkspaceFolders } from "./folders";
import { readText, rescan } from "./indexing";
import { storedPositionSyntax, storedSoqlPlace } from "./open-documents";
import {
	declaresDependency,
	definitions,
	describeScriptImport,
	references,
	sameProject,
	templateCompletion,
	templateHover,
} from "./queries";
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
			schemaSnapshots: new Map(),
			unreadableFiles: new Set(),
			publishedJson: "",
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
			state.isDisposed = true;
			clearTimeout(state.publishTimer);
			options.apexFacts?.documents?.dispose();
			options.apexFacts?.dispose();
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
				storedSoqlPlace(context, file, version, offset),
			),
		references: (file, text, offset, version, read) =>
			references(
				context,
				file,
				text,
				offset,
				storedSoqlPlace(context, file, version, offset),
				read,
			),
		templateCompletion: (file, text, offset) =>
			templateCompletion(state, file, text, offset),
		apexCompletion: (file, text, offset, version) =>
			state.workspace.apexCompletion(
				file,
				text,
				offset,
				storedPositionSyntax(context, file, version, offset),
			),
		signatureHelp: (file, text, offset, version) =>
			state.workspace.signatureHelp(
				file,
				text,
				offset,
				storedPositionSyntax(context, file, version, offset),
			),
		apexHover: (file, text, offset, version) =>
			state.workspace.apexHover(
				file,
				text,
				offset,
				storedSoqlPlace(context, file, version, offset),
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
