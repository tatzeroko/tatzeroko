import * as fs from "node:fs/promises";
import {
	isApexFile,
	isInside,
	isNamedByPath,
	namedKindOf,
	SemanticWorkspace,
	scanWorkspace,
	type WorkspaceScan,
} from "@tatzeroko/core";
import {
	removeRustFile,
	rustLayout,
	updateRustFiles,
	updateRustMetadata,
	updateRustSourceMetadata,
} from "./rust-semantic";
import { enqueue, schedulePublish } from "./schedule";
import { setIndexing } from "./status";
import type { WorkspaceContext, WorkspaceState } from "./types";
import { publishTypings } from "./typings";

/** Files read at once while loading, to bound open file handles and memory. */
const READ_CONCURRENCY = 32;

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
	context.state.indexingMetrics = {
		scanMs: 0,
		sourceReadMs: 0,
		typeScriptIndexMs: 0,
		rustIndexMs: 0,
		rustMetadataMs: 0,
	};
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
	const { state } = context;

	const scanStarted = performance.now();
	const scan = await scanWorkspace(state.roots);
	state.indexingMetrics.scanMs = performance.now() - scanStarted;

	const typeScriptConstructionStarted = performance.now();
	const workspace = new SemanticWorkspace();
	workspace.setModel(scan.model);
	state.indexingMetrics.typeScriptIndexMs +=
		performance.now() - typeScriptConstructionStarted;
	const previousRustWorkspace = state.rustSemantic?.workspace;
	if (state.rustSemantic && !state.rustSemantic.backend.failure) {
		const rustConstructionStarted = performance.now();
		try {
			state.rustSemantic.workspace = state.rustSemantic.backend.createWorkspace(
				scan.model.projects[0]?.root ?? state.roots[0] ?? "",
				rustLayout(scan.model),
				state.rustSemantic.runtime,
			);
		} catch (error) {
			state.rustSemantic.failure =
				error instanceof Error ? error.message : String(error);
			state.rustSemantic.workspace = undefined;
		}
		state.indexingMetrics.rustIndexMs +=
			performance.now() - rustConstructionStarted;
	}
	previousRustWorkspace?.dispose();
	// Org snapshots belong to the service, not to one workspace instance.
	for (const [root, snapshot] of state.schemaSnapshots) {
		workspace.setSchemaSnapshot(root, snapshot);
		updateRustMetadata(state, root, snapshot);
	}

	let declarationsMs = 0;
	const files = await loadScan(
		context,
		workspace,
		scan,
		() => true,
		() => {
			state.workspace = workspace;
			publishTypings(context);
			declarationsMs = Math.round(performance.now() - startedAt);
		},
	);

	state.lastScan = {
		files,
		declarationsMs,
		totalMs: Math.round(performance.now() - startedAt),
		scanMs: state.indexingMetrics.scanMs,
		sourceReadMs: state.indexingMetrics.sourceReadMs,
		typeScriptIndexMs: state.indexingMetrics.typeScriptIndexMs,
		rustIndexMs: state.indexingMetrics.rustIndexMs,
		rustMetadataMs: state.indexingMetrics.rustMetadataMs,
	};
};

/**
 * Loads a scan's files into a workspace in two stages: files declarations
 * depend on, with the text of open editors `isScanned` accepts over them, then
 * the remaining metadata references, which nothing published depends on.
 * `onDeclarationsLoaded` runs between the stages. Returns how many files were
 * loaded.
 */
export const loadScan = async (
	context: WorkspaceContext,
	workspace: SemanticWorkspace,
	scan: WorkspaceScan,
	isScanned: (file: string) => boolean,
	onDeclarationsLoaded: () => void,
): Promise<number> => {
	const read: ReadText = (file) => readText(context, file);

	const declarationFiles = [
		...scan.apexFiles,
		...scan.lwcFiles,
		...scan.sobjectFiles,
		// Labels and the like are declarations too, so they load first.
		...scan.linkFiles.filter((file) => namedKindOf(file) !== undefined),
	];
	await loadFiles(context, workspace, declarationFiles, read);

	// Editors may have changed files while they were read from disk, or hold
	// files not saved there yet.
	updateFiles(
		context,
		workspace,
		[...context.state.openDocuments].filter(([file]) => isScanned(file)),
	);
	onDeclarationsLoaded();

	const loaded = new Set(declarationFiles);
	const remainingFiles = scan.linkFiles.filter((file) => !loaded.has(file));
	await loadFiles(context, workspace, remainingFiles, read);

	return declarationFiles.length + remainingFiles.length;
};

/**
 * Reads files into a workspace in batches of {@link READ_CONCURRENCY}.
 * Files whose path alone declares them are indexed without being read. An
 * open document's text, as it is once its batch has been read, wins over
 * what was read: the editor may have changed it meanwhile.
 */
const loadFiles = async (
	context: WorkspaceContext,
	workspace: SemanticWorkspace,
	files: ReadonlyArray<string>,
	read: ReadText,
): Promise<void> => {
	const { openDocuments } = context.state;
	for (let start = 0; start < files.length; start += READ_CONCURRENCY) {
		const batch = files.slice(start, start + READ_CONCURRENCY);
		const sourceReadStarted = performance.now();
		const texts = await Promise.all(
			batch.map((file) => (isNamedByPath(file) ? "" : read(file))),
		);
		context.state.indexingMetrics.sourceReadMs +=
			performance.now() - sourceReadStarted;

		const loaded: [string, string][] = [];
		for (const [index, textRead] of texts.entries()) {
			const file = batch[index];
			const text = openDocuments.get(file) ?? textRead;
			if (text !== undefined) {
				loaded.push([file, text]);
			}
		}
		updateFiles(context, workspace, loaded);
	}
};

