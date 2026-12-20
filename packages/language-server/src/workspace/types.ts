import type {
	ApexCompletion,
	ApexFactsExtractor,
	ProjectTypings,
	SchemaSnapshot,
	SemanticWorkspace,
	SignatureHelp,
	Span,
	TemplateCompletion,
} from "@tatzeroko/core";
import type {
	ApexDocuments,
	ComputeRuntime,
	OffsetChange,
	SemanticWorkspace as RustSemanticWorkspace,
	WorkspaceMemoryBreakdown,
} from "@tatzeroko/native";
import type { RustSemanticBackend } from "../rust-semantic-backend";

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
	 * Extracts the Apex facts of files read from disk in batches, in place of
	 * core's TypeScript one file at a time, and keeps open Apex documents
	 * parsed when it has a store for them.
	 */
	readonly apexFacts?: ApexFactsBackend;
	/**
	 * Explicitly selects the experimental Rust semantic query workspace. It
	 * never falls back to TypeScript answers; unsupported Rust requests remain
	 * unanswered and appear in status counters.
	 */
	readonly rustSemantic?: RustSemanticBackend;
	/** Runtime owned by this service for Rust children, when selected. */
	readonly rustSemanticRuntime?: ComputeRuntime;
};

/** A build passed over while loading the requested one, and why. */
export type ApexFactsFallback = {
	readonly backend: string;
	/** Without file paths: `missing: …`, `incompatible with …: …`, `failed to start: …`. */
	readonly reason: string;
};

