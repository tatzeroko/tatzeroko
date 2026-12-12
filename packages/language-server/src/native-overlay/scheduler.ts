import { normalizePath } from "@tatzeroko/core";
import { findCompilerConfig } from "./config";
import type { NativeProject } from "./native-api";
import { closeAllSessions, getProject } from "./session";
import type { OverlayContext } from "./types";

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_IDLE_MS = 300000;

/** Failures in a row after which the overlay stops asking in this session. */
const MAX_CONSECUTIVE_FAILURES = 3;

type Query<T> = (
	project: NativeProject,
	file: string,
) => Promise<T | undefined>;

/**
 * Runs one query at a time against the project that owns `file`, and gives up
 * rather than block an editor.
 *
 * A query that fails or exceeds the timeout closes every session and answers
 * undefined; after {@link MAX_CONSECUTIVE_FAILURES} such failures in a row
 * the overlay answers nothing at all. A query whose sessions were closed on
 * purpose while it ran (new modules, disposal) answers undefined, as no answer
 * comes from a session that no longer counts, but is not a failure: it
 * neither counts nor resets the count, and is not logged. Such a close takes
 * precedence over a failure or timeout of the same query, which it may have
 * caused and whose session it has already replaced.
 *
 * The idle timer that closes sessions is stopped while a query runs, and
 * started again when it ends, failed or not.
 *
 * A query whose release of the previous snapshot was refused still answers
 * from its new one, then closes every session: the server kept the snapshot it
 * refused, and stopping it is the only way to free it.
 */
export const runQuery = <T>(
	context: OverlayContext,
	file: string,
	query: Query<T>,
): Promise<T | undefined> => {
	const { options, state } = context;

	const run = async (): Promise<T | undefined> => {
		if (
			state.isDisposed ||
			state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
		) {
			return undefined;
		}

		const scriptFile = normalizePath(file);
		const typings = state.projects.find(({ root }) =>
			scriptFile.startsWith(`${root}/`),
		);
		const configFile = typings && findCompilerConfig(scriptFile, typings.root);
		if (!typings || !configFile) {
			return undefined;
		}

		// Closes during the query change it: see `closeAllSessions`.
		const generation = state.generation;
		clearTimeout(state.idleTimer);
		try {
			const answer = await withTimeout(
				getProject(context, configFile, typings).then(
					(project) => project && query(project, scriptFile),
				),
				options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			);
			if (state.generation !== generation) {
				return undefined;
			}
			state.consecutiveFailures = 0;
			return answer;
		} catch (error) {
			// Closed on purpose while it ran, so the session it read is gone; the
			// next query starts a new one.
			if (state.generation !== generation) {
				return undefined;
			}
			state.consecutiveFailures++;
			options.log?.(`[tatzeroko] TypeScript 7: ${String(error)}`);
			closeAllSessions(context);
			return undefined;
		} finally {
			// A refused release left a snapshot on that session's server, where
			// only stopping the server frees it: do so once the answer is out.
			if (
				[...state.sessions.values()].some((session) => session.releaseFailed)
			) {
				closeAllSessions(context);
			}
			restartIdleTimer(context);
		}
	};

	const result = state.queue.then(run, run);
	state.queue = result.catch(() => undefined);
	return result;
};

/** Closes compiler sessions once queries stop, to release their memory. */
const restartIdleTimer = (context: OverlayContext): void => {
	const { options, state } = context;
	clearTimeout(state.idleTimer);
	if (state.isDisposed) {
		return;
	}

	state.idleTimer = setTimeout(
		() => closeAllSessions(context),
		options.idleMs ?? DEFAULT_IDLE_MS,
	);
	state.idleTimer.unref?.();
};

/**
 * Rejects when `promise` does not settle in time. The work itself is not
 * cancelled.
 */
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`no answer in ${ms} ms`)),
			ms,
		);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
