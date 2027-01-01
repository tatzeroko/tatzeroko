import { normalizePath } from "@tatzeroko/core";
import {
	DidChangeWatchedFilesNotification,
	DocumentSymbolRequest,
	FileChangeType,
	type FileEvent,
	type InitializeParams,
	type InitializeResult,
	TextDocumentSyncKind,
	WatchKind,
} from "vscode-languageserver/node";
import {
	APEX_BACKEND_KINDS,
	DEFAULT_APEX_BACKEND,
	loadApexBackend,
} from "./apex-backend";
import type { OrgBinding } from "./connected";
import { type ServerContext, type ServerOptions, toPath } from "./context";
import { createNativeOverlay, type FileChange } from "./native-overlay";
import { type FeatureMode, shouldAnswerApexDocumentSymbols } from "./routing";
import { createTypingsChannel } from "./typings-channel";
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

/** The Apex files on disk, which the Apex-only features name. */
const APEX_SELECTOR = [{ scheme: "file", pattern: "**/*.{cls,trigger}" }];

/** The files the server gives document symbols for. */
const DOCUMENT_SYMBOL_SELECTOR = APEX_SELECTOR;

/** Names Tatzeroko's outline where an editor shows several for a document. */
const DOCUMENT_SYMBOL_LABEL = "Tatzeroko";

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
const decorateSettings = (context: ServerContext) => {
	const { connection, state } = context;
	connection.onNotification("tatzeroko/settings", (value: unknown) => {
		if (typeof value !== "object" || value === null) {
			return;
		}
		state.options = {
			...state.options,
			...readFeatureSettings(value as Record<string, unknown>),
		};
		syncDocumentSymbols(context);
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
		const documentSymbol = params.capabilities.textDocument?.documentSymbol;
		state.canRegisterDocumentSymbols =
			documentSymbol?.dynamicRegistration === true;
		state.canNestDocumentSymbols =
			documentSymbol?.hierarchicalDocumentSymbolSupport === true;
		state.canResolveWorkspaceSymbols =
			params.capabilities.workspace?.symbol?.resolveSupport?.properties?.includes(
				"location.range",
			) === true;
		state.canLinkImplementations =
			params.capabilities.textDocument?.implementation?.linkSupport === true;
		state.canLinkDefinitions =
			params.capabilities.textDocument?.definition?.linkSupport === true;
		// The `workspaceRoot` option fixes the one folder indexed.
		state.canFollowWorkspaceFolders =
			params.capabilities.workspace?.workspaceFolders === true &&
			typeof options.workspaceRoot !== "string";

		const roots = workspaceRoots(params, options);
		state.salesforceRoot = roots[0] && normalizePath(roots[0]);
		const apex = loadApexBackend(
			options.apexBackend ?? DEFAULT_APEX_BACKEND,
			options.nativeArtifacts,
		);
		if ("failure" in apex) {
			connection.console.error(
				`[tatzeroko] Apex is not answered: the ${apex.name} build of its engine ${apex.failure}`,
			);
		}
		if (options.typingsChannel) {
			state.typingsChannel = createTypingsChannel(
				options.typingsChannel,
				(message) => connection.console.error(message),
			);
		}
		state.service = createWorkspaceService({
			roots,
			onTypings: (projects) => {
				state.overlay?.setTypings(projects);
				state.typingsChannel?.publish(projects);
				if (options.typingsNotification !== false) {
					void connection.sendNotification("tatzeroko/typings", { projects });
				}
			},
			log: (message) => connection.console.error(message),
			onState: (indexState) =>
				void connection.sendNotification("tatzeroko/state", indexState),
			apex,
			crossProjectApex: options.crossProjectApex === true,
			lwcTemplateNavigation: options.lwcTemplateNavigation === true,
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
				// Apex types and members of every project; ranges on resolve.
				workspaceSymbolProvider: { resolveProvider: true },
				// Apex only: VS Code asks the first type hierarchy provider of a
				// document alone, so a wider selector would hide others'.
				typeHierarchyProvider: { documentSelector: APEX_SELECTOR },
				implementationProvider: { documentSelector: APEX_SELECTOR },
				// Apex only, for the same reason as the type hierarchy.
				callHierarchyProvider: { documentSelector: APEX_SELECTOR },
				// A static capability takes no selector, so a client that
				// registers it dynamically gets it for Apex files only, later.
				...(state.canRegisterDocumentSymbols
					? {}
					: { documentSymbolProvider: { label: DOCUMENT_SYMBOL_LABEL } }),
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

const decorateInitialized = (context: ServerContext) => {
	const { connection, state } = context;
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

		void state.service?.initialize().then(() => {
			state.isFirstScanDone = true;
			syncDocumentSymbols(context);
		});
	});
};

/**
 * Keeps the client's registration of document symbols, for Apex files, in
 * step with routing: registered while Tatzeroko answers them, unregistered
 * while it leaves them to Salesforce's extension or is off.
 *
 * LSP has no refresh request for document symbols, and VS Code keeps an
 * outline until the document or the set of providers changes: a provider
 * that starts answering null would leave its last outline in place until
 * the next edit. A registration or its removal changes that set, so VS
 * Code asks again, also for documents opened meanwhile (the `default`
 * suite checks it does). Nothing is registered before the first scan has
 * replaced the engine-less workspace of the start, so the first request has
 * an engine to ask; nor after a shutdown. Changes run one at a time, each
 * deciding from the options of its own turn.
 */
const syncDocumentSymbols = (context: ServerContext): void => {
	const { connection, state } = context;
	if (!state.canRegisterDocumentSymbols || !state.isFirstScanDone) {
		return;
	}
	const previous = state.documentSymbolSync ?? Promise.resolve();
	// Every step ends caught, so that one failure, such as a connection
	// already closed, neither stops the changes after it nor goes unhandled.
	state.documentSymbolSync = previous
		.then(() => changeDocumentSymbolRegistration(context))
		.catch((error: unknown) => {
			connection.console.error(
				`[tatzeroko] Apex document symbols: the registration could not follow the settings (${describeError(error)})`,
			);
		});
};

/** One step of `syncDocumentSymbols`, deciding from the current options. */
const changeDocumentSymbolRegistration = async ({
	connection,
	state,
}: ServerContext): Promise<void> => {
	const shouldRegister =
		state.service !== undefined &&
		shouldAnswerApexDocumentSymbols(state.options);
	const registration = state.documentSymbolRegistration;
	if (shouldRegister === (registration !== undefined)) {
		return;
	}
	if (registration) {
		state.documentSymbolRegistration = undefined;
		state.documentSymbolsRegisteredAt = undefined;
		registration.dispose();
		return;
	}
	try {
		state.documentSymbolRegistration = await connection.client.register(
			DocumentSymbolRequest.type,
			{
				documentSelector: DOCUMENT_SYMBOL_SELECTOR,
				label: DOCUMENT_SYMBOL_LABEL,
			},
		);
		state.documentSymbolsRegisteredAt = Date.now();
	} catch (error) {
		connection.console.error(
			`[tatzeroko] Apex document symbols are not answered: the client refused to register them (${describeError(error)})`,
		);
	}
};

const describeError = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const decorateShutdown = ({ connection, state }: ServerContext) => {
	connection.onShutdown(async () => {
		state.overlay?.dispose();
		state.typingsChannel?.close();
		state.typingsChannel = undefined;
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
		lwcTemplateNavigation: options.lwcTemplateNavigation === true,
		nativeTypeScript: stringOption("nativeTypeScript"),
		nativeArtifacts: stringOption("nativeArtifacts"),
		scriptNavigation: options.scriptNavigation === true,
		apexDeclarationHover: options.apexDeclarationHover === true,
		crossProjectApex: options.crossProjectApex === true,
		apexBackend: APEX_BACKEND_KINDS.find(
			(kind) => kind === options.apexBackend,
		),
		typingsChannel: readChannelOptions(options.typingsChannel),
		typingsNotification: options.typingsNotification !== false,
		...readFeatureSettings(options),
	};
};

/** The channel asked for, which needs a session to be told apart. */
const readChannelOptions = (
	value: unknown,
): ServerOptions["typingsChannel"] => {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const { session, directory, secret } = value as Record<string, unknown>;
	if (typeof session !== "string" || session === "") {
		return undefined;
	}
	return {
		session,
		...(typeof directory === "string" ? { directory } : {}),
		...(typeof secret === "string" ? { secret } : {}),
	};
};

const FEATURE_MODES: ReadonlyArray<FeatureMode> = ["auto", "always", "off"];
const SALESFORCE_STATES = ["present", "absent"] as const;
const SALESFORCE_CAPABILITY_STATES = ["enabled", "disabled"] as const;

/**
 * The Apex feature settings among a client's options, which it sends at
 * start and again in `tatzeroko/settings` when they change. A missing or
 * unknown value is left out, which means `auto`.
 */
const readFeatureSettings = (
	options: Record<string, unknown>,
): Pick<
	ServerOptions,
	| "apexCompletion"
	| "apexSignatureHelp"
	| "apexDocumentSymbols"
	| "salesforceApex"
	| "salesforceDocumentSymbols"
	| "salesforceApexLanguageServer"
> => {
	const mode = (name: string) =>
		FEATURE_MODES.find((candidate) => candidate === options[name]);
	const {
		salesforceApex,
		salesforceApexLanguageServer,
		salesforceDocumentSymbols,
	} = options;
	return {
		apexCompletion: mode("apexCompletion"),
		apexSignatureHelp: mode("apexSignatureHelp"),
		apexDocumentSymbols: mode("apexDocumentSymbols"),
		salesforceApex: SALESFORCE_STATES.find(
			(candidate) => candidate === salesforceApex,
		),
		salesforceDocumentSymbols: SALESFORCE_CAPABILITY_STATES.find(
			(candidate) => candidate === salesforceDocumentSymbols,
		),
		salesforceApexLanguageServer: SALESFORCE_STATES.find(
			(candidate) => candidate === salesforceApexLanguageServer,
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
