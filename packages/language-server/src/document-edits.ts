import type { OffsetChange } from "@tatzeroko/native";
import type { TextDocumentContentChangeEvent } from "vscode-languageserver/node";
import { TextDocuments } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import type { DocumentVersion } from "./workspace";

/**
 * The server's open documents, which also remember each document's last
 * incremental change as UTF-16 offset ranges, for a store that keeps the
 * document parsed between changes.
 *
 * Each range is read by the document's own `offsetAt` against the text as it
 * stood before that change, so the store reads every position exactly as the
 * server does. A store with its own line index would not: the document's
 * index is updated incrementally and, after an edit that joins `\r` and `\n`,
 * no longer counts lines as a fresh count does.
 */
export const createEditTrackingDocuments = (): {
	readonly documents: TextDocuments<TextDocument>;
	/** The change that made this version of the document, if it was an edit. */
	readonly lastEdit: (document: TextDocument) => DocumentVersion | undefined;
} => {
	const edits = new WeakMap<TextDocument, DocumentVersion>();

	const update = (
		document: TextDocument,
		changes: TextDocumentContentChangeEvent[],
		version: number,
	): TextDocument => {
		const offsetChanges: OffsetChange[] = [];
		for (const change of changes) {
			offsetChanges.push(
				"range" in change
					? {
							range: [
								document.offsetAt(change.range.start),
								document.offsetAt(change.range.end),
							],
							text: change.text,
						}
					: { text: change.text },
			);
			// Updates in place, one change after another, as for all at once.
			TextDocument.update(document, [change], version);
		}
		edits.set(document, { version, changes: offsetChanges });
		return document;
	};

	return {
		documents: new TextDocuments({ create: TextDocument.create, update }),
		lastEdit: (document) => {
			const edit = edits.get(document);
			return edit?.version === document.version ? edit : undefined;
		},
	};
};
