import * as fs from "node:fs/promises";
import {
	HostWorkspace,
	isInside,
	isNamedByPath,
	namedKindOf,
	scanWorkspace,
	type WorkspaceScan,
} from "@tatzeroko/core";
import type { ApexDocuments, SemanticWorkspace } from "@tatzeroko/native";
import { schedulePublish } from "./schedule";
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

	const scan = await scanWorkspace(state.roots);
	const { workspace, engine } = createWorkspace(context);
	let declarationsMs = 0;
	let files: number;
	try {
		workspace.setModel(scan.model);

		files = await loadScan(
			context,
			workspace,
			scan,
			() => true,
			() => {
				// Org snapshots belong to the service, which gives them only to
				// the current workspace. They are copied as the workspace becomes
				// current, in the same step, so none set or cleared while it
				// loaded is missed.
				for (const [root, snapshot] of state.schemaSnapshots) {
					workspace.setSchemaSnapshot(root, snapshot);
				}
				replaceWorkspace(state, workspace, engine);
				publishTypings(context);
				declarationsMs = Math.round(performance.now() - startedAt);
			},
		);
	} finally {
		if (state.workspace !== workspace) {
			engine?.dispose();
		}
	}

	state.lastScan = {
		files,
		declarationsMs,
		totalMs: Math.round(performance.now() - startedAt),
	};
};

/**
 * An empty workspace over a new Apex engine. When the backend cannot make
 * one, the workspace answers everything but Apex, and the status says why.
 */
const createWorkspace = (
	context: WorkspaceContext,
): {
	readonly workspace: HostWorkspace;
	readonly engine?: SemanticWorkspace;
} => {
	const { apex, crossProjectApex, lwcTemplateNavigation } = context.options;
	const bare = () => new HostWorkspace(undefined, { lwcTemplateNavigation });
	if (!apex || "failure" in apex) {
		return { workspace: bare() };
	}

	try {
		let engine: SemanticWorkspace | undefined;
		const workspace = new HostWorkspace(
			(schema) => {
				engine = apex.runtime.createSemanticWorkspace(schema);
				return engine;
			},
			{ crossProjectApex, lwcTemplateNavigation },
		);
		context.state.apexFailure = undefined;
		return { workspace, ...(engine ? { engine } : {}) };
	} catch (error) {
		recordApexFailure(context, error);
		return { workspace: bare() };
	}
};

/**
 * Makes a workspace the current one. The engine it replaces is freed once the
 * searches still reading it have ended.
 */
const replaceWorkspace = (
	state: WorkspaceState,
	workspace: HostWorkspace,
	engine: SemanticWorkspace | undefined,
): void => {
	const previous = state.engine;
	state.workspace = workspace;
	if (workspace.apex) {
		state.engine = engine;
	} else {
		// It failed while the scan loaded, and was stopped but not freed: the
		// workspace was not current then. No search has read it.
		state.engine = undefined;
		engine?.dispose();
	}
	if (previous) {
		void Promise.allSettled(state.searches).then(() => previous.dispose());
	}
};

/**
 * Loads a scan's files into a workspace in two stages: files declarations
 * depend on, with the text of open editors `isScanned` accepts over them, then
 * the remaining metadata references, which nothing published depends on.
 * `onDeclarationsLoaded` runs between the stages, unless the service was
 * disposed during the first. Returns how many files were loaded.
 */
