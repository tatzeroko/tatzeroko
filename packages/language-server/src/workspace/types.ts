import type {
	ApexCallsFrom,
	ApexCompletion,
	ApexDocumentSymbols,
	ApexImplementations,
	ApexItemsAt,
	ApexRelations,
	ApexSubtypes,
	ApexSupertypes,
	ApexSymbolKey,
	ApexWorkspaceSymbol,
	ApexWorkspaceSymbols,
	HostWorkspace,
	IncomingCallsReport,
	ProjectTypings,
	SchemaSnapshot,
	SignatureHelp,
	Span,
	TemplateCompletion,
	TypingsCache,
} from "@tatzeroko/core";
import type {
	ApexDocuments,
	OffsetChange,
	SemanticWorkspace,
} from "@tatzeroko/native";
import type { ApexBackend, ApexBackendFallback } from "../apex-backend";

/** Stable dependencies of a workspace service, fixed at creation. */
export type WorkspaceServiceOptions = {
	/** Folders indexed at start; `workspaceFoldersChanged` changes them. */
	readonly roots: ReadonlyArray<string>;
	/** Called with the declarations of every project whenever any changed. */
	readonly onTypings: (projects: ReadonlyArray<ProjectTypings>) => void;
	readonly log?: (message: string) => void;
	/** Wait after an edit before generating declarations. */
	readonly delayMs?: number;
	/** Called when indexing starts and ends. */
	readonly onState?: (state: IndexState) => void;
	/**
	 * The engine that reads Apex. The service owns it and disposes it. Without
	 * one, and where it could not start, Apex has no answers.
	 */
	readonly apex?: ApexBackend;
	/**
	 * Lets Apex resolve types of projects a file's own neither is nor
	 * declares, as `tatzeroko.experimental.crossProjectApex` does. Fixed for
	 * the service's lifetime.
	 */
	readonly crossProjectApex?: boolean;
	/** `HostWorkspaceOptions.lwcTemplateNavigation`, for the service's lifetime. */
	readonly lwcTemplateNavigation?: boolean;
};

/**
 * An open document's version and, when an edit made it, the edit's changes:
 * UTF-16 offset ranges into the text before each change, applied in order.
 */
export type DocumentVersion = {
	readonly version: number;
	readonly changes?: ReadonlyArray<OffsetChange>;
};

export type IndexState = {
	readonly indexing: boolean;
	readonly projects: number;
};

/** Durations of the last full scan. */
type ScanTimings = {
	readonly files: number;
	/** Until navigation and declarations work. */
	readonly declarationsMs: number;
	/** Until metadata references are complete too. */
	readonly totalMs: number;
};

/**
 * A package dependency and the workspace source that stands in for it. That
 * source is never the pinned release, so compatibility stays unknown until
 * an exact-version contract decides it.
 */
export type DependencyStatus = {
	/** The package directory declaring it: its package name. */
	readonly from: string;
	readonly name: string;
	/** The version pinned, as written; its ID when only that is known. */
	readonly pinned?: string;
	readonly sources: ReadonlyArray<{
		readonly root: string;
		readonly versionNumber?: string;
	}>;
	readonly compatibility: "unknown";
};

/** What the server knows, for people diagnosing a problem. */
export type ServiceStatus = IndexState & {
	readonly manifests: ReadonlyArray<{
		readonly root: string;
		readonly namespace: string;
		readonly packageDirectories: number;
		readonly problems: ReadonlyArray<string>;
		readonly dependencies: ReadonlyArray<DependencyStatus>;
	}>;
	readonly files: Readonly<Record<string, number>>;
	readonly named: Readonly<Record<string, number>>;
	readonly modules: number;
	readonly lastScan?: ScanTimings;
	/** The engine that reads Apex. Absent when the server was given none. */
	readonly apexEngine?: {
		/** Its build, such as `native (4 threads)`. */
		readonly backend: string;
		readonly requested: ApexBackend["requested"];
		/** Builds that did not start, before this one. */
		readonly fallbacks?: ReadonlyArray<ApexBackendFallback>;
		/** Why Apex has no answers, when the engine did not start or failed. */
		readonly failure?: string;
		/** Open Apex documents kept parsed, while it works. */
		readonly openDocuments?: number;
		/** Estimated size of the declarations it holds. */
		readonly memoryMB?: number;
	};
	readonly memoryMB: { readonly heap: number; readonly rss: number };
};

/** Hover text for a script import that TypeScript cannot describe itself. */
export type ScriptSignature = {
	readonly signature: string;
	readonly documentation?: string;
};

/**
 * Keeps a semantic workspace in step with files and editors, and publishes
 * TypeScript declarations for it. Never writes to the workspace.
 */
