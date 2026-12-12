import { existsSync, readFileSync } from "node:fs";
import type { ProjectTypings } from "@tatzeroko/core";
import { createConfigOverlay, parseJsonc } from "./config";
import { recordCreatedFolders } from "./created-folders";
import {
	createNativeApi,
	type NativeApi,
	type NativeProject,
	type NativeSnapshot,
} from "./native-api";
import type {
	NativeOverlayOptions,
	NativeSession,
	OverlayContext,
} from "./types";
import { createVirtualFileSystem } from "./virtual-fs";

/** What one snapshot update tells TypeScript 7 about files. */
type FileChanges =
	| {
			readonly changed?: ReadonlyArray<string>;
			readonly created?: ReadonlyArray<string>;
			readonly deleted?: ReadonlyArray<string>;
	  }
	| { readonly invalidateAll: true };

/**
 * The compiler's project for a config file, from a snapshot that includes
 * every change since the last one. Starts a session for the config on first
 * use.
 *
 * Only one session is kept up to date: when declarations change or a new
 * session starts, the others are closed rather than invalidated, as they are
 * cheap to start again.
 *
 * The new snapshot replaces the session's previous one, which is then
 * released: queries run one at a time, so no other query still reads it. A
 * query abandoned after a timeout may still run, but its session was closed.
 *
 * Undefined when the sessions are closed while it runs, after a timeout, new
 * modules or disposal, so that no answer comes from a session that no longer
 * counts and no session is kept that was started for one.
 */
export const getProject = async (
	context: OverlayContext,
	configFile: string,
	typings: ProjectTypings,
): Promise<NativeProject | undefined> => {
	const { state } = context;
	const generation = state.generation;

	let session = state.sessions.get(configFile);
	const isNewSession = session === undefined;
	if (!session) {
		const api = await startSession(context, configFile, typings);
		if (!api) {
			return undefined;
		}
		if (state.generation !== generation) {
			closeApi(api);
			return undefined;
		}
		session = { api };
		state.sessions.set(configFile, session);
	}

	const shouldInvalidateAll = isNewSession || state.isStale;
	if (shouldInvalidateAll) {
		closeOtherSessions(context, configFile);
	}

	await recordCreatedFolders(state, isNewSession);
	if (state.generation !== generation) {
		return undefined;
	}

	// Taken before the await: changes that arrive during it belong to the next
	// snapshot. A failure closes every session and marks them stale, so the
	// next snapshot starts from scratch and nothing taken here is lost.
	const changed = [...state.changedFiles];
	const created = [...state.createdFiles];
	const deleted = [...state.deletedFiles];
	state.changedFiles.clear();
	state.createdFiles.clear();
	state.deletedFiles.clear();
	state.isStale = false;

	const updates = snapshotUpdates(shouldInvalidateAll, isNewSession, {
		changed,
		created,
		deleted,
		openOnlyFiles: isNewSession
			? openFilesMissingOnDisk(context, typings.root)
			: [],
	});
	for (const [index, fileChanges] of updates.entries()) {
		const snapshot = await session.api.updateSnapshot({
			...(isNewSession && index === 0 ? { openProjects: [configFile] } : {}),
			fileChanges,
		});
		// The session was closed meanwhile. Closing stops its server, which
		// frees this snapshot too, even if it arrived after the close.
		if (state.generation !== generation) {
			return undefined;
		}

		const replaced = session.snapshot;
		session.snapshot = snapshot;
		if (replaced && replaced !== snapshot) {
			const released = await releaseSnapshot(context.options, replaced);
			// Closing the session meanwhile also disposed the new snapshot.
			if (state.generation !== generation) {
				return undefined;
			}
			if (!released) {
				// Its server still holds the snapshot. Close the session once
				// this request has answered, so that a server which keeps
				// refusing releases cannot accumulate them.
				session.releaseFailed = true;
			}
		}
	}

	return session.snapshot?.getProject(configFile);
};

/**
 * The updates that bring a session up to date, in order.
 *
 * Deletions come first, in their own update: TypeScript 7 applies a deleted
 * folder after files created in it. `invalidateAll` rereads every file the
 * session knows but adds none, so files created meanwhile are reported before
 * it. A new session reads every file on disk, and is then told of open files
 * that exist only in an editor.
 */
