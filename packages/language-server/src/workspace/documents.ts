import { isRelevantPath, normalizePath } from "@tatzeroko/core";
import { mayBeFolder, syncFolder } from "./folders";
import {
	forgetReadFailures,
	hasProjectBelow,
	type KnownPaths,
	knownPaths,
	refreshFile,
	rescan,
} from "./indexing";
import { forgetOpenDocument, updateOpenDocument } from "./open-documents";
import { enqueue, schedulePublish } from "./schedule";
import type { DocumentVersion, WorkspaceContext } from "./types";

const PROJECT_MANIFEST_SUFFIX = "/sfdx-project.json";

const isRelevant = ({ state }: WorkspaceContext, file: string): boolean =>
	state.roots.some((root) => isRelevantPath(root, file));

/**
 * Applies unsaved editor text at once, without queueing, so that requests see
 * it immediately. Declarations follow after the publish delay.
 */
export const documentChanged = (
	context: WorkspaceContext,
	path: string,
	text: string,
	version?: DocumentVersion,
): void => {
	const file = normalizePath(path);
	if (!isRelevant(context, file)) {
		forgetOpenDocument(context, file);
		return;
	}

	if (
		version &&
		context.state.rustSemantic &&
		!context.options.apexFacts &&
		(context.state.openDocumentVersions.get(file) ??
			Number.NEGATIVE_INFINITY) >= version.version
	) {
		return;
	}
	context.state.openDocuments.set(file, text);
	if (version) {
		context.state.openDocumentVersions.set(file, version.version);
	}
	if (updateOpenDocument(context, file, text, version)) {
		schedulePublish(context);
	}
};

/** Returns a closed document to its text on disk. */
export const documentClosed = (
	context: WorkspaceContext,
	path: string,
): void => {
	const file = normalizePath(path);
	forgetOpenDocument(context, file);
	if (!context.state.openDocuments.delete(file)) {
		return;
	}
	context.state.openDocumentVersions.delete(file);

	void enqueue(context, () => refreshFile(context, file));
};

/**
 * Follows changes on disk. A changed manifest, or a change to a folder that
 * holds a project, rescans everything. A file is read again; a folder, which
 * editors report once for all it holds, is brought into step on its own.
 */
export const filesChanged = (
	context: WorkspaceContext,
	paths: ReadonlyArray<string>,
): void => {
	const { state } = context;

	const changedPaths = [...new Set(paths.map(normalizePath))];
	// Before filtering: an unreadable file was never indexed, so is not known.
	for (const path of changedPaths) {
		forgetReadFailures(state, path);
	}

	// Built only for a path that is not a relevant file, as it reads them all.
	let known: KnownPaths | undefined;
	const isMaybeFolder = (path: string) => {
		known = known ?? knownPaths(state);
		return mayBeFolder(state, known, path);
	};
	const relevantPaths = changedPaths.filter(
		(path) =>
			isRelevant(context, path) ||
			hasProjectBelow(state, path) ||
			isMaybeFolder(path),
	);
	if (relevantPaths.length === 0) {
		return;
	}

	void enqueue(context, async () => {
		const haveProjectsChanged = relevantPaths.some(
			(path) =>
				path.endsWith(PROJECT_MANIFEST_SUFFIX) || hasProjectBelow(state, path),
		);
		if (haveProjectsChanged) {
			await rescan(context);
			return;
		}

		let currentlyKnown = knownPaths(state);
		for (const path of relevantPaths) {
			if (isRelevant(context, path) && !currentlyKnown.folders.has(path)) {
				await refreshFile(context, path);
				continue;
			}
			const sync = await syncFolder(context, path, currentlyKnown);
			if (sync === "needs-rescan") {
				await rescan(context);
				return;
			}
			if (sync === "loaded") {
				// The folder brought files a later path may hold.
				currentlyKnown = knownPaths(state);
			}
		}
	});
};
