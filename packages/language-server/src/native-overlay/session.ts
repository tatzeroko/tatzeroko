import { readFileSync } from "node:fs";
import type { ProjectTypings } from "@tatzeroko/core";
import { createConfigOverlay, parseJsonc } from "./config";
import {
	createNativeApi,
	type NativeApi,
	type NativeProject,
	type NativeSnapshot,
} from "./native-api";
import type { OverlayContext, OverlayState } from "./types";
import { createVirtualFileSystem } from "./virtual-fs";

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
			closeSession(api);
			return undefined;
		}
		session = { api };
		state.sessions.set(configFile, session);
	}

	const shouldInvalidateAll = isNewSession || state.isStale;
	if (shouldInvalidateAll) {
		closeOtherSessions(state, configFile);
	}

	// Taken before the await: changes that arrive during it belong to the next
	// snapshot. A failure closes every session and marks them stale, so the
	// next snapshot starts from scratch and nothing taken here is lost.
	const changedFiles = [...state.changedFiles];
	state.changedFiles.clear();
	state.isStale = false;

	const snapshot = await session.api.updateSnapshot({
		...(isNewSession ? { openProjects: [configFile] } : {}),
		fileChanges: shouldInvalidateAll
			? { invalidateAll: true }
			: { changed: changedFiles },
	});
	// The session was closed meanwhile. Closing stops its server, which frees
	// this snapshot too, even if it arrived after the close.
	if (state.generation !== generation) {
		return undefined;
	}

	const replaced = session.snapshot;
	session.snapshot = snapshot;
	if (replaced && replaced !== snapshot) {
		await releaseSnapshot(context, replaced);
		// Closing the session meanwhile also disposed the new snapshot.
		if (state.generation !== generation) {
			return undefined;
		}
	}

	return snapshot.getProject(configFile);
};

/**
 * Releases a snapshot no query reads any more. A failure leaves it with the
 * server until the session closes, which does not affect answers from newer
 * snapshots, so it is logged and the query goes on.
 */
const releaseSnapshot = async (
	{ options }: OverlayContext,
	snapshot: NativeSnapshot,
): Promise<void> => {
	try {
		await snapshot.dispose();
	} catch (error) {
		options.log?.(
			`[tatzeroko] TypeScript 7: could not release a snapshot: ${String(error)}`,
		);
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
			closeSession(api);
			return undefined;
		}

		configOverlay = createConfigOverlay(
			userConfig,
			typings,
			parsedOptions.paths,
		);
		return api;
	} catch (error) {
		closeSession(api);
		throw error;
	}
};

/**
 * Closing disposes the session's snapshot, then stops its server, which frees
 * everything it held.
 */
const closeSession = (api: NativeApi) => {
	// Closing is best effort: the session is abandoned either way.
	void api.close().catch(() => undefined);
};

const closeOtherSessions = (state: OverlayState, configFile: string) => {
	for (const [otherConfigFile, session] of state.sessions) {
		if (otherConfigFile !== configFile) {
			state.sessions.delete(otherConfigFile);
			closeSession(session.api);
		}
	}
};

/**
 * Closes every session. The next query starts afresh, and work still running
 * against a closed session finds the generation changed.
 */
export const closeAllSessions = (state: OverlayState): void => {
	for (const session of state.sessions.values()) {
		closeSession(session.api);
	}
	state.sessions.clear();
	state.isStale = true;
	state.generation++;
};
