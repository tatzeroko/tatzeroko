import {
	expandTypings,
	normalizePath,
	type ProjectTypings,
} from "@tatzeroko/core";
import { recordDocumentOpened, recordFileChanges } from "./file-changes";
import { queryDiagnostics, queryHover, queryTypedAt } from "./queries";
import { closeAllSessions } from "./session";
import type {
	NativeOverlay,
	NativeOverlayOptions,
	OverlayContext,
} from "./types";

export type {
	FileChange,
	FileChangeKind,
	NativeOverlay,
	OriginalDefinition,
} from "./types";

/**
 * Creates an overlay that type-checks scripts with TypeScript 7 as if
 * Tatzeroko's declarations existed, without writing them anywhere.
 *
 * Compiler sessions start lazily on the first query, follow changes through
 * incremental snapshots, and close after an idle period, on failure and on
 * disposal.
 */
export const createNativeOverlay = (
	options: NativeOverlayOptions,
): NativeOverlay => {
	const context: OverlayContext = {
		options,
		state: {
			virtualFiles: new Map(),
			projects: [],
			sessions: new Map(),
			changedFiles: new Set(),
			createdFiles: new Set(),
			deletedFiles: new Set(),
			createdFolders: new Set(),
			isStale: true,
			generation: 0,
			queue: Promise.resolve(),
			consecutiveFailures: 0,
			isDisposed: false,
		},
	};
	const { state } = context;

	return {
		setTypings: (projects) => {
			const haveModulesChanged =
				modulesKey(projects) !== modulesKey(state.projects);

			state.projects = [...projects].sort(
				(first, second) => second.root.length - first.root.length,
			);
			state.virtualFiles = new Map(
				projects.flatMap((project) =>
					Object.entries(expandTypings(project).files),
				),
			);
			state.isStale = true;

			// A session's config maps the modules it started with; a new module
			// needs a new config, so the session must start again.
			if (haveModulesChanged) {
				closeAllSessions(context);
			}
		},

		documentChanged: (file) => {
			state.changedFiles.add(normalizePath(file));
		},

		documentOpened: (file) => recordDocumentOpened(context, file),
		filesChanged: (changes) => recordFileChanges(context, changes),

		diagnostics: (file) => queryDiagnostics(context, file),
		hover: (file, offset) => queryHover(context, file, offset),
		typedAt: (file, offsets) => queryTypedAt(context, file, offsets),

		dispose: () => {
			state.isDisposed = true;
			clearTimeout(state.idleTimer);
			closeAllSessions(context);
		},
	};
};

/** Every project's module map, in a form that compares by value. */
const modulesKey = (projects: ReadonlyArray<ProjectTypings>): string =>
	JSON.stringify(
		projects
			.map(({ root, modules }) => [root, modules] as const)
			.sort(([first], [second]) => first.localeCompare(second)),
	);
