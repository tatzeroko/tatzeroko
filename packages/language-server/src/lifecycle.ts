import { normalizePath } from "@tatzeroko/core";
import type { ComputeRuntime } from "@tatzeroko/native";
import {
	DidChangeWatchedFilesNotification,
	FileChangeType,
	type FileEvent,
	type InitializeParams,
	type InitializeResult,
	TextDocumentSyncKind,
	WatchKind,
} from "vscode-languageserver/node";
import {
	APEX_FACTS_BACKEND_KINDS,
	type ApexFactsBackendKind,
	DEFAULT_APEX_FACTS_BACKEND,
	loadApexFactsBackend,
} from "./apex-facts-backend";
import type { OrgBinding } from "./connected";
import { type ServerContext, type ServerOptions, toPath } from "./context";
import { createNativeOverlay, type FileChange } from "./native-overlay";
import type { FeatureMode } from "./routing";
import {
	loadRustSemanticBackend,
	type RustSemanticBackendKind,
} from "./rust-semantic-backend";
import { createWorkspaceService } from "./workspace";

/** Files whose changes on disk the workspace service follows. */
const WATCHED_FILE_PATTERNS = [
	"**/*.{cls,trigger}",
	"**/sfdx-project.json",
	"**/lwc/*/*.{js,ts,html}",
	"**/lwc/*/__tests__/**/*.{js,ts}",
	"**/aura/*/*.{cmp,app,js}",
	"**/*.{page,component,layout,flow,flexipage,permissionset,profile,quickAction}",
	"**/*-meta.xml",
	"**/.sfdx/tools/sobjects/*/*.cls",
];

/**
 * Files TypeScript 7 reads, followed for the overlay when created or
 * changed; some match the patterns above too. Deletions of every file are
 * already reported.
 */
const NATIVE_WATCHED_FILE_PATTERNS = [
	"**/{jsconfig,tsconfig}.json",
	// Also the Salesforce extensions' declarations in `.sfdx/typings/lwc`.
	"**/lwc/**/*.{js,ts}",
];

/** The protocol's change types, as the overlay names them. */
const FILE_CHANGE_KINDS: Readonly<Record<number, FileChange["kind"]>> = {
	[FileChangeType.Created]: "created",
	[FileChangeType.Changed]: "changed",
	[FileChangeType.Deleted]: "deleted",
};

/**
 * Registers initialization, shutdown and the synchronization of open
 * documents and files on disk with the workspace service and the overlay.
 */
export const decorateLifecycle = (context: ServerContext): void => {
	decorateInitialize(context);
	decorateInitialized(context);
	decorateShutdown(context);
	decorateFileSynchronization(context);
	decorateSettings(context);
	decorateConnected(context);
};

/**
 * Takes the client's org bindings and cache folder, sent at start, when the
 * bindings change and after a sync, and reads the bound projects' schema
 * snapshots again. Reading the cache never contacts an org.
 */
const decorateConnected = ({ connection, state }: ServerContext) => {
	connection.onNotification("tatzeroko/connected", async (value: unknown) => {
		const { cacheRoot, bindings } = readConnectedOptions(value);
		const changes = await state.connected.refresh(cacheRoot, bindings);
		state.service?.setSchemaSnapshots(changes);
	});
};

/**
 * The cache folder and bindings of a `tatzeroko/connected` notification.
 * Bindings that are not a project folder and an alias are left out.
 */
const readConnectedOptions = (
	value: unknown,
): { cacheRoot?: string; bindings: OrgBinding[] } => {
	if (typeof value !== "object" || value === null) {
		return { bindings: [] };
	}
	const { cacheRoot, bindings } = value as Record<string, unknown>;
	const isBinding = (binding: unknown): binding is OrgBinding =>
		typeof binding === "object" &&
		binding !== null &&
		typeof (binding as OrgBinding).project === "string" &&
		typeof (binding as OrgBinding).alias === "string";
	return {
		...(typeof cacheRoot === "string" ? { cacheRoot } : {}),
		bindings: Array.isArray(bindings) ? bindings.filter(isBinding) : [],
	};
};

/**
 * Takes the Apex feature settings the client sends when they, or Salesforce's
 * extensions, change, so that the next request answers by them.
 */
const decorateSettings = ({ connection, state }: ServerContext) => {
	connection.onNotification("tatzeroko/settings", (value: unknown) => {
		if (typeof value !== "object" || value === null) {
			return;
		}
		state.options = {
			...state.options,
			...readFeatureSettings(value as Record<string, unknown>),
		};
	});
};

