import { join } from "node:path";

/** Which build of tatzeroko-core answers: the Node-API addon or WebAssembly. */
export type BackendKind = "native" | "wasm";

/** Execution ownership shared by facts and semantic children of one backend. */
export type ComputeRuntime = {
	readonly kind: BackendKind;
	readonly threads: number;
	readonly activeOperations: number;
	/** Rejects new native work, drains active work and joins workers. */
	readonly dispose: () => void;
	readonly createFactsExtractor: () => FactsExtractor;
	readonly createSemanticWorkspace: (
		root: string,
		layout?: NativeWorkspaceLayout,
	) => SemanticWorkspace;
};

/**
 * Tokens in the shape of core's `ReadonlyTokens`, without the text: offsets
 * are UTF-16 code units, as JavaScript counts them.
 */
export type NativeTokens = {
	readonly count: number;
	readonly kind: Uint8Array;
	readonly start: Uint32Array;
	readonly end: Uint32Array;
	/** Block comments as `[next token, start, end]` triples. */
	readonly docs: ArrayLike<number>;
};

/** An annotation as written: `args` is the trimmed text inside its parentheses, or empty. */
export type NativeAnnotation = { readonly name: string; readonly args: string };

/** A member in the shape of core's `ApexMember`, without `exposed`. */
export type NativeMember = {
	readonly kind: "method" | "constructor" | "field" | "property" | "enumValue";
	readonly name: string;
	/** Declared type, whitespace removed; empty for constructors and enum values. */
	readonly type: string;
	readonly params: ReadonlyArray<{
		readonly name: string;
		readonly type: string;
	}>;
	/** Lower case. */
	readonly modifiers: ReadonlyArray<string>;
	readonly annotations: ReadonlyArray<NativeAnnotation>;
	/** Offset of the name. */
	readonly offset: number;
	/** Range of the directly preceding block comment. */
	readonly doc?: readonly [number, number];
};

/** A type in the shape of core's `ApexType`. */
export type NativeType = {
	readonly kind: "class" | "interface" | "enum" | "trigger";
	readonly name: string;
	readonly outer?: string;
	readonly modifiers: ReadonlyArray<string>;
	readonly annotations: ReadonlyArray<NativeAnnotation>;
	readonly superTypes: ReadonlyArray<string>;
	readonly members: ReadonlyArray<NativeMember>;
	/** Offset of the name. */
	readonly offset: number;
	/** End of the last token the declaration consumed. */
	readonly end: number;
};

/**
 * One file's facts in the shape of core's `extractApexFacts` before
 * interning: identifiers are strings, lower case and unique, in order of
 * first appearance, where core gives their symbol ids.
 */
export type NativeFacts = {
	readonly types: ReadonlyArray<NativeType>;
	readonly identifiers: ReadonlyArray<string>;
};

/**
 * Facts of a batch of files as `crates/tatzeroko-core/src/batch.rs` encodes
 * them; core's `decodeApexFacts` reads them.
 */
export type EncodedFacts = {
	readonly text: string;
	readonly lengths: Uint32Array;
	readonly data: Uint32Array;
};

/** Extracts facts of many files in one call. */
export type FactsExtractor = {
	/** How many threads it extracts on; 1 for WebAssembly. */
	readonly threads: number;
	/** The facts of every text, in order; blocks until the batch is done. */
	extract(texts: ReadonlyArray<string>): EncodedFacts;
	/**
	 * Stops its threads and waits for them; it must not extract afterwards.
	 * Collection does the same, but only disposing says when.
	 */
	dispose(): void;
};

/**
 * A content change with its range as UTF-16 offsets into the text as it is
 * when the change applies. The language server converts LSP's positions
 * with the text document it keeps, so both read a position alike.
 */
export type OffsetChange = {
	/** `[start, end)`; absent for the whole text. */
	readonly range?: readonly [start: number, end: number];
	readonly text: string;
};

/** What a change did to an open document. */
export type DocumentChange = {
	/** Edits that re-parsed one block. */
	readonly blockReparses: number;
	/** Edits that re-parsed the whole text. */
	readonly fullReparses: number;
	/** Whether the facts differ at all, offsets and identifiers included. */
	readonly facts: boolean;
	/** Whether the declared types and members differ, wherever they are. */
	readonly interface: boolean;
	/**
	 * Whether what generated declarations show differs: the interface, a
	 * declaration's line or column, or a doc comment's text.
	 */
	readonly declarations: boolean;
	/** Edits whose tree differed from a fresh parse, when verifying. */
	readonly mismatches: number;
	/** Exact parser provenance for one valid range edit, when available. */
	readonly syntaxDelta?: SyntaxDelta;
};

/** A syntax error at a UTF-16 offset. */
export type SyntaxDiagnostic = {
	readonly offset: number;
	readonly message: string;
};

/** A declaration around an offset; offsets are UTF-16 code units. */
export type EnclosingDeclaration = {
	readonly kind:
		| "class"
		| "interface"
		| "enum"
		| "trigger"
		| "method"
		| "constructor"
		| "property"
		| "field";
	/** Empty when the source has no name there yet. */
	readonly name: string;
	readonly nameOffset: number;
	readonly start: number;
	readonly end: number;
};

/** A range of the text in UTF-16 offsets: start inclusive, end exclusive. */
export type TextRange = readonly [start: number, end: number];

/** The call whose argument list holds a position, as core's `CallSyntax`. */
export type CallSyntax = {
	readonly isNew: boolean;
	/** The callee's name; for `new`, the type's last token. */
	readonly name: TextRange;
	/** For `new`, the type's dotted names, when it ends in a name. */
	readonly type?: TextRange;
	/** Offset of the `(`. */
	readonly open: number;
	readonly activeParameter: number;
	readonly isClosed: boolean;
};

