import { normalizePath } from "@tatzeroko/core";
import { READ_BY_TYPESCRIPT_PATTERN, recordCreated } from "./pending";
import { closeAllSessions } from "./session";
import type { FileChange, OverlayContext, OverlayState } from "./types";

/**
 * Records changes on disk for the next snapshot, which reports them to
 * TypeScript 7 together, however many arrive before it. Nothing is recorded
 * while no session runs: the next one reads every file afresh.
 *
 * TypeScript 7.0 rereads a file it knows only when it is reported changed,
 * and adds a file, such as one a config's `include` matches, only when it is
 * reported created. A file created or changed on disk while closed is
 * therefore reported both ways: editors' file watchers do not always tell the
 * two apart, and a file may be deleted and created again before the next
 * snapshot. A deleted path may be a folder, so every deletion is recorded;
 * any other path created may be one too, and the next snapshot looks.
 *
 * Unsaved editor text wins over the disk. A file open in an editor is
 * reported changed, never deleted, as TypeScript 7 already knows it, and the
 * open files of a deleted folder are reported created again. A change to the
 * config a session started from closes the sessions, as the session's own
 * config was made from it.
 */
export const recordFileChanges = (
	context: OverlayContext,
	changes: ReadonlyArray<FileChange>,
): void => {
	const { options, state } = context;
	if (state.isDisposed || state.sessions.size === 0) {
		return;
	}

	let hasSessionConfigChanged = false;

	for (const change of changes) {
		const file = normalizePath(change.file);
		const isDeleted = change.kind === "deleted";
		// A deleted folder may hold a session's config.
		for (const configFile of state.sessions.keys()) {
			if (
				configFile === file ||
				(isDeleted && configFile.startsWith(`${file}/`))
			) {
				hasSessionConfigChanged = true;
			}
		}

		if (options.openText(file) !== undefined) {
			state.changedFiles.add(file);
		} else if (isDeleted) {
			state.createdFiles.delete(file);
			state.changedFiles.delete(file);
			state.createdFolders.delete(file);
			state.deletedFiles.add(file);
			for (const openFile of options.openFiles?.() ?? []) {
				if (openFile.startsWith(`${file}/`)) {
					recordCreated(state, openFile);
				}
			}
		} else if (isSkipped(state, file)) {
			// Dependencies and hidden folders, which every editor event reaches.
		} else if (READ_BY_TYPESCRIPT_PATTERN.test(file)) {
			recordCreated(state, file);
		} else if (change.kind === "created") {
			state.createdFolders.add(file);
		}
	}

	if (hasSessionConfigChanged) {
		closeAllSessions(context);
	}
};

/**
 * Records a script opened in an editor as created: another tool may have just
 * written it, and every query is about an open document.
 */
export const recordDocumentOpened = (
	{ state }: OverlayContext,
	path: string,
): void => {
	const file = normalizePath(path);
	if (state.isDisposed || state.sessions.size === 0) {
		return;
	}
	if (READ_BY_TYPESCRIPT_PATTERN.test(file)) {
		recordCreated(state, file);
	}
};

/**
 * True for a path in a dependency or hidden folder of a project, or outside
 * every project: a scan skips them, so only a known file there is followed.
 * The Salesforce extensions' declarations in `.sfdx/typings` are read.
 */
const isSkipped = (state: OverlayState, file: string): boolean => {
	const project = state.projects.find(({ root }) =>
		file.startsWith(`${root}/`),
	);
	if (!project) {
		return true;
	}

	const folders = file
		.slice(project.root.length + 1)
		.split("/")
		.slice(0, -1);
	return folders.some(
		(name, index) =>
			name === "node_modules" ||
			(name.startsWith(".") &&
				!(name === ".sfdx" && folders[index + 1] === "typings")),
	);
};