const snapshotUpdates = (
	shouldInvalidateAll: boolean,
	isNewSession: boolean,
	changes: {
		readonly changed: ReadonlyArray<string>;
		readonly created: ReadonlyArray<string>;
		readonly deleted: ReadonlyArray<string>;
		readonly openOnlyFiles: ReadonlyArray<string>;
	},
): ReadonlyArray<FileChanges> => {
	const { changed, created, deleted, openOnlyFiles } = changes;

	if (isNewSession) {
		return openOnlyFiles.length > 0
			? [
					{ invalidateAll: true },
					{ changed: openOnlyFiles, created: openOnlyFiles },
				]
			: [{ invalidateAll: true }];
	}
	if (shouldInvalidateAll) {
		return created.length > 0
			? [{ created }, { invalidateAll: true }]
			: [{ invalidateAll: true }];
	}

	const updates: FileChanges[] = deleted.length > 0 ? [{ deleted }] : [];
	if (changed.length > 0 || updates.length === 0) {
		updates.push({ changed, ...(created.length > 0 ? { created } : {}) });
	}
	return updates;
};

/** Open files of a project that are not on disk, such as one deleted there. */
const openFilesMissingOnDisk = (
	{ options }: OverlayContext,
	projectRoot: string,
): string[] =>
	(options.openFiles?.() ?? []).filter(
		(file) => file.startsWith(`${projectRoot}/`) && !existsSync(file),
	);

/**
 * Releases a snapshot no query reads any more. A failure leaves it with the
 * server until the session closes, which does not affect answers from newer
 * snapshots. The failure is reported, so that the caller can close the
 * session rather than let a server which keeps refusing releases retain one
 * snapshot per request. It is logged unless the session already logged one.
 *
 * True when the snapshot was released.
 */
const releaseSnapshot = async (
	options: NativeOverlayOptions,
	snapshot: NativeSnapshot,
	logFailure = true,
): Promise<boolean> => {
	try {
		await snapshot.dispose();
		return true;
	} catch (error) {
		if (logFailure) {
			options.log?.(
				`[tatzeroko] TypeScript 7: could not release a snapshot: ${String(error)}`,
			);
		}
		return false;
	}
};

/**
 * Starts a compiler session whose config maps Tatzeroko's modules to their
 * virtual declarations. Undefined when TypeScript 7 is unusable or the config
 * cannot be read.
 */
const startSession = async (
	{ options, state }: OverlayContext,
	configFile: string,
	typings: ProjectTypings,
): Promise<NativeApi | undefined> => {
	let configOverlay: string | undefined;

	const fileSystem = createVirtualFileSystem({
		state,
		projectRoot: typings.root,
		configFile,
		getConfigOverlay: () => configOverlay,
		openText: options.openText,
		openFiles: () => options.openFiles?.() ?? [],
	});
	const api = await createNativeApi(
		options.typescript,
		typings.root,
		fileSystem,
	);
	if (!api) {
		return undefined;
	}

	try {
		// The overlay does not exist yet, so this parses the user's config as it
		// is on disk, with paths resolved the way TypeScript resolves them.
		const { options: parsedOptions } = await api.parseConfigFile(configFile);

		const userConfig = parseJsonc(readFileSync(configFile, "utf8"));
		if (!userConfig) {
			closeApi(api);
			return undefined;
		}

		configOverlay = createConfigOverlay(
			userConfig,
			typings,
			parsedOptions.paths,
		);
		return api;
	} catch (error) {
		closeApi(api);
		throw error;
	}
};

/**
 * Frees a session the overlay no longer uses: its newest snapshot first, then
 * its server. The snapshot is released here rather than left to `api.close()`,
 * which neither the caller awaits nor checks: a close that is slow or never
 * settles must not keep the snapshot's project, symbol and type registries
 * alive, once per session the overlay has replaced.
 */
const closeSession = (
	{ options }: OverlayContext,
	session: NativeSession,
): void => {
	const snapshot = session.snapshot;
	session.snapshot = undefined;
	void (async () => {
		try {
			if (snapshot) {
				// A release this session's server already refused was logged
				// then; closing is the answer to it, and its own attempt adds
				// no line.
				await releaseSnapshot(
					options,
					snapshot,
					session.releaseFailed !== true,
				);
			}
		} finally {
			// Closing is best effort: the session is abandoned either way.
			await session.api.close().catch(() => undefined);
		}
	})().catch(() => undefined);
};

/** Stops a session's server. For an api that never got a session of its own. */
const closeApi = (api: NativeApi) => {
	// Closing is best effort: the session is abandoned either way.
	void api.close().catch(() => undefined);
};

const closeOtherSessions = (context: OverlayContext, configFile: string) => {
	const { state } = context;
	for (const [otherConfigFile, session] of state.sessions) {
		if (otherConfigFile !== configFile) {
			state.sessions.delete(otherConfigFile);
			closeSession(context, session);
		}
	}
};

/**
 * Closes every session. The next query starts afresh, and work still running
 * against a closed session finds the generation changed.
 */
export const closeAllSessions = (context: OverlayContext): void => {
	const { state } = context;
	const sessions = [...state.sessions.values()];
	state.sessions.clear();
	for (const session of sessions) {
		closeSession(context, session);
	}
	state.isStale = true;
	state.generation++;
};