/** What kind of completion applies at a position, as core's `CompletionSyntax`. */
export type CompletionSyntax =
	| { readonly kind: "member"; readonly receiver: TextRange }
	| { readonly kind: "argument" }
	| {
			readonly kind: "soql-field";
			readonly clause: number;
			readonly object?: TextRange;
			readonly relationshipOf?: TextRange;
	  }
	| {
			readonly kind: "soql-object";
			readonly isRelationship: boolean;
			readonly outerObject?: TextRange;
	  }
	| { readonly kind: "statement" }
	| { readonly kind: "none" };

/**
 * What completion and signature help need to know about a position, as
 * core's `PositionSyntax`, read from the document's tree.
 */
export type PositionSyntax = {
	readonly completion: CompletionSyntax;
	readonly call?: CallSyntax;
	readonly isInBind: boolean;
};

/** What a name in an inline SOQL query stands for, as core's `SoqlPlace`. */
export type SoqlPlace =
	| {
			readonly kind: "field";
			/** The queried object, as written after FROM; in a subquery, the relationship. */
			readonly object: string;
			/** Relationships then the field: `Owner.Manager.Name`. */
			readonly path: ReadonlyArray<string>;
			/** Which part of the path the offset is in. */
			readonly segment: number;
			/** In a child-relationship subquery, the parent object. */
			readonly parent?: string;
	  }
	| { readonly kind: "object"; readonly object: string }
	| {
			readonly kind: "relationship";
			readonly parent: string;
			readonly relationship: string;
	  }
	| { readonly kind: "other" };

/** Every kind's fields in one object, as both builds give them. */
type FlatPositionSyntax = {
	readonly completion: {
		readonly kind: CompletionSyntax["kind"];
		readonly receiver?: TextRange | null;
		readonly clause?: number | null;
		readonly object?: TextRange | null;
		readonly relationshipOf?: TextRange | null;
		readonly isRelationship?: boolean | null;
		readonly outerObject?: TextRange | null;
	};
	readonly call?:
		| (Omit<CallSyntax, "type"> & { type?: TextRange | null })
		| null;
	readonly isInBind: boolean;
};

/** Core's shape: one kind's fields, and no field that is absent. */
function toPositionSyntax(flat: FlatPositionSyntax): PositionSyntax {
	const { completion: c, call, isInBind } = flat;
	let completion: CompletionSyntax;
	switch (c.kind) {
		case "member":
			completion = { kind: "member", receiver: c.receiver ?? [0, 0] };
			break;
		case "soql-field":
			completion = {
				kind: "soql-field",
				clause: c.clause ?? 0,
				...(c.object ? { object: c.object } : {}),
				...(c.relationshipOf ? { relationshipOf: c.relationshipOf } : {}),
			};
			break;
		case "soql-object":
			completion = {
				kind: "soql-object",
				isRelationship: c.isRelationship ?? false,
				...(c.outerObject ? { outerObject: c.outerObject } : {}),
			};
			break;
		default:
			completion = { kind: c.kind };
	}
	if (!call) {
		return { completion, isInBind };
	}
	const { type, ...rest } = call;
	return { completion, call: type ? { ...rest, type } : rest, isInBind };
}

/** Every kind's fields in one object, as both builds give them. */
type FlatSoqlPlace = {
	readonly kind: SoqlPlace["kind"];
	readonly object?: string | null;
	readonly path?: ReadonlyArray<string> | null;
	readonly segment?: number | null;
	readonly parent?: string | null;
	readonly relationship?: string | null;
};

/** Core's shape: one kind's fields, and no field that is absent. */
function toSoqlPlace(flat: FlatSoqlPlace): SoqlPlace {
	switch (flat.kind) {
		case "field":
			return {
				kind: "field",
				object: flat.object ?? "",
				path: flat.path ?? [],
				segment: flat.segment ?? 0,
				...(flat.parent ? { parent: flat.parent } : {}),
			};
		case "object":
			return { kind: "object", object: flat.object ?? "" };
		case "relationship":
			return {
				kind: "relationship",
				parent: flat.parent ?? "",
				relationship: flat.relationship ?? "",
			};
		default:
			return { kind: "other" };
	}
}

/**
 * The Apex documents an editor has open, each kept with its syntax tree and
 * facts across requests and changed in place.
 */
export type ApexDocuments = {
	/** Opens a document, or replaces one open under the same name. */
	open(name: string, version: number, text: string): void;
	/**
	 * Applies one notification's content changes in order.
	 *
	 * @throws When the document is not open, the version is not newer, or a
	 * range is outside the text or splits a surrogate pair. The document is
	 * closed then, to be opened again with its whole text.
	 */
	change(
		name: string,
		version: number,
		changes: ReadonlyArray<OffsetChange>,
	): DocumentChange;
	/** Closes a document; false when it was not open. */
	close(name: string): boolean;
	version(name: string): number | undefined;
	text(name: string): string | undefined;
	/** The document's facts, encoded as a batch of one. */
	facts(name: string): EncodedFacts | undefined;
	/** Syntax errors in order of offset. */
	diagnostics(name: string): SyntaxDiagnostic[] | undefined;
	/** The declarations around an offset, innermost first. */
	enclosing(name: string, offset: number): EnclosingDeclaration[] | undefined;
	/**
	 * What completion and signature help need to know at an offset; undefined
	 * unless the document is open at exactly `version`.
	 */
	positionSyntax(
		name: string,
		version: number,
		offset: number,
	): PositionSyntax | undefined;
	/**
	 * What a name at an offset stands for in SOQL; undefined unless the
	 * document is open at exactly `version` and the offset lies in an
	 * inline query.
	 */
	soqlPlace(
		name: string,
		version: number,
		offset: number,
	): SoqlPlace | undefined;
	/** How many documents are open. */
	readonly size: number;
	/** Bytes the documents keep: texts, trees and offset maps. */
	readonly heapBytes: number;
	/** Frees the store; it must not be used afterwards. */
	dispose(): void;
};