/**
 * Creates the workspace service, and the TypeScript 7 overlay when the client
 * names a TypeScript 7 package. Indexing waits for `initialized`.
 */
const decorateInitialize = ({
	connection,
	documents,
	state,
}: ServerContext) => {
	connection.onInitialize((params): InitializeResult => {
		const options = readServerOptions(params.initializationOptions);
		state.options = options;
		state.canLabelParameterOffsets =
			params.capabilities.textDocument?.signatureHelp?.signatureInformation
				?.parameterInformation?.labelOffsetSupport === true;
		state.canWatchFiles =
			params.capabilities.workspace?.didChangeWatchedFiles
				?.dynamicRegistration === true;
		// The `workspaceRoot` option fixes the one folder indexed.
		state.canFollowWorkspaceFolders =
			params.capabilities.workspace?.workspaceFolders === true &&
			typeof options.workspaceRoot !== "string";

		const roots = workspaceRoots(params, options);
		state.salesforceRoot = roots[0] && normalizePath(roots[0]);
		let rustSemantic = options.rustSemanticBackend
			? loadRustSemanticBackend(
					options.rustSemanticBackend,
					options.nativeArtifacts,
				)
			: undefined;
		let rustSemanticRuntime: ComputeRuntime | undefined;
		if (rustSemantic && !rustSemantic.failure && rustSemantic.createRuntime) {
			try {
				rustSemanticRuntime = rustSemantic.createRuntime();
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				rustSemantic = {
					...rustSemantic,
					failure: `cannot create Rust compute runtime: ${reason}`,
				};
			}
		}
		state.service = createWorkspaceService({
			roots,
			onTypings: (projects) => {
				state.overlay?.setTypings(projects);
				void connection.sendNotification("tatzeroko/typings", { projects });
			},
			log: (message) => connection.console.error(message),
			onState: (indexState) =>
				void connection.sendNotification("tatzeroko/state", indexState),
			apexFacts: loadApexFactsBackend(
				options.apexFactsBackend ?? DEFAULT_APEX_FACTS_BACKEND,
				options.nativeArtifacts,
				undefined,
				rustSemanticRuntime,
			),
			...(rustSemantic
				? {
						rustSemantic,
						rustSemanticRuntime,
					}
				: {}),
		});

		if (options.nativeTypeScript) {
			state.overlay = createNativeOverlay({
				typescript: options.nativeTypeScript,
				openText: (file) => state.service?.openText(normalizePath(file)),
				openFiles: () =>
					documents.all().flatMap(({ uri }) => {
						const file = toPath(uri);
						return file ? [normalizePath(file)] : [];
					}),
				log: (message) => connection.console.warn(message),
			});
		}

		return {
			capabilities: {
				textDocumentSync: TextDocumentSyncKind.Incremental,
				definitionProvider: true,
				// Tags and attributes in templates, as completion is.
				hoverProvider: true,
				// Tags and attributes in templates; SOQL, constructor fields and binds in Apex.
				completionProvider: {
					triggerCharacters: ["<", "-", " ", ".", ":", "(", ","],
				},
				signatureHelpProvider: { triggerCharacters: ["(", ","] },
				referencesProvider: true,
				...(state.canFollowWorkspaceFolders
					? {
							workspace: {
								workspaceFolders: {
									supported: true,
									changeNotifications: true,
								},
							},
						}
					: {}),
			},
		};
	});
};

const decorateInitialized = ({ connection, state }: ServerContext) => {
	connection.onInitialized(() => {
		if (state.canWatchFiles) {
			// A client may refuse; files then change only as edits in the editor.
			void connection.client
				.register(DidChangeWatchedFilesNotification.type, {
					watchers: [
						...WATCHED_FILE_PATTERNS.map((globPattern) => ({ globPattern })),
						...(state.overlay ? NATIVE_WATCHED_FILE_PATTERNS : []).map(
							(globPattern) => ({
								globPattern,
								kind: WatchKind.Create | WatchKind.Change,
							}),
						),
						// Folders created, moved or deleted, which match none of the
						// patterns above; editors report one event for all they hold.
						{ globPattern: "**/*", kind: WatchKind.Create | WatchKind.Delete },
					],
				})
				.catch((error: unknown) => {
					connection.console.error(
						`[tatzeroko] files changed outside the editor are not followed: the client refused to watch them (${error instanceof Error ? error.message : String(error)})`,
					);
				});
		}

		if (state.canFollowWorkspaceFolders) {
			connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
				const toPaths = (folders: ReadonlyArray<{ uri: string }>) =>
					folders.flatMap(({ uri }) => toPath(uri) ?? []);
				state.service?.workspaceFoldersChanged(
					toPaths(added),
					toPaths(removed),
				);
			});
		}

		void state.service?.initialize();
	});
};

