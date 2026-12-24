import type { ApexDocumentSymbol } from "@tatzeroko/core";
import {
	type DocumentSymbol,
	type Position,
	type Range,
	type SymbolInformation,
	SymbolKind,
} from "vscode-languageserver/node";

/** Converts a UTF-16 offset of the text the outline was read from. */
type PositionAt = (offset: number) => Position;

/** How each declaration shows in an outline. A trigger is an event on its object. */
export const SYMBOL_KINDS: Readonly<
	Record<ApexDocumentSymbol["kind"], SymbolKind>
> = {
	class: SymbolKind.Class,
	interface: SymbolKind.Interface,
	enum: SymbolKind.Enum,
	trigger: SymbolKind.Event,
	constructor: SymbolKind.Constructor,
	method: SymbolKind.Method,
	property: SymbolKind.Property,
	field: SymbolKind.Field,
	enumValue: SymbolKind.EnumMember,
};

/** Ends a parameter list read from unfinished text, in place of its `)`. */
const UNFINISHED = "…";

/**
 * A symbol's detail, from its syntax only: a trigger's object as written;
 * a method's or constructor's parameter types as written, which tell
 * overloads apart; then its annotations. An unfinished parameter list shows
 * the types parsed and ends in `…`: the rest is never guessed. Undefined
 * when there is nothing to show.
 */
export const symbolDetail = ({
	object,
	parameters,
	incomplete,
	annotations = [],
}: ApexDocumentSymbol): string | undefined => {
	const parts: string[] = [];
	if (object !== undefined) {
		parts.push(object);
	}
	if (parameters) {
		const listed = parameters.join(", ");
		parts.push(incomplete ? `(${listed}${UNFINISHED}` : `(${listed})`);
	}
	parts.push(...annotations.map((annotation) => `@${annotation}`));
	return parts.length > 0 ? parts.join(" ") : undefined;
};

const rangeOf = (
	positionAt: PositionAt,
	start: number,
	end: number,
): Range => ({
	start: positionAt(start),
	end: positionAt(end),
});

/**
 * An outline as LSP document symbols: `range` is the declaration, from its
 * first annotation, modifier or keyword, and `selectionRange` its name.
 * `positionAt` must belong to the text the outline was read from.
 */
export const toDocumentSymbols = (
	symbols: ReadonlyArray<ApexDocumentSymbol>,
	positionAt: PositionAt,
): DocumentSymbol[] =>
	symbols.map((symbol) => {
		const detail = symbolDetail(symbol);
		const { children } = symbol;
		return {
			name: symbol.name,
			kind: SYMBOL_KINDS[symbol.kind],
			...(detail === undefined ? {} : { detail }),
			range: rangeOf(positionAt, symbol.start, symbol.end),
			selectionRange: rangeOf(
				positionAt,
				symbol.nameOffset,
				symbol.nameOffset + symbol.nameLength,
			),
			...(children
				? { children: toDocumentSymbols(children, positionAt) }
				: {}),
		};
	});

/**
 * An outline as flat symbol information, for clients that take no nested
 * symbols: each declaration in source order, with the name of the one it
 * is declared in. Its location is the whole declaration.
 */
export const toSymbolInformation = (
	symbols: ReadonlyArray<ApexDocumentSymbol>,
	uri: string,
	positionAt: PositionAt,
	containerName?: string,
): SymbolInformation[] =>
	symbols.flatMap((symbol) => [
		{
			name: symbol.name,
			kind: SYMBOL_KINDS[symbol.kind],
			location: { uri, range: rangeOf(positionAt, symbol.start, symbol.end) },
			...(containerName === undefined ? {} : { containerName }),
		},
		...toSymbolInformation(symbol.children ?? [], uri, positionAt, symbol.name),
	]);
