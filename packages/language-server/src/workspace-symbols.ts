import { pathToFileURL } from "node:url";
import type {
	ApexSymbolKey,
	ApexWorkspaceSymbol,
	ApexWorkspaceSymbols,
} from "@tatzeroko/core";
import type {
	SymbolInformation,
	WorkspaceSymbol,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { SYMBOL_KINDS } from "./document-symbols";
import { readSymbolKey, WORKSPACE_SYMBOL_LIMIT } from "./workspace/symbol-keys";

/** Files read at once while a request converts its symbols' ranges. */
const READ_AHEAD = 8;

/** Version of the `data` a workspace symbol carries to its resolve. */
const DATA_VERSION = 1;

/** What a workspace symbol needs of the server to be answered. */
export type WorkspaceSymbolSource = {
	readonly apexWorkspaceSymbols: (
		query: string,
		limit: number,
	) => ApexWorkspaceSymbols | undefined;
	readonly apexWorkspaceSymbol: (
		key: ApexSymbolKey,
	) => ApexWorkspaceSymbol | undefined;
	readonly apexHoldsText: (file: string, text: string) => boolean;
	readonly readText: (file: string) => Promise<string | undefined>;
	/** Indexes files again, as a watcher event would. */
	readonly filesChanged: (paths: ReadonlyArray<string>) => void;
};

/**
 * `[namespace.]Outer.Owner`: the namespace, then the types around the
 * declaration. VS Code shows it beside the name, with the file's path,
 * which tells projects apart.
 */
const containerNameOf = ({
	namespace,
	container,
}: ApexWorkspaceSymbol): string | undefined => {
	const parts = [namespace, container].filter(Boolean);
	return parts.length > 0 ? parts.join(".") : undefined;
};

const uriOf = (file: string) => pathToFileURL(file).href;

/**
 * Symbols without a range, for a client that resolves it on selection:
 * no file is read while the query is typed. `data` carries the symbol's
 * key to `resolveWorkspaceSymbol`.
 */
export const toUnresolvedSymbols = (
	answer: ApexWorkspaceSymbols,
): WorkspaceSymbol[] =>
	answer.items.map((symbol) => {
		const containerName = containerNameOf(symbol);
		return {
			name: symbol.name,
			kind: SYMBOL_KINDS[symbol.kind],
			...(containerName === undefined ? {} : { containerName }),
			location: { uri: uriOf(symbol.file) },
			data: { v: DATA_VERSION, key: symbol.key },
		};
	});

/**
 * Symbols with their name ranges, for a client that cannot resolve them.
 * Each file is read once, `READ_AHEAD` at a time. The symbols are asked
 * again after the reads, so that offsets and the check that the engine
 * holds each text read come from one turn, which no edit can enter. A file
 * whose text the engine does not hold, as when it changed on disk and is
 * not indexed again yet, is indexed again and its symbols are left out;
 * so are those of a file that cannot be read. Undefined when `isCancelled`
 * says so after the reads.
 */
export const toLocatedSymbols = async (
	source: WorkspaceSymbolSource,
	query: string,
	first: ApexWorkspaceSymbols,
	isCancelled: () => boolean,
): Promise<SymbolInformation[] | undefined> => {
	const texts = await readTexts(
		[...new Set(first.items.map(({ file }) => file))],
		source.readText,
		isCancelled,
	);
	if (isCancelled()) {
		return undefined;
	}

	const answer = source.apexWorkspaceSymbols(query, WORKSPACE_SYMBOL_LIMIT);
	const documents = new Map<string, TextDocument | undefined>();
	const stale: string[] = [];
	const documentOf = (file: string) => {
		if (documents.has(file)) {
			return documents.get(file);
		}
		const text = texts.get(file);
		let document: TextDocument | undefined;
		if (text !== undefined && source.apexHoldsText(file, text)) {
			document = TextDocument.create(uriOf(file), "apex", 0, text);
		} else if (text !== undefined) {
			stale.push(file);
		}
		documents.set(file, document);
		return document;
	};
	const located = (answer?.items ?? []).flatMap((symbol) => {
		const document = documentOf(symbol.file);
		if (!document) {
			return [];
		}
		const containerName = containerNameOf(symbol);
		return [
			{
				name: symbol.name,
				kind: SYMBOL_KINDS[symbol.kind],
				...(containerName === undefined ? {} : { containerName }),
				location: {
					uri: document.uri,
					range: nameRange(document, symbol),
				},
			},
		];
	});
	if (stale.length > 0) {
		source.filesChanged(stale);
	}
	return located;
};

/**
 * A symbol given back with its name's range, read from the text the
 * engine holds for its file. A key no declaration has any more, a file
 * that cannot be read and a file whose text the engine does not hold give
 * the symbol back as it came, without a range; the last is indexed again.
 * VS Code then opens the file at its first line. Undefined when
 * `isCancelled` says so after the read.
 */
export const resolveWorkspaceSymbol = async (
	source: WorkspaceSymbolSource,
	symbol: WorkspaceSymbol,
	isCancelled: () => boolean,
): Promise<WorkspaceSymbol | undefined> => {
	const key = readSymbolData(symbol.data);
	if (!key) {
		return symbol;
	}
	const text = await source.readText(key.file);
	if (isCancelled()) {
		return undefined;
	}
	if (text === undefined) {
		return symbol;
	}
	// One turn from here: the offset and the check that it belongs to the
	// text read cannot be split by an edit.
	if (!source.apexHoldsText(key.file, text)) {
		source.filesChanged([key.file]);
		return symbol;
	}
	const found = source.apexWorkspaceSymbol(key);
	if (!found) {
		return symbol;
	}
	const document = TextDocument.create(uriOf(found.file), "apex", 0, text);
	return {
		...symbol,
		location: { uri: document.uri, range: nameRange(document, found) },
	};
};

const nameRange = (document: TextDocument, symbol: ApexWorkspaceSymbol) => ({
	start: document.positionAt(symbol.nameOffset),
	end: document.positionAt(symbol.nameOffset + symbol.name.length),
});

/**
 * Reads each file once, `READ_AHEAD` at a time; unreadable ones are
 * absent. Stops starting reads once `isCancelled` says so.
 */
const readTexts = async (
	files: ReadonlyArray<string>,
	read: (file: string) => Promise<string | undefined>,
	isCancelled: () => boolean,
): Promise<Map<string, string>> => {
	const texts = new Map<string, string>();
	let next = 0;
	const reader = async () => {
		while (next < files.length && !isCancelled()) {
			const file = files[next++];
			const text = await read(file);
			if (text !== undefined) {
				texts.set(file, text);
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(READ_AHEAD, files.length) }, reader),
	);
	return texts;
};

/**
 * The key a workspace symbol's `data` carries, as this server wrote it,
 * or undefined. The client echoes `data`, so it is checked as any input
 * from outside (`readSymbolKey`).
 */
export const readSymbolData = (data: unknown): ApexSymbolKey | undefined => {
	if (typeof data !== "object" || data === null) {
		return undefined;
	}
	const { v, key } = data as { v?: unknown; key?: unknown };
	return v === DATA_VERSION ? readSymbolKey(key) : undefined;
};