export type WorkspaceService = {
	/** Scans and indexes everything, then publishes declarations. */
	readonly initialize: () => Promise<void>;
	/** Stops queued work and pending publication, then the Apex engine. */
	readonly dispose: () => Promise<void>;
	/**
	 * Resolves when all work queued so far is done, publishing at once any
	 * declarations still waiting for their debounce delay.
	 */
	readonly idle: () => Promise<void>;

	readonly documentChanged: (
		path: string,
		text: string,
		version?: DocumentVersion,
	) => void;
	readonly documentClosed: (path: string) => void;
	readonly filesChanged: (paths: ReadonlyArray<string>) => void;
	/** Indexes folders added after start and forgets those removed. */
	readonly workspaceFoldersChanged: (
		added: ReadonlyArray<string>,
		removed: ReadonlyArray<string>,
	) => void;

	/**
	 * Targets of the name at an offset. `text`, here and below, is the file's
	 * text as last given to `documentChanged`.
	 */
	readonly definitions: (file: string, text: string, offset: number) => Span[];
	/**
	 * Uses of the symbol at an offset. `readText`, when given, reads every
	 * other file the search needs, so that a caller can keep the texts read.
	 * Once `signal` is aborted the search asks no other file and answers
	 * none, without waiting for reads in flight.
	 */
	readonly references: (
		file: string,
		text: string,
		offset: number,
		readText?: (file: string) => Promise<string | undefined>,
		signal?: AbortSignal,
	) => Promise<ReadonlyArray<Span>>;
	readonly templateCompletion: (
		file: string,
		text: string,
		offset: number,
	) => TemplateCompletion | undefined;
	/** Overloads of the call around an offset in Apex, as core answers them. */
	readonly signatureHelp: (
		file: string,
		text: string,
		offset: number,
	) => SignatureHelp | undefined;
	/** Completion in Apex where Tatzeroko answers it, as core answers it. */
	readonly apexCompletion: (
		file: string,
		text: string,
		offset: number,
	) => ApexCompletion | undefined;
	/**
	 * The declarations of an Apex file, nested, as its syntax gives them. The
	 * Rust store's parse answers when it holds `text` for an open file.
	 */
	readonly apexDocumentSymbols: (
		file: string,
		text: string,
	) => ApexDocumentSymbols | undefined;
	/**
	 * The Apex declarations of every project whose simple name matches
	 * `query`, at most `limit`, best first. Offsets are in the text the engine
	 * indexed for each file, which `apexHoldsText` checks. `limit` must be an
	 * integer from 0 to 256 (`WORKSPACE_SYMBOL_LIMIT`); any other throws a
	 * `RangeError` before the engine is asked, which would fail on it. Lone
	 * surrogates in `query` are read as U+FFFD, for the same reason.
	 */
	readonly apexWorkspaceSymbols: (
		query: string,
		limit: number,
	) => ApexWorkspaceSymbols | undefined;
	/**
	 * The workspace symbol a key names now, at its current offset. A key the
	 * engine cannot read (`readSymbolKey`) throws a `TypeError` before it is
	 * asked.
	 */
	readonly apexWorkspaceSymbol: (
		key: ApexSymbolKey,
	) => ApexWorkspaceSymbol | undefined;
	/**
	 * Whether `text` is the text the engine last indexed for an Apex file, by
	 * fingerprint (length and a 64-bit hash).
	 */
	readonly apexHoldsText: (file: string, text: string) => boolean;
	/**
	 * The Apex declarations the name at an offset stands for, as items whose
	 * keys `apexSupertypes` and `apexSubtypes` take. Offsets are in the text
	 * the engine indexed for each item's file, which `apexHoldsText` checks.
	 */
	readonly apexItemsAt: (
		file: string,
		text: string,
		offset: number,
	) => ApexItemsAt | undefined;
	/**
	 * The types the type a key names directly extends or implements;
	 * undefined when it names no type now. A key the engine cannot read
	 * (`readSymbolKey`) throws a `TypeError` before it is asked.
	 */
	readonly apexSupertypes: (key: ApexSymbolKey) => ApexSupertypes | undefined;
	/**
	 * The types that directly extend or implement the type a key names;
	 * undefined when it names no type now. A key the engine cannot read
	 * throws a `TypeError` before it is asked.
	 */
	readonly apexSubtypes: (key: ApexSymbolKey) => ApexSubtypes | undefined;
	/**
	 * For the type the name at an offset stands for, the classes that extend
	 * or implement it at any depth; for a method or property, the
	 * declarations with a body that a call to it runs, `confirmed` or
	 * `possible`. Each edge is judged from the file that writes it, so a
	 * class below the first level need not be of a project that sees the
	 * type; the host checks that the asker does. Undefined unless the name
	 * stands for exactly one type, method or property.
	 */
	readonly apexImplementationsAt: (
		file: string,
		text: string,
		offset: number,
	) => ApexImplementations | undefined;
	/**
	 * What the code of the declaration a key names calls, with the offsets
	 * of the calls in `text`, the text of the key's file. Undefined when the
	 * key names no declaration now or `text` is not the text the engine
	 * indexed for the file (`apexHoldsText`). A key the engine cannot read
	 * throws a `TypeError` before it is asked.
	 */
	readonly apexCallsFrom: (
		key: ApexSymbolKey,
		text: string,
	) => ApexCallsFrom | undefined;
	/**
	 * The declarations a call of the Apex member at a place may reach
	 * instead, and whether the files decide them all.
	 */
	readonly apexRelations: (
		file: string,
		offset: number,
	) => ApexRelations | undefined;
	/**
	 * The calls of the method or constructor a key names, grouped by
	 * caller, from every file that mentions its name, read with `read`.
	 * Stale files are left out and indexed again. Undefined when the key
	 * names no declaration now, or the search failed; `cancelled` once
	 * `signal` is aborted. A key the engine cannot read throws a
	 * `TypeError` before it is asked.
	 */
	readonly apexIncomingCalls: (
		key: ApexSymbolKey,
		read: (file: string) => Promise<string | undefined>,
		signal?: AbortSignal,
	) => Promise<IncomingCallsReport | undefined>;
	/** Markdown for a label or a name in inline SOQL in Apex, as core answers it. */
	readonly apexHover: (
		file: string,
		text: string,
		offset: number,
	) => string | undefined;
	readonly templateHover: (
		file: string,
		text: string,
		offset: number,
	) => Promise<string | undefined>;
	readonly signature: (
		file: string,
		text: string,
		offset: number,
	) => ScriptSignature | undefined;

	/** True when both files belong to the same Salesforce project. */
	readonly sameProject: (sourceFile: string, targetFile: string) => boolean;
	/** Root folder of the Salesforce project a file belongs to, if any. */
	readonly projectRootOf: (file: string) => string | undefined;
	/**
	 * True when the package of `sourceFile` declares a dependency on the package
	 * of `targetFile` in its `sfdx-project.json`.
	 */
	readonly declaresDependency: (
		sourceFile: string,
		targetFile: string,
	) => boolean;

	/**
	 * Gives projects their org schema snapshots, or takes them away with
	 * undefined, by project root. They outlive rescans.
	 */
	readonly setSchemaSnapshots: (
		snapshots: ReadonlyMap<string, SchemaSnapshot | undefined>,
	) => void;

	/** Unsaved text of an open file, keyed by normalized path. */
	readonly openText: (file: string) => string | undefined;
	/** Unsaved text of a file, or its text on disk. */
	readonly readText: (file: string) => Promise<string | undefined>;
	/** Counts, timings and manifest problems. */
	readonly status: () => ServiceStatus;
};