/** Experimental project-local Rust semantic query workspace. */
export type SemanticWorkspace = {
	/** Replaces the initially empty project layout; set before indexing files. */
	setLayout(layout: NativeWorkspaceLayout): void;
	/** Indexes the initial source set without per-file invalidation work. */
	indexFiles(
		files: ReadonlyArray<NativeSourceFile>,
	): ReadonlyArray<NativeIndexedFacts>;
	/** Replaces or adds one Apex source file. */
	updateFile(path: string, text: string): SemanticUpdateReport;
	updateFileWithFacts(path: string, text: string): NativeUpdatedFacts;
	updateFileWithSyntaxDelta(
		path: string,
		text: string,
		delta: SyntaxDelta,
	): SemanticUpdateReport;
	/** Removes a file and its indexed answers. */
	removeFile(path: string): SemanticUpdateReport;
	/** Replaces one host-fed Salesforce object and its fields. */
	updateMetadataObject(object: NativeMetadataObject): number;
	/** Removes one host-fed Salesforce object. */
	removeMetadataObject(name: string): number;
	/** Atomically replaces one project's connected metadata snapshot. */
	replaceMetadataSnapshot(
		projectRoot: string,
		snapshot: NativeMetadataSnapshot,
	): number;
	/** Removes one project's connected metadata snapshot. */
	removeMetadataSnapshot(projectRoot: string): number;
	/** Resolves a previously parsed SOQL place from supplied metadata facts. */
	resolveSoqlPlace(place: SoqlPlace): SoqlResolution | undefined;
	resolveSoqlPlaceAt(
		file: string,
		place: SoqlPlace,
	): SoqlResolution | undefined;
	/** Type at a UTF-16 expression offset, or undefined when unsupported/unknown. */
	inferExpressionType(path: string, offset: number): string | undefined;
	/** Ephemeral Apex declarations importable by components in a project. */
	importableMethods(projectRoot: string): ReadonlyArray<ImportableMethod>;
	resolveDeclarationTypes(
		path: string,
		reference: string,
	): ReadonlyArray<ResolvedDeclarationType>;
	/** Rust-owned retained capacity estimate, excluding allocator overhead. */
	estimatedOwnedCapacityBytes(): number;
	/** Rust-owned retained capacity attributed by semantic subsystem. */
	estimatedOwnedCapacityBreakdown(): WorkspaceMemoryBreakdown;
	/** Accessible source signatures at a call in current source text. */
	signatureHelp(
		path: string,
		text: string,
		offset: number,
	): SignatureHelp | undefined;
	/** Unique source declaration for a body identifier, or undefined if uncertain. */
	definitionAt(path: string, offset: number): DefinitionLocation | undefined;
	/** References to a unique local/member/type; undefined means unresolved. */
	referencesAt(
		path: string,
		offset: number,
		includeDeclaration?: boolean,
	): ReadonlyArray<ReferenceLocation> | undefined;
	/** Metadata-backed completion for supported inline SOQL positions. */
	completionAt(
		path: string,
		text: string,
		offset: number,
	): CompletionResult | undefined;
	/** Source-symbol hover from the shared Rust resolver. */
	sourceHoverAt(path: string, offset: number): SourceHover | undefined;
	/** Retained typed dependency graph sizes. */
	dependencyStats(): DependencyStats;
	/** Releases retained workspace state; required for WebAssembly. */
	dispose(): void;
};

/** Experimental parser provenance for one semantic update. */
export type SyntaxDelta = {
	readonly oldRange: readonly [number, number];
	readonly newRange: readonly [number, number];
	readonly oldUtf16Range: readonly [number, number];
	readonly newUtf16Range: readonly [number, number];
	readonly fullReparse: boolean;
	readonly reparsedTokens: number;
};

export type DeclarationMember = {
	readonly kind: "method" | "constructor" | "field" | "property" | "enumValue";
	readonly name: string;
	readonly type?: string;
	readonly params: ReadonlyArray<{
		readonly name: string;
		readonly type: string;
	}>;
	readonly modifiers: ReadonlyArray<string>;
	readonly annotations: ReadonlyArray<{
		readonly name: string;
		readonly args: string;
	}>;
	/** UTF-16 offset of the declaration name. */
	readonly offset: number;
	/** Source metadata for an `@AuraEnabled` member. */
	readonly exposed?: {
		readonly line: number;
		readonly column: number;
		readonly docText?: string;
	};
};

export type DeclarationType = {
	readonly file: string;
	readonly qualifiedName: ReadonlyArray<string>;
	readonly name: string;
	readonly kind: "class" | "interface" | "enum" | "trigger";
	readonly modifiers: ReadonlyArray<string>;
	readonly superTypes: ReadonlyArray<string>;
	readonly members: ReadonlyArray<DeclarationMember>;
};

export type ImportableMethod = {
	readonly module: string;
	readonly owner: ImportableOwner;
	readonly method: DeclarationMember;
};

export type ImportableOwner = {
	readonly file: string;
	readonly name: string;
};

export type ResolvedDeclarationType = {
	readonly declaration: DeclarationType;
	readonly visibility: "own" | "declared" | "undeclared";
};

/** One source overload formatted for an editor. */
export type SemanticSignature = {
	readonly label: string;
	/** Parameter ranges in UTF-16 code units within `label`. */
	readonly parameters: ReadonlyArray<TextRange>;
	readonly declaration: DefinitionLocation;
};

/** One package dependency in the host-scanned Salesforce workspace. */
export type NativeDependencySpec = {
	readonly name: string;
	readonly packageId?: string;
	readonly versionId?: string;
};

/** One package directory in the host-scanned workspace. */
export type NativePackageUnit = {
	readonly root: string;
	readonly packageName?: string;
	readonly dependencies: ReadonlyArray<NativeDependencySpec>;
	readonly transitiveDependencies?: boolean;
	readonly packageIds?: ReadonlyArray<string>;
	readonly versionIds?: ReadonlyArray<string>;
};

/** One Salesforce project and its package directories. */
export type NativeProjectSpec = {
	readonly root: string;
	readonly namespace: string;
	readonly units: ReadonlyArray<NativePackageUnit>;
};

/** Host-scanned project/package visibility facts for the Rust workspace. */
export type NativeWorkspaceLayout = {
	readonly projects: ReadonlyArray<NativeProjectSpec>;
};

