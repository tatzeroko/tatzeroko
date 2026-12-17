import { fileURLToPath, pathToFileURL } from "node:url";
import { ORG_DOCUMENT_SCHEME, type Span } from "@tatzeroko/core";
import type {
	Connection,
	Location,
	LocationLink,
	Position,
	Range,
	TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import type { ApexFactsBackendKind } from "./apex-facts-backend";
import type { ConnectedSchemas } from "./connected";
import type { NativeOverlay } from "./native-overlay";
import type { RoutingOptions } from "./routing";
import type { RustSemanticBackendKind } from "./rust-semantic-backend";
import type { DocumentVersion, WorkspaceService } from "./workspace";

/** Initialization options the client sends. */
export type ServerOptions = RoutingOptions & {
	readonly workspaceRoot?: string;
	/** Which build extracts Apex facts of files read from disk; TypeScript when absent. */
	readonly apexFactsBackend?: ApexFactsBackendKind;
	/** Explicitly selects the experimental Rust language-server backend. */
	readonly rustSemanticBackend?: RustSemanticBackendKind;
	/** Folder of the Rust builds `apexFactsBackend` loads, laid out as `build:rust` does. */
	readonly nativeArtifacts?: string;
	/** Folder of the TypeScript 7.0 package the client runs, for typed answers. */
	readonly nativeTypeScript?: string;
};

/**
 * Runtime state set during initialization. Handlers read it on every request,
 * never at registration, as none of it exists before the client initializes.
 */
type ServerState = {
	service?: WorkspaceService;
	/** Org schema snapshots of bound projects, read from the client's cache. */
	readonly connected: ConnectedSchemas;
	overlay?: NativeOverlay;
	options: ServerOptions;
	canWatchFiles: boolean;
	/**
	 * Root of the first workspace folder at start. Salesforce's Apex server
	 * reads the project there only (measured; see `routing.ts`).
	 */
	salesforceRoot?: string;
	/** The client takes a signature's parameters as offsets into its label. */
	canLabelParameterOffsets?: boolean;
	/** The roots are the client's workspace folders, which it reports changing. */
	canFollowWorkspaceFolders: boolean;
};

/** What every decorator registers against. */
export type ServerContext = {
	readonly connection: Connection;
	readonly documents: TextDocuments<TextDocument>;
	/** The change that made this version of an open document, if an edit did. */
	readonly lastEdit: (document: TextDocument) => DocumentVersion | undefined;
	readonly state: ServerState;
};

/** A position in an open document, as the workspace service takes it. */
export type DocumentPosition = {
	readonly file: string;
	readonly text: string;
	readonly offset: number;
	/** The editor's version of the text. */
	readonly version: number;
};

/** The file path of a `file:` URI, or undefined for any other URI. */
export const toPath = (uri: string): string | undefined => {
	if (!uri.startsWith("file:")) {
		return undefined;
	}

	try {
		return fileURLToPath(uri);
	} catch {
		return undefined;
	}
};

/** Undefined unless the document is open and on disk. */
export const resolveDocumentPosition = (
	documents: TextDocuments<TextDocument>,
	uri: string,
	position: Position,
): DocumentPosition | undefined => {
	const document = documents.get(uri);
	const file = toPath(uri);
	if (!document || !file) {
		return undefined;
	}

	return {
		file,
		text: document.getText(),
		offset: document.offsetAt(position),
		version: document.version,
	};
};

/**
 * Converts spans to LSP locations, reading each target file once. Spans in
 * files that cannot be read are left out. A span in an org document keeps
 * its `tatzeroko-org:` URI; give `readText` from `readSpanText` so that its
 * text is the one the editor will be served.
 */
export const toLocations = async (
	spans: ReadonlyArray<Span>,
	readText: (file: string) => Promise<string | undefined>,
): Promise<Location[]> =>
	(await locateSpans(spans, readText)).map(({ uri, span, document }) => ({
		uri,
		range: rangeIn(document, span.offset, span.length),
	}));

/**
 * Converts definition spans to LSP definition results. A span whose symbol
 * has a wider declaration becomes a `LocationLink`: the declaration is the
 * target range, and the name is the target selection range.
 *
 * VS Code shows definitions from several providers once when their target
 * URI and `range` are the same, and selects `targetSelectionRange`: see
 * `ReferencesModel` in `src/vs/editor/contrib/gotoSymbol/browser`
 * (`referencesModel.ts`), which compares `LocationLink.range`. A provider's
 * `Location` becomes a link whose `range` is its range (`DefinitionLink` in
 * `extHostTypeConverters.ts`). So another provider's answer on the same
 * declaration is shown once, while the selection is still the name. When no
 * span has a declaration, the result is the same `Location`s as before.
 */
export const toDefinitionResults = async (
	spans: ReadonlyArray<Span>,
	readText: (file: string) => Promise<string | undefined>,
): Promise<Location[] | LocationLink[]> => {
	const located = await locateSpans(spans, readText);
	if (!located.some(({ span }) => span.declaration)) {
		return located.map(({ uri, span, document }) => ({
			uri,
			range: rangeIn(document, span.offset, span.length),
		}));
	}

	return located.map(({ uri, span, document }) => {
		const selection = rangeIn(document, span.offset, span.length);
		const declaration = span.declaration;
		return {
			targetUri: uri,
			targetRange: declaration
				? rangeIn(document, declaration.offset, declaration.length)
				: selection,
			targetSelectionRange: selection,
		};
	});
};

/** A span's target, and the document its range is read in. */
type LocatedSpan = {
	readonly uri: string;
	readonly span: Span;
	readonly document: TextDocument;
};

/** Resolves each span's target, reading each file once; unreadable ones are left out. */
const locateSpans = async (
	spans: ReadonlyArray<Span>,
	readText: (file: string) => Promise<string | undefined>,
): Promise<LocatedSpan[]> => {
	const located: LocatedSpan[] = [];
	const targetDocuments = new Map<string, TextDocument>();

	for (const span of spans) {
		const uri = isOrgDocument(span.file)
			? span.file
			: pathToFileURL(span.file).href;

		let targetDocument = targetDocuments.get(uri);
		if (!targetDocument) {
			const text = await readText(span.file);
			if (text === undefined) {
				continue;
			}
			targetDocument = TextDocument.create(uri, "", 0, text);
			targetDocuments.set(uri, targetDocument);
		}

		located.push({ uri, span, document: targetDocument });
	}

	return located;
};

const rangeIn = (
	document: TextDocument,
	offset: number,
	length: number,
): Range => ({
	start: document.positionAt(offset),
	end: document.positionAt(offset + length),
});

const isOrgDocument = (file: string): boolean =>
	file.startsWith(`${ORG_DOCUMENT_SCHEME}:`);

/**
 * Reads span targets: org documents from the generation the server holds,
 * any other file with `readText`.
 */
export const readSpanText =
	(
		state: Pick<ServerState, "connected">,
		readText: (file: string) => Promise<string | undefined>,
	) =>
	(file: string): Promise<string | undefined> =>
		isOrgDocument(file)
			? Promise.resolve(state.connected.document(file))
			: readText(file);