/**
 * Mutable runtime state of one workspace service. Owned by the service
 * instance and changed only by the functions in this folder.
 */
export type WorkspaceState = {
	/** Folders indexed, normalized: those at start, as folders come and go. */
	roots: ReadonlyArray<string>;
	/** Replaced as a whole by a rescan, updated in place otherwise. */
	workspace: HostWorkspace;
	/** The workspace's Apex engine; undefined when there is none or it failed. */
	engine?: SemanticWorkspace;
	/** Why Apex is not answered; kept until a rescan starts a new engine. */
	apexFailure?: string;
	/**
	 * Open Apex documents, kept parsed: the backend's first store, replaced
	 * whenever the engine fails. Undefined without an engine.
	 */
	documents?: ApexDocuments;
	/** Reference searches under way, which read an engine across awaits. */
	readonly searches: Set<Promise<unknown>>;
	/** Unsaved editor text, which outranks the file on disk. */
	readonly openDocuments: Map<string, string>;
	/** Org schema snapshots by project root, applied to every workspace built. */
	readonly schemaSnapshots: Map<string, SchemaSnapshot>;
	/**
	 * Files whose last read failed other than by being missing, so that each
	 * failure is logged once. A file leaves when it is next read or found
	 * missing, when it or a folder above it changes on disk, and on a rescan;
	 * so only files still unreadable since their failure stay.
	 */
	readonly unreadableFiles: Set<string>;
	/** Whether `typings` has been published; the first publish always is. */
	hasPublished: boolean;
	/** Method declarations of the last generation, reused while unchanged. */
	readonly typingsCache: TypingsCache;
	typings: ReadonlyArray<ProjectTypings>;
	publishTimer?: ReturnType<typeof setTimeout>;
	/** Tail of the serialized task queue. */
	queue: Promise<void>;
	isDisposed: boolean;
	disposal?: Promise<void>;
	isIndexing: boolean;
	lastScan?: ScanTimings;
};

export type WorkspaceContext = {
	readonly options: WorkspaceServiceOptions;
	readonly state: WorkspaceState;
};