/** Source overloads and active argument at a call. */
export type SignatureHelp = {
	readonly signatures: ReadonlyArray<SemanticSignature>;
	readonly activeSignature: number;
	readonly activeParameter: number;
};

/** One metadata-backed completion item. */
export type CompletionItem = {
	readonly label: string;
	readonly kind:
		| "object"
		| "field"
		| "relationship"
		| "property"
		| "enum"
		| "constructor"
		| "type"
		| "method";
};

/** Metadata-backed completion at an inline SOQL position. */
export type CompletionResult = {
	readonly context:
		| "soql-object"
		| "soql-field"
		| "source-member"
		| "apex-type"
		| "constructor-field";
	readonly replace: TextRange;
	readonly items: ReadonlyArray<CompletionItem>;
	readonly unresolved?: string;
};

/** Source-symbol hover from an indexed source declaration. */
export type SourceHover = {
	readonly definition: DefinitionLocation;
	readonly contents: string;
};

/** Scope of one incremental source update. */
export type SemanticUpdateReport = {
	/** `Unchanged`, `PositionsOnly`, `SemanticChange` or `Removed`. */
	readonly kind: string;
	readonly changedTypes: number;
	readonly invalidatedBodies: number;
	readonly loweringMicros: number;
	readonly dependencyPrepareMicros: number;
	readonly dependencyPreparedBodies: number;
	readonly dependencyPreparedEdges: number;
	readonly dependencyBodyNamesMicros: number;
	readonly dependencyEdgeBuildMicros: number;
	readonly dependencySortDedupMicros: number;
	readonly dependencyReverseInsertMicros: number;
	readonly dependencyClearMicros: number;
	readonly dependencyPathStagingMicros: number;
	readonly dependencyStateInsertMicros: number;
	readonly dependencyCountMicros: number;
	readonly invalidationMicros: number;
	readonly dependencyRefreshMicros: number;
	readonly refreshedBodies: number;
	/** Position-independent bodies equal to their prior version. */
	readonly unchangedBodies: number;
	/** Position-independent declarations equal to their prior version. */
	readonly unchangedDeclarations: number;
	/** Total executable bodies in the replacement. */
	readonly totalBodies: number;
	/** Total declarations in the replacement. */
	readonly totalDeclarations: number;
	/** Bodies reused by a syntax-delta update. */
	readonly reusedBodies: number;
	/** Bodies lowered by a syntax-delta update. */
	readonly loweredBodies: number;
	/** Syntax-delta selection and application duration. */
	readonly deltaMicros: number;
};

/** Retained typed dependency graph sizes. */
export type DependencyStats = {
	readonly bodies: number;
	readonly edges: number;
	readonly reverseEntries: number;
	readonly memoryBytes: number;
	readonly bodyNameVectors: number;
	readonly bodyNameItems: number;
	readonly bodyNameCapacity: number;
	readonly bodyNameMin: number;
	readonly bodyNameMax: number;
	readonly bodyDependencyVectors: number;
	readonly bodyDependencyItems: number;
	readonly bodyDependencyCapacity: number;
	readonly bodyDependencyMin: number;
	readonly bodyDependencyMax: number;
};

/** Retained Rust-owned capacity attributed by semantic subsystem. */
export type WorkspaceMemoryBreakdown = {
	readonly retainedSyntaxTreeBytes: number;
	readonly bodyHirBytes: number;
	readonly internedNameBytes: number;
	readonly semanticIdentityBytes: number;
	readonly indexBytes: number;
	readonly sourcePositionBytes: number;
	readonly metadataBytes: number;
	readonly dependencyBytes: number;
	readonly cachedResultBytes: number;
	readonly totalBytes: number;
};

/** SOQL metadata hover and definition from the Rust workspace database. */
export type SoqlResolution = {
	readonly definition?: DefinitionLocation;
	readonly hover?: string;
};

/** A Salesforce field fact supplied by the host's metadata index. */
export type NativeMetadataField = {
	readonly name: string;
	readonly metadataType?: string;
	readonly apexType?: string;
	readonly referenceTo: ReadonlyArray<string>;
	readonly relationshipName?: string;
	readonly file: string;
	readonly offset: number;
};

/** A Salesforce object fact supplied by the host's metadata index. */
export type NativeMetadataChildRelationship = {
	readonly name: string;
	readonly childObject: string;
	readonly field: string;
	readonly file: string;
	readonly offset: number;
};

/** A Salesforce object fact supplied by the host's metadata index. */
export type NativeMetadataObject = {
	readonly name: string;
	readonly file?: string;
	readonly offset?: number;
	readonly fields: ReadonlyArray<NativeMetadataField>;
	readonly childRelationships?: ReadonlyArray<NativeMetadataChildRelationship>;
};

export type NativeMetadataSnapshot = {
	readonly origin: {
		readonly file: string;
		readonly orgId: string;
		readonly userId: string;
		readonly generation: number;
		readonly capturedAt: string;
	};
	readonly objects: ReadonlyArray<NativeMetadataObject>;
};

/** One Apex source file supplied for initial semantic indexing. */
export type NativeSourceFile = {
	readonly path: string;
	readonly text: string;
};

/** Rust parser facts returned with an indexed source batch. */
export type NativeIndexedFacts = {
	readonly path: string;
	readonly facts: NativeFacts;
};

/** Facts and invalidation returned by one Rust source update. */
export type NativeUpdatedFacts = {
	readonly facts?: NativeFacts;
	readonly report: SemanticUpdateReport;
};

/** Declaration name location, with offsets measured in UTF-16 code units. */
export type DefinitionLocation = {
	file: string;
	offset: number;
};

/** Identifier range in a source file, measured in UTF-16 code units. */
export type ReferenceLocation = DefinitionLocation & {
	length: number;
};