/** An experimental build that extracts Apex facts for indexing. */
export type ApexFactsBackend = {
	/** Its name in the status, such as `native (4 threads)`: the build in use. */
	readonly name: string;
	/** The build the setting asks for, which `name` differs from after a fallback. */
	readonly requested?: string;
	/** Builds tried before this one, in order, that did not load. */
	readonly fallbacks?: ReadonlyArray<ApexFactsFallback>;
	readonly extract: ApexFactsExtractor;
	/** Stops the build's threads; the service calls it once, when it is disposed. */
	readonly dispose: () => void;
	/**
	 * Open Apex documents, kept parsed between changes. The service owns it
	 * and frees it on dispose.
	 */
	readonly documents?: ApexDocuments;
	readonly runtime?: ComputeRuntime;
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
	/** Host project scan and layout discovery. */
	readonly scanMs: number;
	/** Source reads performed by the host. */
	readonly sourceReadMs: number;
	/** TypeScript workspace construction and indexing. */
	readonly typeScriptIndexMs: number;
	/** Rust workspace construction and source indexing, when selected. */
	readonly rustIndexMs: number;
	/** Rust metadata update work, when selected. */
	readonly rustMetadataMs: number;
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
	/** Which build extracts Apex facts of files read from disk. */
	readonly apexFacts: {
		/** The build in use, or the last one tried when TypeScript took over. */
		readonly backend: string;
		/** The build the setting asks for. */
		readonly requested?: string;
		/** Builds that did not load before `backend`, and why. */
		readonly fallbacks?: ReadonlyArray<ApexFactsFallback>;
		/** Why TypeScript took over from `backend`, if it did. */
		readonly failure?: string;
		/** Open Apex documents the build keeps parsed, while it works. */
		readonly openDocuments?: number;
	};
	readonly rustSemantic: {
		/** The build answering supported Apex semantic requests. */
		readonly backend: string;
		/** The explicitly requested build. */
		readonly requested: string;
		readonly fallbacks?: ReadonlyArray<ApexFactsFallback>;
		readonly failure?: string;
		/** Rust-owned operations that the experimental adapter can answer. */
		readonly supported: ReadonlyArray<string>;
		/** Requests with no Rust answer; TypeScript was not queried. */
		readonly unsupportedRequests: number;
		/** Calls crossing the TypeScript/native or TypeScript/WASM seam. */
		readonly bindingCalls: number;
		readonly bindingMilliseconds: number;
		/** Rust workspace update cost and retained capacity. */
		readonly updateMilliseconds: number;
		/** Host declaration generation and publication cost. */
		readonly typingMilliseconds: number;
		readonly typingCalls: number;
		/** Apex document-store parse/change application cost. */
		readonly documentStoreMilliseconds: number;
		readonly loweringMilliseconds: number;
		readonly dependencyPrepareMilliseconds: number;
		readonly dependencyPreparedBodies: number;
		readonly dependencyPreparedEdges: number;
		readonly dependencyBodyNamesMilliseconds: number;
		readonly dependencyEdgeBuildMilliseconds: number;
		readonly dependencySortDedupMilliseconds: number;
		readonly dependencyReverseInsertMilliseconds: number;
		readonly dependencyClearMilliseconds: number;
		readonly dependencyPathStagingMilliseconds: number;
		readonly dependencyStateInsertMilliseconds: number;
		readonly dependencyCountMilliseconds: number;
		readonly invalidationMilliseconds: number;
		readonly dependencyRefreshMilliseconds: number;
		readonly refreshedBodies: number;
		readonly deltaUpdates: number;
		readonly deltaAccepted: number;
		readonly deltaFallbacks: number;
		readonly deltaReusedBodies: number;
		readonly deltaLoweredBodies: number;
		readonly retainedCapacityBytes?: number;
		readonly retainedCapacityBreakdown?: WorkspaceMemoryBreakdown;
		/** The TypeScript workspace remains indexed for declarations/LWC today. */
		readonly duplicateApexIndexing: boolean;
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
	/** Stops queued work and pending publication. */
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
	 * Targets of the name at an offset. With the editor's `version`, inline
	 * SOQL around it comes from the Apex document store when it holds exactly
	 * that version.
	 */
	readonly definitions: (
		file: string,
		text: string,
		offset: number,
		version?: number,
	) => Span[];
	/**
	 * Uses of the symbol at an offset. `readText`, when given, reads every
	 * other file the search needs, so that a caller can keep the texts read.
	 * `version` is as for `definitions`.
	 */
	readonly references: (
		file: string,
		text: string,
		offset: number,
		version?: number,
		readText?: (file: string) => Promise<string | undefined>,
	) => Promise<ReadonlyArray<Span>>;
	readonly templateCompletion: (
		file: string,
		text: string,
		offset: number,
	) => TemplateCompletion | undefined;
	/**
	 * Overloads of the call around an offset in Apex, as core answers them.
	 * With the editor's `version`, the position's syntax comes from the Apex
	 * document store when it holds exactly that version.
	 */
	readonly signatureHelp: (
		file: string,
		text: string,
		offset: number,
		version?: number,
	) => SignatureHelp | undefined;
	/**
	 * Completion in Apex where Tatzeroko answers it, as core answers it; the
	 * position's syntax as for `signatureHelp`.
	 */
	readonly apexCompletion: (
		file: string,
		text: string,
		offset: number,
		version?: number,
	) => ApexCompletion | undefined;
	/**
	 * Markdown for a label or a name in inline SOQL in Apex, as core answers
	 * it; inline SOQL as for `signatureHelp`.
	 */
	readonly apexHover: (
		file: string,
		text: string,
		offset: number,
		version?: number,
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
	workspace: SemanticWorkspace;
	/** Unsaved editor text, which outranks the file on disk. */
	readonly openDocuments: Map<string, string>;
	/** Latest accepted editor version for each unsaved document. */
	readonly openDocumentVersions: Map<string, number>;
	/** Apex paths owned by the Rust semantic workspace for status and lifecycle. */
	readonly rustApexFiles: Set<string>;
	/** Org schema snapshots by project root, applied to every workspace built. */
	readonly schemaSnapshots: Map<string, SchemaSnapshot>;
	/**
	 * Files whose last read failed other than by being missing, so that each
	 * failure is logged once. A file leaves when it is next read or found
	 * missing, when it or a folder above it changes on disk, and on a rescan;
	 * so only files still unreadable since their failure stay.
	 */
	readonly unreadableFiles: Set<string>;
	/** Declarations last published, serialized to detect real changes. */
	publishedJson: string;
	typings: ReadonlyArray<ProjectTypings>;
	publishTimer?: ReturnType<typeof setTimeout>;
	/** Tail of the serialized task queue. */
	queue: Promise<void>;
	disposePromise?: Promise<void>;
	isDisposed: boolean;
	isIndexing: boolean;
	lastScan?: ScanTimings;
	indexingMetrics: {
		scanMs: number;
		sourceReadMs: number;
		typeScriptIndexMs: number;
		rustIndexMs: number;
		rustMetadataMs: number;
	};
	/**
	 * Set when the configured Apex facts backend failed: TypeScript extracts
	 * from then on, so that every file is read the same way.
	 */
	apexFactsFailure?: string;
	rustSemantic?: {
		readonly backend: RustSemanticBackend;
		readonly runtime?: ComputeRuntime;
		workspace?: RustSemanticWorkspace;
		failure?: string;
		unsupportedRequests: number;
		bindingCalls: number;
		bindingMilliseconds: number;
		updateMilliseconds: number;
		typingMilliseconds: number;
		typingCalls: number;
		documentStoreMilliseconds: number;
		loweringMilliseconds: number;
		dependencyPrepareMilliseconds: number;
		dependencyPreparedBodies: number;
		dependencyPreparedEdges: number;
		dependencyBodyNamesMilliseconds: number;
		dependencyEdgeBuildMilliseconds: number;
		dependencySortDedupMilliseconds: number;
		dependencyReverseInsertMilliseconds: number;
		dependencyClearMilliseconds: number;
		dependencyPathStagingMilliseconds: number;
		dependencyStateInsertMilliseconds: number;
		dependencyCountMilliseconds: number;
		invalidationMilliseconds: number;
		dependencyRefreshMilliseconds: number;
		refreshedBodies: number;
		deltaUpdates: number;
		deltaAccepted: number;
		deltaFallbacks: number;
		deltaReusedBodies: number;
		deltaLoweredBodies: number;
	};
};

export type WorkspaceContext = {
	readonly options: WorkspaceServiceOptions;
	readonly state: WorkspaceState;
};
