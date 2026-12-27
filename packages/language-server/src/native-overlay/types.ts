import type { ProjectTypings } from "@tatzeroko/core";
import type { NativeApi, NativeSnapshot } from "./native-api";

export type OverlayDiagnostic = {
	readonly code: number;
	readonly start: number;
	readonly end: number;
	readonly message: string;
	readonly severity: "error" | "warning" | "information" | "hint";
};

/** Where in an original Salesforce file a declaration comes from. */
export type OriginalDefinition = {
	readonly file: string;
	readonly line: number;
	readonly column: number;
	readonly length: number;
};

/** What happened to a file on disk, as an editor's file watcher reports it. */
export type FileChangeKind = "created" | "changed" | "deleted";

export type FileChange = {
	readonly file: string;
	readonly kind: FileChangeKind;
};

export type OverlayHover = {
	readonly name: string;
	readonly type: string;
	readonly definition?: OriginalDefinition;
};

/** Stable dependencies of a native overlay, fixed at creation. */
export type NativeOverlayOptions = {
	/** Folder of a TypeScript 7.0 package. */
	readonly typescript: string;
	/** Unsaved text of a file, if an editor has any. */
	readonly openText: (file: string) => string | undefined;
	/** Files open in an editor, as paths. */
	readonly openFiles?: () => ReadonlyArray<string>;
	readonly log?: (message: string) => void;
	/** Idle time after which compiler sessions are closed. */
	readonly idleMs?: number;
	/** Longest wait for one answer before giving up on the session. */
	readonly timeoutMs?: number;
};

/**
 * Type-checks scripts with TypeScript 7 as if the declarations existed, through
 * its file system callbacks. Nothing is written. Every answer is optional: on
 * any problem the overlay returns undefined and the editor's own answer stands.
 */
export type NativeOverlay = {
	/** Replaces the declarations that scripts are checked against. */
	readonly setTypings: (projects: ReadonlyArray<ProjectTypings>) => void;
	/** Marks a script as changed, for the next snapshot. */
	readonly documentChanged: (file: string) => void;
	/**
	 * Marks a script opened in an editor, for the next snapshot: another tool
	 * may have just created it, and TypeScript 7 adds a file only when told.
	 */
	readonly documentOpened: (file: string) => void;
	/**
	 * Records files created, changed or deleted on disk, for the next snapshot.
	 * A deleted path may be a folder. Unsaved editor text still wins over the
	 * disk, and a change to a session's own config starts its session again;
	 * one to a config it `extends` does not.
	 */
	readonly filesChanged: (changes: ReadonlyArray<FileChange>) => void;
	/** Semantic errors of a script, or undefined when not known. */
	readonly diagnostics: (
		file: string,
	) => Promise<ReadonlyArray<OverlayDiagnostic> | undefined>;
	/**
	 * For each offset of a script, whether the value named there has a type
	 * with no `any` in it; undefined when not known.
	 */
	readonly typedAt: (
		file: string,
		offsets: ReadonlyArray<number>,
	) => Promise<ReadonlyArray<boolean> | undefined>;
	/** Type at an offset, and the Apex or field declaration it comes from. */
	readonly hover: (
		file: string,
		offset: number,
	) => Promise<OverlayHover | undefined>;
	/** Closes every compiler session; later queries answer nothing. */
	readonly dispose: () => void;
};

/**
 * Mutable runtime state of one overlay. Owned by the overlay instance and
 * changed only by the functions in this folder.
 */
export type OverlayState = {
	/** Virtual path to content, for every project's declarations. */
	virtualFiles: Map<string, string>;
	/** Deepest project root first, so nested projects win. */
	projects: ReadonlyArray<ProjectTypings>;
	/** Running compiler sessions, keyed by config file. */
	readonly sessions: Map<string, NativeSession>;
	/**
	 * Files changed since the last snapshot, in an editor or on disk. A file
	 * TypeScript 7 already knows is reread only when reported changed.
	 */
	readonly changedFiles: Set<string>;
	/**
	 * Files to report created in the next snapshot: those created or changed
	 * on disk while closed, documents opened, and open files of a deleted
	 * folder. TypeScript 7 adds a file only when told.
	 */
	readonly createdFiles: Set<string>;
	/** Files and folders deleted on disk since the last snapshot. */
	readonly deletedFiles: Set<string>;
	/**
	 * Paths created on disk that TypeScript 7 does not read as files, such as
	 * a folder moved or copied in, which editors report once for all it holds.
	 * The next snapshot reports the scripts of those that are folders.
	 */
	readonly createdFolders: Set<string>;
	/** Declarations changed since the last snapshot, so every file is stale. */
	isStale: boolean;
	/** Counts `closeAllSessions` calls, so that abandoned work can tell. */
	generation: number;
	/** Tail of the serialized query queue. */
	queue: Promise<unknown>;
	idleTimer?: ReturnType<typeof setTimeout>;
	consecutiveFailures: number;
	isDisposed: boolean;
};

/** A running compiler and the one snapshot it keeps. */
export type NativeSession = {
	readonly api: NativeApi;
	/**
	 * The newest snapshot, which the last query read. The server finds what
	 * changed by comparing the next update with it, so it is released only once
	 * that update has replaced it; closing the session releases it too.
	 */
	snapshot?: NativeSnapshot;
	/**
	 * Its server refused to release a snapshot, which only stopping the server
	 * frees. The scheduler closes the session once the query has answered.
	 */
	releaseFailed?: boolean;
};

export type OverlayContext = {
	readonly options: NativeOverlayOptions;
	readonly state: OverlayState;
};