/** The operations both builds offer, with identical results. */
export type Backend = {
	readonly kind: BackendKind;
	readonly createRuntime: (threads?: number) => ComputeRuntime;
	tokenize(text: string): NativeTokens;
	/** One file's facts, for conformance: indexing uses `createFactsExtractor`. */
	extractFacts(text: string): NativeFacts;
	/**
	 * An extractor with its own threads: `threads` of them, or one per core
	 * when absent. WebAssembly always uses one.
	 */
	createFactsExtractor(threads?: number): FactsExtractor;
	/** An empty store; with `verify`, every edit is checked against a fresh parse. */
	createDocuments(verify?: boolean): ApexDocuments;
	/** Creates an experimental Rust semantic workspace from host workspace data. */
	createSemanticWorkspace(
		root: string,
		layout?: NativeWorkspaceLayout,
		runtime?: ComputeRuntime,
	): SemanticWorkspace;
};

/** Where `build:rust` puts the addon and the WebAssembly module. */
export const ARTIFACTS = join(__dirname, "..", "artifacts");

/** The C library a Linux addon links against; one build runs on one only. */
export type Libc = "gnu" | "musl";

/**
 * This process's C library on Linux. Node reports the glibc version it runs
 * on and nothing under musl, as on Alpine.
 */
export const linuxLibc = (): Libc => {
	const report = process.report?.getReport() as
		| { header?: { glibcVersionRuntime?: string } }
		| undefined;
	return report?.header?.glibcVersionRuntime ? "gnu" : "musl";
};

/**
 * The addon's file name for a platform, as `build:rust` names it:
 * `tatzeroko.darwin-arm64.node`, `tatzeroko.linux-x64-musl.node`. A Linux
 * name carries the C library, as builds for glibc and musl differ.
 */
export const addonName = (
	platform: string = process.platform,
	arch: string = process.arch,
	libc: Libc | undefined = platform === "linux" ? linuxLibc() : undefined,
) => `tatzeroko.${platform}-${arch}${libc ? `-${libc}` : ""}.node`;

type AddonExports = {
	tokenize(text: string): NativeTokens;
	extractFacts(text: string): NativeFacts;
	FactsExtractor: new (
		threads?: number,
	) => {
		readonly threads: number;
		extract(texts: ReadonlyArray<string>): EncodedFacts;
		dispose(): void;
	};
	ComputeRuntime: new (
		threads?: number,
	) => {
		readonly threads: number;
		readonly activeOperations: number;
		dispose(): void;
		createFactsExtractor(): InstanceType<AddonExports["FactsExtractor"]>;
		createSemanticWorkspace(
			root: string,
		): InstanceType<AddonExports["SemanticWorkspace"]>;
	};
	ApexDocuments: new (
		verify?: boolean,
	) => {
		open(name: string, version: number, text: string): void;
		change(
			name: string,
			version: number,
			changes: ReadonlyArray<OffsetChange>,
		): DocumentChange;
		close(name: string): boolean;
		version(name: string): number | null;
		text(name: string): string | null;
		facts(name: string): EncodedFacts | null;
		diagnostics(name: string): SyntaxDiagnostic[] | null;
		enclosing(name: string, offset: number): EnclosingDeclaration[] | null;
		positionSyntax(
			name: string,
			version: number,
			offset: number,
		): FlatPositionSyntax | null;
		soqlPlace(
			name: string,
			version: number,
			offset: number,
		): FlatSoqlPlace | null;
		readonly size: number;
		readonly heapBytes: number;
	};
	SemanticWorkspace: new (
		root: string,
	) => {
		setLayout(layoutJson: string): void;
		indexFiles(
			files: ReadonlyArray<NativeSourceFile>,
		): ReadonlyArray<NativeIndexedFacts>;
		updateFile(path: string, text: string): JsUpdateReport;
		updateFileWithFacts(path: string, text: string): NativeUpdatedFacts;
		updateFileWithSyntaxDelta(
			path: string,
			text: string,
			delta: SyntaxDelta,
		): JsUpdateReport;
		removeFile(path: string): JsUpdateReport;
		updateMetadataObject(object: NativeMetadataObject): number;
		removeMetadataObject(name: string): number;
		replaceMetadataSnapshot(
			projectRoot: string,
			snapshot: NativeMetadataSnapshot,
		): number;
		removeMetadataSnapshot(projectRoot: string): number;
		resolveSoqlPlace(place: SoqlPlace): SoqlResolution | null;
		resolveSoqlPlaceAt(file: string, place: SoqlPlace): SoqlResolution | null;
		inferExpressionType(path: string, offset: number): string | null;
		importableMethods(projectRoot: string): ReadonlyArray<ImportableMethod>;
		resolveDeclarationTypes(
			path: string,
			reference: string,
		): ReadonlyArray<ResolvedDeclarationType>;
		estimatedOwnedCapacityBytes(): number;
		estimatedOwnedCapacityBreakdown(): JsWorkspaceMemoryBreakdown;
		signatureHelp(
			path: string,
			text: string,
			offset: number,
		): SignatureHelp | null;
		definitionAt(path: string, offset: number): JsDefinitionLocation | null;
		referencesAt(
			path: string,
			offset: number,
			includeDeclaration: boolean,
		): JsReferenceLocation[] | null;
		completionAt(
			path: string,
			text: string,
			offset: number,
		): JsCompletionResult | null;
		sourceHoverAt(path: string, offset: number): JsSourceHover | null;
		dependencyStats(): JsDependencyStats;
		dispose?(): void;
	};
};

type JsDefinitionLocation = DefinitionLocation;
type JsReferenceLocation = ReferenceLocation;

