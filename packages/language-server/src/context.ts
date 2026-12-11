import { fileURLToPath, pathToFileURL } from "node:url";
import { ORG_DOCUMENT_SCHEME, type Span } from "@tatzeroko/core";
import type {
	Connection,
	Location,
	Position,
	TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import type { ApexFactsBackendKind } from "./apex-facts-backend";
import type { ConnectedSchemas } from "./connected";
import type { NativeOverlay } from "./native-overlay";
import type { RoutingOptions } from "./routing";
import type { DocumentVersion, WorkspaceService } from "./workspace";

/** Initialization options the client sends. */
export type ServerOptions = RoutingOptions & {
	readonly workspaceRoot?: string;
	/** Which build extracts Apex facts of files read from disk; TypeScript when absent. */
	readonly apexFactsBackend?: ApexFactsBackendKind;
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
): Promise<Location[]> => {
	const locations: Location[] = [];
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

		locations.push({
			uri,
			range: {
				start: targetDocument.positionAt(span.offset),
				end: targetDocument.positionAt(span.offset + span.length),
			},
		});
	}

	return locations;
};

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
