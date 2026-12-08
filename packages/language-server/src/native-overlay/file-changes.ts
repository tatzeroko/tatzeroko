import { normalizePath } from "@tatzeroko/core";
import { closeAllSessions } from "./session";
import type { FileChange, OverlayContext } from "./types";

/**
 * Records changes on disk for the next snapshot, which reports them to
 * TypeScript 7 together, however many arrive before it.
 *
 * TypeScript 7.0 rereads a file it knows only when it is reported changed,
 * and adds a file, such as one a config's `include` matches, only when it is
 * reported created. A file created or changed on disk is therefore reported
 * both ways: editors' file watchers do not always tell the two apart, and a
 * file may be deleted and created again before the next snapshot.
 *
 * Unsaved editor text wins over the disk: a deleted file still open in an
 * editor is reported changed, and so is read from the editor. A change to the
 * config a session started from closes the sessions, as the session's own
 * config was made from it.
 */
export const recordFileChanges = (
	{ options, state }: OverlayContext,
	changes: ReadonlyArray<FileChange>,
): void => {
	let hasSessionConfigChanged = false;

	for (const change of changes) {
		const file = normalizePath(change.file);
		if (state.sessions.has(file)) {
			hasSessionConfigChanged = true;
		}

		if (change.kind !== "deleted") {
			state.deletedFiles.delete(file);
			state.createdFiles.add(file);
			state.changedFiles.add(file);
		} else if (options.openText(file) !== undefined) {
			state.changedFiles.add(file);
		} else {
			state.createdFiles.delete(file);
			state.changedFiles.delete(file);
			state.deletedFiles.add(file);
		}
	}

	if (hasSessionConfigChanged) {
		closeAllSessions(state);
	}
};