export const loadScan = async (
	context: WorkspaceContext,
	workspace: HostWorkspace,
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
	// A service disposed while it read takes nothing more: a fresh workspace
	// is then never made current, and its engine is freed.
	if (context.state.isDisposed) {
		return declarationFiles.length;
	}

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
 * Reads files into a workspace in batches of {@link READ_CONCURRENCY}, in
 * order. The next batch is read while one is indexed, so the disk and the
 * indexes work at the same time; at most one batch is read ahead.
 * Files whose path alone declares them are indexed without being read. An
 * open document's text, as it is once its batch has been read, wins over
 * what was read: the editor may have changed it meanwhile. Nothing is
 * read once the service is disposed, and nothing read after it is indexed.
 */
const loadFiles = async (
	context: WorkspaceContext,
	workspace: HostWorkspace,
	files: ReadonlyArray<string>,
	read: ReadText,
): Promise<void> => {
	const { state } = context;
	const { openDocuments } = state;
	// `read` never rejects; every batch started is awaited before this
	// returns, so no read outlives the task that loads the files.
	const readBatch = (start: number) =>
		Promise.all(
			files
				.slice(start, start + READ_CONCURRENCY)
				.map((file) => (isNamedByPath(file) ? "" : read(file))),
		);

	let nextTexts =
		files.length > 0 && !state.isDisposed ? readBatch(0) : undefined;
	for (let start = 0; nextTexts; start += READ_CONCURRENCY) {
		const texts = await nextTexts;
		// Disposal can only happen while this waits.
		if (state.isDisposed) {
			return;
		}
		const following = start + READ_CONCURRENCY;
		nextTexts = following < files.length ? readBatch(following) : undefined;

		const batch = files.slice(start, following);
		const loaded: [string, string][] = [];
		for (const [index, textRead] of texts.entries()) {
			const file = batch[index];
			const text = openDocuments.get(file) ?? textRead;
			if (text !== undefined) {
				loaded.push([file, text]);
			}
		}
		try {
			updateFiles(context, workspace, loaded);
		} catch (error) {
			await nextTexts;
			throw error;
		}
	}
};

/**
 * Gives loaded texts to a workspace. When its Apex engine fails, Apex is not
 * answered until a rescan starts a new one; the other files are indexed.
 */
export const updateFiles = (
	context: WorkspaceContext,
	workspace: HostWorkspace,
	files: ReadonlyArray<readonly [string, string]>,
): void => {
	try {
		workspace.updateAll(files);
	} catch (error) {
		if (!workspace.apex) {
			throw error;
		}
		stopApex(context, workspace, error);
		workspace.updateAll(files);
	}
};

/**
 * Asks the current workspace something its Apex engine may answer. When the
 * engine fails, there is no answer, and it is stopped.
 */
export const answerApex = <Answer>(
	context: WorkspaceContext,
	ask: () => Answer,
): Answer | undefined => {
	const { workspace } = context.state;
	try {
		return ask();
	} catch (error) {
		if (!workspace.apex) {
			throw error;
		}
		stopApex(context, workspace, error);
		return undefined;
	}
};

/**
 * Stops a workspace's Apex engine after a failure, and reports it. For the
 * current workspace, the engine is freed and the document store replaced:
 * the failure may have left the store half-changed, and in WebAssembly it
 * shared the engine's memory. A workspace a scan is loading is not current
 * yet, and the scan frees its engine; the store is replaced only when it
 * refuses calls (see {@link replaceRefusingDocuments}). Open documents enter
 * a new store with their next change.
 */
export const stopApex = (
	context: WorkspaceContext,
	workspace: HostWorkspace,
	error: unknown,
): void => {
	const { state } = context;
	workspace.stopApex();
	const isCurrent = workspace === state.workspace;
	if (isCurrent) {
		state.engine?.dispose();
		state.engine = undefined;
	}
	recordApexFailure(context, error);
	if (isCurrent) {
		replaceDocuments(context);
	} else {
		replaceRefusingDocuments(context);
	}
};

/**
 * Replaces the store of open documents when it refuses calls: after a
 * WebAssembly trap discarded the instance it shared with a failed engine, or
 * a native panic in a call that read it. A store that still answers is kept;
 * a failure that did not reach it left it as it was.
 */
export const replaceRefusingDocuments = (context: WorkspaceContext): void => {
	const { documents } = context.state;
	if (documents && !acceptsCalls(documents)) {
		replaceDocuments(context);
	}
};

const replaceDocuments = ({ options, state }: WorkspaceContext): void => {
	if (
		!state.documents ||
		!options.apex ||
		!("createDocuments" in options.apex)
	) {
		return;
	}
	state.documents.dispose();
	state.documents = undefined;
	try {
		state.documents = options.apex.createDocuments();
	} catch (storeError) {
		options.log?.(
			`[tatzeroko] no Apex document store after the failure; open documents are read whole: ${storeError instanceof Error ? storeError.message : String(storeError)}`,
		);
	}
};

/** Whether a store answers; one in a discarded instance throws. */
const acceptsCalls = (documents: ApexDocuments): boolean => {
	try {
		void documents.size;
		return true;
	} catch {
		return false;
	}
};

const recordApexFailure = (
	{ options, state }: WorkspaceContext,
	error: unknown,
): void => {
	state.apexFailure = error instanceof Error ? error.message : String(error);
	options.log?.(
		`[tatzeroko] the ${options.apex?.name} Apex engine failed; Apex is not answered: ${state.apexFailure}`,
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
 * for it, and the failure is thrown for the queue to log. When the Apex engine
 * fails on the change, a rescan starts a new one. Must run inside the task
 * queue.
 */
export const refreshFile = async (
	context: WorkspaceContext,
	file: string,
): Promise<void> => {
	const { state } = context;

	const textRead = await readExistingText(state, file);
	// The editor may have opened or changed the file while it was read.
	const text = state.openDocuments.get(file) ?? textRead;
	const hadApex = state.engine !== undefined;
	if (text === undefined) {
		removeFile(context, file);
	} else {
		updateFiles(context, state.workspace, [[file, text]]);
	}

	// A failed engine is replaced once: when it fails in the scan too, there
	// is none left to fail here, and Apex stays unanswered.
	if (hadApex && !state.engine) {
		await rescan(context);
	}

	schedulePublish(context);
};

/** Forgets a file of the current workspace. */
export const removeFile = (context: WorkspaceContext, file: string): void => {
	const { workspace } = context.state;
	try {
		workspace.remove(file);
	} catch (error) {
		if (!workspace.apex) {
			throw error;
		}
		stopApex(context, workspace, error);
		workspace.remove(file);
	}
};
