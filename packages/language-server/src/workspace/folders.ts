import * as fs from "node:fs/promises";
import {
	isInside,
	isWalkedFolder,
	normalizePath,
	type SalesforceProject,
	scanWorkspace,
	WorkspaceModel,
} from "@tatzeroko/core";
import {
	type KnownPaths,
	knownFilesBelow,
	loadScan,
	refreshFile,
} from "./indexing";
import { forgetOpenDocument } from "./open-documents";
import { removeRustFile, rustLayout } from "./rust-semantic";
import { schedulePublish } from "./schedule";
import { setIndexing } from "./status";
import type { WorkspaceContext, WorkspaceState } from "./types";

/** True when a path lies at or below one of the workspace's roots. */
const isBelowRoots = (roots: ReadonlyArray<string>, path: string): boolean =>
	roots.some((root) => path === root || isInside(path, root));

/** Error codes of a path that does not exist, or lies below a file. */
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** True unless the path is known not to exist; an unreadable one is kept. */
const mayExist = async (path: string): Promise<boolean> => {
	try {
		await fs.lstat(path);
		return true;
	} catch (error) {
		return !MISSING_CODES.has((error as NodeJS.ErrnoException).code ?? "");
	}
};

/**
 * Forgets known files outside a folder that share a name with files just
 * found in it and no longer exist on disk. An editor does not always report
 * where a moved folder came from: VS Code on Linux has reported a component
 * moved back only as created at its new place. Its files then stood at both
 * places, and a name found twice gives no answer. Only files of the same name
 * are checked, so the cost follows what the folder brought.
 */
const forgetMissingNamesakes = async (
	context: WorkspaceContext,
	folder: string,
	found: ReadonlySet<string>,
): Promise<void> => {
	const names = new Set([...found].map(baseName));
	// One pass over every known file, the name first: about 1 ms on NPSP.
	const namesakes: string[] = [];
	for (const file of context.state.workspace.paths()) {
		if (names.has(baseName(file)) && !isInside(file, folder)) {
			namesakes.push(file);
		}
	}
	for (const file of namesakes) {
		if (!(await mayExist(file))) {
			await refreshFile(context, file);
		}
	}
};

/** True for a folder on disk; a link to one is not walked, as by a scan. */
const isFolderOnDisk = async (path: string): Promise<boolean> => {
	try {
		return (await fs.lstat(path)).isDirectory();
	} catch {
		return false;
	}
};

/**
 * True when a changed path may be a folder a scan would walk. Editors report
 * a folder created, moved or deleted once, not each file in it, and its name
 * may look like a file's, such as `classes.bak`.
 */
export const mayBeFolder = (
	state: WorkspaceState,
	known: KnownPaths,
	path: string,
): boolean =>
	known.folders.has(path) ||
	(!known.files.has(path) &&
		state.roots.some((root) => isWalkedFolder(root, path)));

/**
 * How a folder was brought into step: without reading it, as it is gone or
 * not walked; by reading files from it; or not at all, as it holds a project
 * manifest, so the projects may have changed and only a full scan can tell.
 */
export type FolderSync = "nothing-read" | "loaded" | "needs-rescan";

/**
 * Brings a folder that changed on disk into step: its known files are
 * forgotten when it is gone, and otherwise what a scan finds in it is indexed
 * and what it no longer holds is forgotten, as are files of the same names
 * elsewhere that are gone from disk. Only that folder is read. A path that is
 * not a folder a scan walks changes nothing. Must run inside the task queue.
 */
export const syncFolder = async (
	context: WorkspaceContext,
	folder: string,
	known: KnownPaths,
): Promise<FolderSync> => {
	const { state } = context;
	const knownFiles = known.folders.has(folder)
		? knownFilesBelow(state, folder)
		: [];

	const isWalked =
		state.roots.some((root) => isWalkedFolder(root, folder)) &&
		(await isFolderOnDisk(folder));
	if (!isWalked) {
		for (const file of knownFiles) {
			await refreshFile(context, file);
		}
		return "nothing-read";
	}

	const scan = await scanWorkspace([folder]);
	if (scan.model.projects.length > 0) {
		return "needs-rescan";
	}

	const scannedFiles = new Set([
		...scan.apexFiles,
		...scan.lwcFiles,
		...scan.sobjectFiles,
		...scan.linkFiles,
	]);
	for (const file of knownFiles) {
		if (!scannedFiles.has(file)) {
			await refreshFile(context, file);
		}
	}

	await loadScan(
		context,
		state.workspace,
		scan,
		(file) => isInside(file, folder),
		() => undefined,
	);
	await forgetMissingNamesakes(context, folder, scannedFiles);
	schedulePublish(context);
	return "loaded";
};

/**
 * Follows workspace folders added or removed after start. A removed folder's
 * files and projects are forgotten, unless another folder still holds them;
 * only an added folder is scanned, unless another folder already holds it.
 * Must run inside the task queue.
 */
export const changeWorkspaceFolders = async (
	context: WorkspaceContext,
	added: ReadonlyArray<string>,
	removed: ReadonlyArray<string>,
): Promise<void> => {
	const { state } = context;
	const removedRoots = new Set(removed.map(normalizePath));
	const keptRoots = state.roots.filter((root) => !removedRoots.has(root));
	const addedRoots = [...new Set(added.map(normalizePath))].filter(
		(root) => !keptRoots.includes(root),
	);
	// Already indexed through a folder that holds it.
	const rootsToScan = addedRoots.filter(
		(root) => !isBelowRoots(keptRoots, root),
	);
	state.roots = [...keptRoots, ...addedRoots];

	for (const file of [...state.workspace.paths()]) {
		if (!isBelowRoots(state.roots, file)) {
			removeRustFile(state, file);
			state.workspace.remove(file);
		}
	}
	for (const file of [...state.rustApexFiles]) {
		if (!isBelowRoots(state.roots, file)) {
			state.rustApexFiles.delete(file);
		}
	}
	for (const file of state.openDocuments.keys()) {
		if (!isBelowRoots(state.roots, file)) {
			forgetOpenDocument(context, file);
			state.openDocuments.delete(file);
			state.openDocumentVersions.delete(file);
		}
	}

	setIndexing(context, true);
	try {
		const scans = await Promise.all(
			rootsToScan.map((root) => scanWorkspace([root])),
		);
		const projects = new Map<string, SalesforceProject>();
		for (const project of state.workspace.model.projects) {
			if (isBelowRoots(state.roots, project.root)) {
				projects.set(project.root, project);
			}
		}
		for (const scan of scans) {
			for (const project of scan.model.projects) {
				projects.set(project.root, project);
			}
		}
		state.workspace.setModel(new WorkspaceModel(projects.values()));
		state.rustSemantic?.workspace?.setLayout(rustLayout(state.workspace.model));

		for (const [index, scan] of scans.entries()) {
			const root = rootsToScan[index];
			await loadScan(
				context,
				state.workspace,
				scan,
				(file) => isInside(file, root),
				() => undefined,
			);
		}
	} finally {
		setIndexing(context, false);
	}

	schedulePublish(context);
};