/** What wasm-bindgen generates: the result owns WebAssembly memory until freed. */
type WasmExports = {
	tokenize(text: string): NativeTokens & { free(): void };
	/** JSON: one string crosses the boundary instead of a call per value. */
	extractFacts(text: string): string;
	extractEncodedFacts(texts: ReadonlyArray<string>): {
		readonly text: string;
		readonly lengths: Uint32Array;
		readonly data: Uint32Array;
		free(): void;
	};
	ApexDocuments: new (
		verify?: boolean,
	) => {
		open(name: string, version: number, text: string): void;
		/** JSON in and out. */
		change(name: string, version: number, changes: string): string;
		close(name: string): boolean;
		version(name: string): number | undefined;
		text(name: string): string | undefined;
		facts(name: string):
			| {
					readonly text: string;
					readonly lengths: Uint32Array;
					readonly data: Uint32Array;
					free(): void;
			  }
			| undefined;
		/** JSON. */
		diagnostics(name: string): string | undefined;
		/** JSON. */
		enclosing(name: string, offset: number): string | undefined;
		/** JSON. */
		positionSyntax(
			name: string,
			version: number,
			offset: number,
		): string | undefined;
		/** JSON. */
		soqlPlace(
			name: string,
			version: number,
			offset: number,
		): string | undefined;
		readonly size: number;
		readonly heapBytes: number;
		free(): void;
	};
	SemanticWorkspace: new (
		root: string,
	) => {
		setLayout(layoutJson: string): void;
		indexFiles(filesJson: string): string;
		updateFile(path: string, text: string): string;
		updateFileWithFacts(path: string, text: string): string;
		updateFileWithSyntaxDelta(
			path: string,
			text: string,
			delta: string,
		): string;
		removeFile(path: string): string;
		updateMetadataObject(object: string): number;
		removeMetadataObject(name: string): number;
		replaceMetadataSnapshot(projectRoot: string, snapshot: string): number;
		removeMetadataSnapshot(projectRoot: string): number;
		resolveSoqlPlace(place: string): string | undefined;
		resolveSoqlPlaceAt(file: string, place: string): string | undefined;
		inferExpressionType(path: string, offset: number): string | undefined;
		importableMethods(projectRoot: string): string;
		resolveDeclarationTypes(path: string, reference: string): string;
		estimatedOwnedCapacityBytes(): number;
		estimatedOwnedCapacityBreakdown(): string;
		signatureHelp(
			path: string,
			text: string,
			offset: number,
		): string | undefined;
		definitionAt(path: string, offset: number): string | undefined;
		referencesAt(
			path: string,
			offset: number,
			includeDeclaration: boolean,
		): string | undefined;
		completionAt(
			path: string,
			text: string,
			offset: number,
		): string | undefined;
		sourceHoverAt(path: string, offset: number): string | undefined;
		dependencyStats(): string;
		free(): void;
	};
};

type JsCompletionResult = {
	context:
		| "soql-object"
		| "soql-field"
		| "source-member"
		| "apex-type"
		| "constructor-field";
	replaceOffset: number;
	replaceLength: number;
	items: ReadonlyArray<CompletionItem>;
	unresolved?: string;
};

type JsSourceHover = {
	definition: DefinitionLocation;
	contents: string;
};

type JsUpdateReport = SemanticUpdateReport;
type JsDependencyStats = DependencyStats;
type JsWorkspaceMemoryBreakdown = WorkspaceMemoryBreakdown;

type NativeSemanticInstance = InstanceType<AddonExports["SemanticWorkspace"]>;

const wrapNativeSemanticWorkspace = (
	workspace: NativeSemanticInstance,
	layout?: NativeWorkspaceLayout,
): SemanticWorkspace => {
	if (layout) {
		workspace.setLayout(JSON.stringify(layout));
	}
	return {
		setLayout: (nextLayout) => workspace.setLayout(JSON.stringify(nextLayout)),
		indexFiles: (files) => workspace.indexFiles(files),
		updateFile: (path, text) => workspace.updateFile(path, text),
		updateFileWithFacts: (path, text) =>
			workspace.updateFileWithFacts(path, text),
		updateFileWithSyntaxDelta: (path, text, delta) =>
			workspace.updateFileWithSyntaxDelta(path, text, delta),
		removeFile: (path) => workspace.removeFile(path),
		updateMetadataObject: (object) => workspace.updateMetadataObject(object),
		removeMetadataObject: (name) => workspace.removeMetadataObject(name),
		replaceMetadataSnapshot: (projectRoot, snapshot) =>
			workspace.replaceMetadataSnapshot(projectRoot, snapshot),
		removeMetadataSnapshot: (projectRoot) =>
			workspace.removeMetadataSnapshot(projectRoot),
		resolveSoqlPlace: (place) => {
			const answer = workspace.resolveSoqlPlace(place);
			return answer
				? {
						...(answer.definition ? { definition: answer.definition } : {}),
						...(answer.hover ? { hover: answer.hover } : {}),
					}
				: undefined;
		},
		resolveSoqlPlaceAt: (file, place) => {
			const answer = workspace.resolveSoqlPlaceAt(file, place);
			return answer
				? {
						...(answer.definition ? { definition: answer.definition } : {}),
						...(answer.hover ? { hover: answer.hover } : {}),
					}
				: undefined;
		},
		inferExpressionType: (path, offset) =>
			workspace.inferExpressionType(path, offset) ?? undefined,
		importableMethods: (projectRoot) =>
			workspace.importableMethods(projectRoot),
		resolveDeclarationTypes: (path, reference) =>
			workspace.resolveDeclarationTypes(path, reference),
		estimatedOwnedCapacityBytes: () => workspace.estimatedOwnedCapacityBytes(),
		estimatedOwnedCapacityBreakdown: () =>
			workspace.estimatedOwnedCapacityBreakdown(),
		signatureHelp: (path, text, offset) =>
			workspace.signatureHelp(path, text, offset) ?? undefined,
		definitionAt: (path, offset) =>
			workspace.definitionAt(path, offset) ?? undefined,
		referencesAt: (path, offset, includeDeclaration = true) =>
			workspace.referencesAt(path, offset, includeDeclaration) ?? undefined,
		completionAt: (path, text, offset) => {
			const result = workspace.completionAt(path, text, offset);
			return result
				? {
						context: result.context,
						replace: [
							result.replaceOffset,
							result.replaceOffset + result.replaceLength,
						],
						items: result.items,
						...(result.unresolved ? { unresolved: result.unresolved } : {}),
					}
				: undefined;
		},
		sourceHoverAt: (path, offset) =>
			workspace.sourceHoverAt(path, offset) ?? undefined,
		dependencyStats: () => workspace.dependencyStats(),
		dispose: () => workspace.dispose?.(),
	};
};

