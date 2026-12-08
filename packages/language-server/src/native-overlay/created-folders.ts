import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { READ_BY_TYPESCRIPT_PATTERN, recordCreated } from "./pending";
import type { OverlayState } from "./types";

/** Folders whose files a project never includes, as a scan skips them. */
const isSkippedFolder = (name: string) =>
	name.startsWith(".") || name === "node_modules";

/**
 * Records as created the files TypeScript 7 reads below the paths created on
 * disk that are folders, and forgets those paths. A new session, which reads
 * every file afresh, needs none. Hidden folders and dependencies are left
 * out, as a scan leaves them out.
 */
export const recordCreatedFolders = async (
	state: OverlayState,
	isNewSession: boolean,
): Promise<void> => {
	const folders = [...state.createdFolders];
	state.createdFolders.clear();
	if (isNewSession) {
		return;
	}

	// Most such paths are files of other kinds, each a quick look.
	const filesByFolder = await Promise.all(folders.map(filesBelow));
	for (const file of filesByFolder.flat()) {
		recordCreated(state, file);
	}
};

/** Files TypeScript 7 reads below a folder; none when it is not a folder. */
const filesBelow = async (folder: string): Promise<string[]> => {
	const isFolder = await lstat(folder).then(
		(stats) => stats.isDirectory(),
		() => false,
	);
	if (!isFolder) {
		return [];
	}

	const files: string[] = [];
	const pendingFolders = [folder];
	for (
		let current = pendingFolders.pop();
		current;
		current = pendingFolders.pop()
	) {
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			// Removed or unreadable since it was listed.
			continue;
		}

		for (const entry of entries) {
			const path = `${current}/${entry.name}`;
			if (entry.isDirectory() && !isSkippedFolder(entry.name)) {
				pendingFolders.push(path);
			} else if (
				entry.isFile() &&
				READ_BY_TYPESCRIPT_PATTERN.test(entry.name)
			) {
				files.push(path);
			}
		}
	}
	return files;
};