const decorateShutdown = ({ connection, state }: ServerContext) => {
	connection.onShutdown(async () => {
		state.overlay?.dispose();
		await state.service?.dispose();
		state.service = undefined;
	});
};

/**
 * Forwards open-document edits and closes, and file changes on disk, to the
 * workspace service and the overlay. Unsaved text reaches the workspace
 * service and marks the script as changed for the overlay.
 */
const decorateFileSynchronization = ({
	connection,
	documents,
	lastEdit,
	state,
}: ServerContext) => {
	connection.onDidChangeWatchedFiles(({ changes }) => {
		// Patterns overlap, and the client sends each match.
		const files = [...new Set(changes.flatMap(({ uri }) => toPath(uri) ?? []))];
		state.service?.filesChanged(files);
		state.overlay?.filesChanged(changes.flatMap(toFileChange));
	});

	documents.onDidOpen(({ document }) => {
		const file = toPath(document.uri);
		if (file) {
			state.overlay?.documentOpened(file);
		}
	});

	documents.onDidChangeContent(({ document }) => {
		const file = toPath(document.uri);
		if (!file) {
			return;
		}
		state.service?.documentChanged(
			file,
			document.getText(),
			lastEdit(document) ?? { version: document.version },
		);
		state.overlay?.documentChanged(file);
	});

	documents.onDidClose(({ document }) => {
		const file = toPath(document.uri);
		if (!file) {
			return;
		}
		state.service?.documentClosed(file);
		state.overlay?.documentChanged(file);
	});
};

/** A watched file's change, for the overlay; none for an unknown type or URI. */
const toFileChange = ({ uri, type }: FileEvent): FileChange[] => {
	const file = toPath(uri);
	const kind = FILE_CHANGE_KINDS[type];
	return file && kind ? [{ file, kind }] : [];
};

/**
 * The client's options, keeping only values of the expected type: they come
 * from any client, and a wrong type is treated as not set.
 */
const readServerOptions = (value: unknown): ServerOptions => {
	if (typeof value !== "object" || value === null) {
		return {};
	}

	const options = value as Record<string, unknown>;
	const stringOption = (name: string) =>
		typeof options[name] === "string" ? (options[name] as string) : undefined;

	return {
		workspaceRoot: stringOption("workspaceRoot"),
		nativeTypeScript: stringOption("nativeTypeScript"),
		nativeArtifacts: stringOption("nativeArtifacts"),
		scriptNavigation: options.scriptNavigation === true,
		crossProjectApex: options.crossProjectApex === true,
		apexFactsBackend: APEX_FACTS_BACKEND_KINDS.find(
			(kind): kind is ApexFactsBackendKind => kind === options.apexFactsBackend,
		),
		rustSemanticBackend: ["native", "wasm"].find(
			(kind): kind is RustSemanticBackendKind =>
				kind === options.rustSemanticBackend,
		),
		...readFeatureSettings(options),
	};
};

const FEATURE_MODES: ReadonlyArray<FeatureMode> = ["auto", "always", "off"];
const SALESFORCE_STATES = ["present", "absent"] as const;

/**
 * The Apex feature settings among a client's options, which it sends at
 * start and again in `tatzeroko/settings` when they change. A missing or
 * unknown value is left out, which means `auto`.
 */
const readFeatureSettings = (
	options: Record<string, unknown>,
): Pick<
	ServerOptions,
	"apexCompletion" | "apexSignatureHelp" | "salesforceApex"
> => {
	const mode = (name: string) =>
		FEATURE_MODES.find((candidate) => candidate === options[name]);
	const salesforceApex = options.salesforceApex;
	return {
		apexCompletion: mode("apexCompletion"),
		apexSignatureHelp: mode("apexSignatureHelp"),
		salesforceApex: SALESFORCE_STATES.find(
			(candidate) => candidate === salesforceApex,
		),
	};
};

/**
 * The folders to index: the `workspaceRoot` option, or else the client's
 * workspace folders, or else its root URI.
 */
const workspaceRoots = (
	params: InitializeParams,
	options: ServerOptions,
): string[] => {
	if (typeof options.workspaceRoot === "string") {
		return [options.workspaceRoot];
	}

	const uris = params.workspaceFolders?.map(({ uri }) => uri) ?? [];
	if (uris.length === 0 && params.rootUri) {
		uris.push(params.rootUri);
	}

	return uris.flatMap((uri) => toPath(uri) ?? []);
};