/**
 * Loads one build from `artifacts`.
 *
 * @throws When that build is missing or cannot load on this platform.
 */
export function loadBackend(
	kind: BackendKind,
	artifacts: string = ARTIFACTS,
): Backend {
	if (kind === "native") {
		const addon = require(join(artifacts, addonName())) as AddonExports;
		return {
			kind,
			createRuntime(threads) {
				const runtime = new addon.ComputeRuntime(threads);
				return {
					kind,
					threads: runtime.threads,
					get activeOperations() {
						return runtime.activeOperations;
					},
					dispose: () => runtime.dispose(),
					createFactsExtractor: () => {
						const extractor = runtime.createFactsExtractor();
						return {
							threads: extractor.threads,
							extract: (texts) => extractor.extract(texts),
							dispose: () => extractor.dispose?.(),
						};
					},
					createSemanticWorkspace: (root, layout) =>
						wrapNativeSemanticWorkspace(
							runtime.createSemanticWorkspace(root),
							layout,
						),
				};
			},
			tokenize: (text) => addon.tokenize(text),
			extractFacts: (text) => addon.extractFacts(text),
			createFactsExtractor(threads) {
				const extractor = new addon.FactsExtractor(threads);
				return {
					threads: extractor.threads,
					extract: (texts) => extractor.extract(texts),
					dispose: () => extractor.dispose(),
				};
			},
			createDocuments(verify) {
				const documents = new addon.ApexDocuments(verify);
				return {
					open: (name, version, text) => documents.open(name, version, text),
					change: (name, version, changes) =>
						documents.change(name, version, changes),
					close: (name) => documents.close(name),
					version: (name) => documents.version(name) ?? undefined,
					text: (name) => documents.text(name) ?? undefined,
					facts: (name) => documents.facts(name) ?? undefined,
					diagnostics: (name) => documents.diagnostics(name) ?? undefined,
					enclosing: (name, offset) =>
						documents.enclosing(name, offset) ?? undefined,
					positionSyntax(name, version, offset) {
						const flat = documents.positionSyntax(name, version, offset);
						return flat ? toPositionSyntax(flat) : undefined;
					},
					soqlPlace(name, version, offset) {
						const flat = documents.soqlPlace(name, version, offset);
						return flat ? toSoqlPlace(flat) : undefined;
					},
					get size() {
						return documents.size;
					},
					get heapBytes() {
						return documents.heapBytes;
					},
					// The addon's store is freed when it is collected.
					dispose: () => {},
				};
			},
			createSemanticWorkspace(root, layout, runtime) {
				if (runtime?.kind === kind) {
					return runtime.createSemanticWorkspace(root, layout);
				}
				const workspace = new addon.SemanticWorkspace(root);
				return wrapNativeSemanticWorkspace(workspace, layout);
			},
		};
	}

	const wasm = require(
		join(artifacts, "wasm", "tatzeroko_wasm.js"),
	) as WasmExports;
	return {
		kind,
		createRuntime() {
			let disposed = false;
			const children = new Set<() => void>();
			const guardChild = <T extends object>(
				child: T,
				isDisposed: () => boolean,
				dispose: () => void,
			): T =>
				new Proxy(child, {
					get(target, property, receiver) {
						if (property === "dispose") {
							return dispose;
						}
						const value = Reflect.get(target, property, receiver);
						if (typeof value !== "function") {
							return value;
						}
						return (...args: ReadonlyArray<unknown>) => {
							if (isDisposed()) {
								throw new Error("the compute runtime is disposed");
							}
							return value.apply(target, args);
						};
					},
				});
			return {
				kind,
				threads: 1,
				activeOperations: 0,
				dispose: () => {
					disposed = true;
					for (const dispose of children) {
						dispose();
					}
					children.clear();
				},
				createFactsExtractor: () => {
					if (disposed) {
						throw new Error("the compute runtime is disposed");
					}
					const child = this.createFactsExtractor();
					let childDisposed = false;
					const dispose = () => {
						if (!childDisposed) {
							childDisposed = true;
							child.dispose();
							children.delete(dispose);
						}
					};
					children.add(dispose);
					return guardChild(child, () => disposed || childDisposed, dispose);
				},
				createSemanticWorkspace: (root, layout) => {
					if (disposed) {
						throw new Error("the compute runtime is disposed");
					}
					const child = this.createSemanticWorkspace(root, layout);
					let childDisposed = false;
					const dispose = () => {
						if (!childDisposed) {
							childDisposed = true;
							child.dispose();
							children.delete(dispose);
						}
					};
					children.add(dispose);
					return guardChild(child, () => disposed || childDisposed, dispose);
				},
			};
		},
		tokenize(text) {
			const tokens = wasm.tokenize(text);
			try {
				// Each getter copies its array out of WebAssembly memory.
				const { count, kind, start, end, docs } = tokens;
				return { count, kind, start, end, docs };
			} finally {
				tokens.free();
			}
		},
		extractFacts: (text) => JSON.parse(wasm.extractFacts(text)) as NativeFacts,
		createFactsExtractor: () => ({
			threads: 1,
			extract(texts) {
				const encoded = wasm.extractEncodedFacts(texts);
				try {
					// Each getter copies its value out of WebAssembly memory.
					const { text, lengths, data } = encoded;
					return { text, lengths, data };
				} finally {
					encoded.free();
				}
			},
			// One WebAssembly instance, on the calling thread: nothing to stop.
			dispose: () => {},
		}),
		createDocuments(verify) {
			const documents = new wasm.ApexDocuments(verify);
			return {
				open: (name, version, text) => documents.open(name, version, text),
				change: (name, version, changes) =>
					JSON.parse(
						documents.change(name, version, JSON.stringify(changes)),
					) as DocumentChange,
				close: (name) => documents.close(name),
				version: (name) => documents.version(name),
				text: (name) => documents.text(name),
				facts(name) {
					const encoded = documents.facts(name);
					if (!encoded) {
						return undefined;
					}
					try {
						// Each getter copies its value out of WebAssembly memory.
						const { text, lengths, data } = encoded;
						return { text, lengths, data };
					} finally {
						encoded.free();
					}
				},
				diagnostics(name) {
					const json = documents.diagnostics(name);
					return json === undefined
						? undefined
						: (JSON.parse(json) as SyntaxDiagnostic[]);
				},
				enclosing(name, offset) {
					const json = documents.enclosing(name, offset);
					return json === undefined
						? undefined
						: (JSON.parse(json) as EnclosingDeclaration[]);
				},
				positionSyntax(name, version, offset) {
					const json = documents.positionSyntax(name, version, offset);
					return json === undefined
						? undefined
						: toPositionSyntax(JSON.parse(json) as FlatPositionSyntax);
				},
				soqlPlace(name, version, offset) {
					const json = documents.soqlPlace(name, version, offset);
					return json === undefined
						? undefined
						: toSoqlPlace(JSON.parse(json) as FlatSoqlPlace);
				},
				get size() {
					return documents.size;
				},
				get heapBytes() {
					return documents.heapBytes;
				},
				// WebAssembly memory is not collected: the store must be freed.
				dispose: () => documents.free(),
			};
		},
		createSemanticWorkspace(root, layout, runtime) {
			if (runtime?.kind === kind) {
				return runtime.createSemanticWorkspace(root, layout);
			}
			const workspace = new wasm.SemanticWorkspace(root);
			if (layout) {
				workspace.setLayout(JSON.stringify(layout));
			}
			let disposed = false;
			return {
				setLayout: (nextLayout) =>
					workspace.setLayout(JSON.stringify(nextLayout)),
				indexFiles: (files) =>
					JSON.parse(
						workspace.indexFiles(JSON.stringify(files)),
					) as ReadonlyArray<NativeIndexedFacts>,
				updateFile: (path, text) =>
					JSON.parse(workspace.updateFile(path, text)) as SemanticUpdateReport,
				updateFileWithFacts: (path, text) =>
					JSON.parse(
						workspace.updateFileWithFacts(path, text),
					) as NativeUpdatedFacts,
				updateFileWithSyntaxDelta: (path, text, delta) =>
					JSON.parse(
						workspace.updateFileWithSyntaxDelta(
							path,
							text,
							JSON.stringify(delta),
						),
					) as SemanticUpdateReport,
				removeFile: (path) =>
					JSON.parse(workspace.removeFile(path)) as SemanticUpdateReport,
				updateMetadataObject: (object) =>
					workspace.updateMetadataObject(JSON.stringify(object)),
				removeMetadataObject: (name) => workspace.removeMetadataObject(name),
				replaceMetadataSnapshot: (projectRoot, snapshot) =>
					workspace.replaceMetadataSnapshot(
						projectRoot,
						JSON.stringify(snapshot),
					),
				removeMetadataSnapshot: (projectRoot) =>
					workspace.removeMetadataSnapshot(projectRoot),
				resolveSoqlPlace: (place) => {
					const answer = workspace.resolveSoqlPlace(JSON.stringify(place));
					return answer === undefined
						? undefined
						: (JSON.parse(answer) as SoqlResolution);
				},
				resolveSoqlPlaceAt: (file, place) => {
					const answer = workspace.resolveSoqlPlaceAt(
						file,
						JSON.stringify(place),
					);
					return answer === undefined
						? undefined
						: (JSON.parse(answer) as SoqlResolution);
				},
				inferExpressionType: (path, offset) =>
					workspace.inferExpressionType(path, offset),
				importableMethods: (projectRoot) =>
					JSON.parse(
						workspace.importableMethods(projectRoot),
					) as ReadonlyArray<ImportableMethod>,
				resolveDeclarationTypes: (path, reference) =>
					JSON.parse(
						workspace.resolveDeclarationTypes(path, reference),
					) as ReadonlyArray<ResolvedDeclarationType>,
				estimatedOwnedCapacityBytes: () =>
					workspace.estimatedOwnedCapacityBytes(),
				estimatedOwnedCapacityBreakdown: () =>
					JSON.parse(
						workspace.estimatedOwnedCapacityBreakdown(),
					) as WorkspaceMemoryBreakdown,
				signatureHelp: (path, text, offset) => {
					const help = workspace.signatureHelp(path, text, offset);
					return help === undefined
						? undefined
						: (JSON.parse(help) as SignatureHelp);
				},
				definitionAt: (path, offset) => {
					const definition = workspace.definitionAt(path, offset);
					return definition === undefined
						? undefined
						: (JSON.parse(definition) as DefinitionLocation);
				},
				referencesAt: (path, offset, includeDeclaration = true) => {
					const references = workspace.referencesAt(
						path,
						offset,
						includeDeclaration,
					);
					return references === undefined
						? undefined
						: (JSON.parse(references) as ReadonlyArray<ReferenceLocation>);
				},
				completionAt: (path, text, offset) => {
					const result = workspace.completionAt(path, text, offset);
					if (result === undefined) {
						return undefined;
					}
					const parsed = JSON.parse(result) as JsCompletionResult;
					return {
						context: parsed.context,
						replace: [
							parsed.replaceOffset,
							parsed.replaceOffset + parsed.replaceLength,
						],
						items: parsed.items,
						...(parsed.unresolved ? { unresolved: parsed.unresolved } : {}),
					};
				},
				sourceHoverAt: (path, offset) => {
					const hover = workspace.sourceHoverAt(path, offset);
					return hover === undefined
						? undefined
						: (JSON.parse(hover) as SourceHover);
				},
				dependencyStats: () =>
					JSON.parse(workspace.dependencyStats()) as DependencyStats,
				dispose: () => {
					if (!disposed) {
						disposed = true;
						workspace.free();
					}
				},
			};
		},
	};
}
