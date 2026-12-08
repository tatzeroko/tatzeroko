import { normalizePath } from "@tatzeroko/core";
import { closeAllSessions } from "./session";
import type { FileChange, OverlayContext, OverlayState } from "./types";

/** Scripts, declarations and configs: the files TypeScript 7 reads. */
const READ_BY_TYPESCRIPT_PATTERN = /\.(?:[cm]?[jt]s|json)$/;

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
 * snapshot. A deleted path may be a folder, so every deletion is recorded.
 *
 * Unsaved editor text wins over the disk. A file open in an editor is
 * reported changed, never deleted, as TypeScript 7 already knows it, and the
 * open files of a deleted folder are reported created again. A change to the
 * config a session started from closes the sessions, as the session's own
 * config was made from it.
 */
export const recordFileChanges = (
	{ options, state }: OverlayContext,
	changes: ReadonlyArray<FileChange>,
): void => {
	if (state.isDisposed || state.sessions.size === 0) {
		return;
	}

	let hasSessionConfigChanged = false;

	for (const change of changes) {
		const file = normalizePath(change.file);
		if (state.sessions.has(file)) {
			hasSessionConfigChanged = true;
		}

		if (options.openText(file) !== undefined) {
			state.changedFiles.add(file);
		} else if (change.kind === "deleted") {
			state.createdFiles.delete(file);
			state.changedFiles.delete(file);
			state.deletedFiles.add(file);
			for (const openFile of options.openFiles?.() ?? []) {
				if (openFile.startsWith(`${file}/`)) {
					recordCreated(state, openFile);
				}
			}
		} else if (READ_BY_TYPESCRIPT_PATTERN.test(file)) {
			recordCreated(state, file);
		}
	}

	if (hasSessionConfigChanged) {
		closeAllSessions(state);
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

const recordCreated = (state: OverlayState, file: string) => {
	state.deletedFiles.delete(file);
	state.createdFiles.add(file);
	state.changedFiles.add(file);
};
