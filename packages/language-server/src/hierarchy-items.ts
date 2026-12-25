import type { ApexItem, ApexSymbolKey } from "@tatzeroko/core";
import {
	LSPErrorCodes,
	type Range,
	ResponseError,
} from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { readSymbolKey } from "./workspace/symbol-keys";

/**
 * Version of the `data` a type hierarchy or call hierarchy item carries to
 * the next request.
 */
export const DATA_VERSION = 1;

/** Separates the parts of an item's `detail`, as VS Code shows it dimmed. */
export const DETAIL_SEPARATOR = " · ";

/** The answer of a request cancelled while it read. */
export const cancelled = () =>
	new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");

/** A range of `document`, from offsets in the text the engine holds. */
export const rangeIn = (
	document: TextDocument,
	start: number,
	end: number,
): Range => ({
	start: document.positionAt(start),
	end: document.positionAt(end),
});

/** The range of an item's name. */
export const nameRange = (document: TextDocument, item: ApexItem): Range =>
	rangeIn(document, item.nameOffset, item.nameOffset + item.name.length);

/**
 * The key a type or call hierarchy item's `data` carries, as this server wrote it,
 * or undefined. The client echoes `data`, so it is checked as any input
 * from outside (`readSymbolKey`).
 */
export const readItemData = (data: unknown): ApexSymbolKey | undefined => {
	if (typeof data !== "object" || data === null) {
		return undefined;
	}
	const { v, key } = data as { v?: unknown; key?: unknown };
	return v === DATA_VERSION ? readSymbolKey(key) : undefined;
};