/**
 * Gives loaded texts to the workspace. A Rust semantic workspace supplies
 * declaration facts directly to the host index; otherwise the configured Apex
 * facts backend is used, with TypeScript's per-file path as the final fallback.
 * Backend failures are logged and kept for status.
 */
export const updateFiles = (
	context: WorkspaceContext,
	workspace: SemanticWorkspace,
	files: ReadonlyArray<readonly [string, string]>,
): void => {
	const hadRustWorkspace = Boolean(context.state.rustSemantic?.workspace);
	const rustFacts = updateRustFiles(context.state, files);
	const apexFileCount = files.filter(([file]) => isApexFile(file)).length;
	if (rustFacts && rustFacts.length === apexFileCount) {
		for (const [file] of files) {
			if (isApexFile(file)) {
				context.state.rustApexFiles.add(file);
			}
		}
		const hostStarted = performance.now();
		workspace.updateAllNonApex(files);
		updateRustSourceMetadata(context.state, workspace);
		context.state.indexingMetrics.typeScriptIndexMs +=
			performance.now() - hostStarted;
		return;
	}
	if (context.state.rustSemantic) {
		const hostStarted = performance.now();
		workspace.updateAllNonApex(files);
		updateRustSourceMetadata(context.state, workspace);
		context.state.indexingMetrics.typeScriptIndexMs +=
			performance.now() - hostStarted;
		if (
			hadRustWorkspace &&
			apexFileCount > 0 &&
			!context.state.rustSemantic.workspace &&
			!context.state.isIndexing &&
			!context.state.isDisposed
		) {
			void enqueue(context, () => rescan(context));
		}
		return;
	}
	if (
		hadRustWorkspace &&
		apexFileCount > 0 &&
		!context.state.rustSemantic?.workspace &&
		!context.state.isIndexing &&
		!context.state.isDisposed
	) {
		void enqueue(context, () => rescan(context));
	}

	const backend = context.options.apexFacts;
	// A disposed service's backend has stopped; a rescan can still finish.
	if (
		backend &&
		!context.state.isDisposed &&
		context.state.apexFactsFailure === undefined
	) {
		try {
			const typeScriptStarted = performance.now();
			workspace.updateAll(files, backend.extract);
			updateRustSourceMetadata(context.state, workspace);
			context.state.indexingMetrics.typeScriptIndexMs +=
				performance.now() - typeScriptStarted;
			return;
		} catch (error) {
			recordBackendFailure(context, error);
		}
	}

	const typeScriptStarted = performance.now();
	for (const [file, text] of files) {
		workspace.update(file, text);
	}
	updateRustSourceMetadata(context.state, workspace);
	context.state.indexingMetrics.typeScriptIndexMs +=
		performance.now() - typeScriptStarted;
};

/**
 * Keeps the Apex facts backend's first failure for the status and logs it;
 * TypeScript indexes Apex from then on.
 */
export const recordBackendFailure = (
	{ options, state }: WorkspaceContext,
	error: unknown,
): void => {
	state.apexFactsFailure =
		error instanceof Error ? error.message : String(error);
	options.log?.(
		`[tatzeroko] the ${options.apexFacts?.name} Apex facts backend failed; TypeScript indexes Apex from now on: ${state.apexFactsFailure}`,
	);
};

/** True when a project root lies at or below `folder`. */
export const hasProjectBelow = (
	state: WorkspaceState,
	folder: string,
): boolean =>
	state.workspace.model.projects.some(({ root }) => isInside(root, folder));

/** Known files, and every folder above one of them. */
export type KnownPaths = {
	readonly files: ReadonlySet<string>;
	readonly folders: ReadonlySet<string>;
};

/**
 * What the workspace holds, to tell a changed path's kind without the disk: a
 * deleted path is gone, and a folder's name may look like a file's, such as
 * `classes.bak`. One pass over every known path.
 */
export const knownPaths = (state: WorkspaceState): KnownPaths => {
	const files = new Set(state.workspace.paths());
	const folders = new Set<string>();
	for (const file of files) {
		let end = file.lastIndexOf("/");
		while (end > 0) {
			const folder = file.slice(0, end);
			// Its own folders were added with it.
			if (folders.has(folder)) {
				break;
			}
			folders.add(folder);
			end = file.lastIndexOf("/", end - 1);
		}
	}
	return { files, folders };
};

/**
 * Known files inside a folder. Editors report a deleted folder only once, not
 * each file in it.
 */
export const knownFilesBelow = (
	state: WorkspaceState,
	folder: string,
): string[] =>
	[...state.workspace.paths()].filter((file) => isInside(file, folder));

/**
 * Re-reads a file into the current workspace, or removes it when it no longer
 * exists. An open document's text, as it is once the file has been read, wins
 * over the disk. A file that exists but cannot be read keeps what was indexed
 * for it, and the failure is thrown for the queue to log. Must run inside the
 * task queue.
 */
export const refreshFile = async (
	context: WorkspaceContext,
	file: string,
): Promise<void> => {
	const { state } = context;

	const textRead = await readExistingText(state, file);
	// The editor may have opened or changed the file while it was read.
	const text = state.openDocuments.get(file) ?? textRead;
	if (text === undefined) {
		state.workspace.remove(file);
		removeRustFile(state, file);
		state.rustApexFiles.delete(file);
	} else {
		updateFiles(context, state.workspace, [[file, text]]);
	}

	schedulePublish(context);
};
