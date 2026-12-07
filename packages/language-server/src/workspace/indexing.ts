import * as fs from "node:fs/promises";
import {
	isInside,
	isNamedByPath,
	namedKindOf,
	SemanticWorkspace,
	scanWorkspace,
} from "@tatzeroko/core";
import { schedulePublish } from "./schedule";
import { setIndexing } from "./status";
import type { WorkspaceContext, WorkspaceState } from "./types";
import { publishTypings } from "./typings";

/** Files read at once while loading, to bound open file handles and memory. */
const READ_CONCURRENCY = 32;

/** Paths that end in an extension are taken to be files, not folders. */
const FILE_EXTENSION_PATTERN = /\.\w+$/;

/** Read errors that mean there is no file at the path. */
const NOT_A_FILE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

type ReadText = (file: string) => Promise<string | undefined>;

/**
 * Unsaved editor text of a file, or else its text on disk. Undefined when no
 * file exists at the path; other read failures, such as a missing permission,
 * are thrown, so that they are not taken for a deletion.
 */
const readExistingText = async (
	state: WorkspaceState,
	file: string,
): Promise<string | undefined> => {
	const openText = state.openDocuments.get(file);
	if (openText !== undefined) {
		return openText;
	}

	try {
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if (NOT_A_FILE_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
			return undefined;
		}
		throw error;
	}
};

/**
 * Text for answering a question or loading a scan, as `readExistingText`
 * gives it. A file that cannot be read counts as no text: it then gives no
 * answer, or is left out of a fresh scan. Such a failure is logged with its
 * code once, until `unreadableFiles` forgets the file.
 */
export const readText = async (
	{ options, state }: WorkspaceContext,
	file: string,
): Promise<string | undefined> => {
	try {
		const text = await readExistingText(state, file);
		state.unreadableFiles.delete(file);
		return text;
	} catch (error) {
		if (!state.unreadableFiles.has(file)) {
			state.unreadableFiles.add(file);
			const code = (error as NodeJS.ErrnoException).code ?? String(error);
			options.log?.(`[tatzeroko] cannot read ${file}: ${code}`);
		}
		return undefined;
	}
};

/**
 * Forgets logged read failures at or below a path that changed on disk, so a
 * failure after the change is logged again and a deleted path is not kept.
 */
export const forgetReadFailures = (
	state: WorkspaceState,
	path: string,
): void => {
	for (const file of state.unreadableFiles) {
		if (file === path || isInside(file, path)) {
			state.unreadableFiles.delete(file);
		}
	}
};

/**
 * Replaces the semantic workspace with a fresh scan, reporting indexing state
 * while it runs. Read failures logged before are forgotten, as the scan reads
 * every file again. Must run inside the task queue.
 */
export const rescan = async (context: WorkspaceContext): Promise<void> => {
	const startedAt = performance.now();
	context.state.unreadableFiles.clear();
	setIndexing(context, true);

	try {
		await indexWorkspace(context, startedAt);
	} finally {
		setIndexing(context, false);
	}
};

/**
 * Loads a scan in two stages. Files that declarations depend on load first;
 * the new workspace then becomes current and its declarations are published,
 * so navigation and typings work before the remaining metadata references,
 * which nothing published depends on, have loaded.
 */
const indexWorkspace = async (
	context: WorkspaceContext,
	startedAt: number,
): Promise<void> => {
	const { options, state } = context;
	const read: ReadText = (file) => readText(context, file);

	const scan = await scanWorkspace(options.roots);
	const workspace = new SemanticWorkspace();
	workspace.setModel(scan.model);

	const declarationFiles = [
		...scan.apexFiles,
		...scan.lwcFiles,
		...scan.sobjectFiles,
		// Labels and the like are declarations too, so they load first.
		...scan.linkFiles.filter((file) => namedKindOf(file) !== undefined),
	];
	await loadFiles(workspace, declarationFiles, read);

	// Editors may have changed files while they were read from disk.
	for (const [file, text] of state.openDocuments) {
		workspace.update(file, text);
	}

	state.workspace = workspace;
	publishTypings(context);
	const declarationsMs = Math.round(performance.now() - startedAt);

	const loaded = new Set(declarationFiles);
	const remainingFiles = scan.linkFiles.filter((file) => !loaded.has(file));
	await loadFiles(workspace, remainingFiles, read);

	state.lastScan = {
		files: declarationFiles.length + remainingFiles.length,
		declarationsMs,
		totalMs: Math.round(performance.now() - startedAt),
	};
};

/**
 * Reads files into a workspace in batches of {@link READ_CONCURRENCY}.
 * Files whose path alone declares them are indexed without being read.
 */
const loadFiles = async (
	workspace: SemanticWorkspace,
	files: ReadonlyArray<string>,
	read: ReadText,
): Promise<void> => {
	for (let start = 0; start < files.length; start += READ_CONCURRENCY) {
		const batch = files.slice(start, start + READ_CONCURRENCY);
		const texts = await Promise.all(
			batch.map((file) => (isNamedByPath(file) ? "" : read(file))),
		);

		for (const [index, text] of texts.entries()) {
			if (text !== undefined) {
				workspace.update(batch[index], text);
			}
		}
	}
};

/** True when a project root lies at or below `folder`. */
export const hasProjectBelow = (
	state: WorkspaceState,
	folder: string,
): boolean =>
	state.workspace.model.projects.some(({ root }) => isInside(root, folder));

/**
 * Known files inside a folder. Editors report a deleted folder only once, not
 * each file in it.
 */
export const knownFilesBelow = (
	state: WorkspaceState,
	folder: string,
): string[] => {
	// Files have their own events, and this is a scan over every known path.
	if (FILE_EXTENSION_PATTERN.test(folder)) {
		return [];
	}

	return [...state.workspace.paths()].filter((file) => isInside(file, folder));
};

/**
 * Re-reads a file, or every known file below a folder, into the current
 * workspace, removing what no longer exists. A file that exists but cannot be
 * read keeps what was indexed for it, and the failure is thrown for the queue
 * to log. Must run inside the task queue.
 */
export const refresh = async (
	context: WorkspaceContext,
	file: string,
): Promise<void> => {
	const { state } = context;

	for (const knownFile of knownFilesBelow(state, file)) {
		await refresh(context, knownFile);
	}

	const text = await readExistingText(state, file);
	if (text === undefined) {
		state.workspace.remove(file);
	} else {
		state.workspace.update(file, text);
	}

	schedulePublish(context);
};
