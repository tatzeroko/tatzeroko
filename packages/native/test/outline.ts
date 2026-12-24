import { createRequire } from "node:module";
import { join } from "node:path";
import { type MockInstance, vi } from "vitest";
import type {
	ApexDocumentSymbol,
	ApexDocumentSymbols,
} from "../../core/src/apex/engine";
import { addonName, type BackendKind } from "../src";

/**
 * Watches the calls in which a build's store answers a question, so that a
 * test can tell an answer from kept facts from one read from the text. Call
 * after `loadBackend`, whose loaded module it watches; `mockRestore` ends it.
 */
export const watchStoreAnswers = (
	kind: BackendKind,
	artifacts: string,
): MockInstance => {
	const require = createRequire(__filename);
	const loaded = require(
		kind === "native"
			? join(artifacts, addonName())
			: join(artifacts, "wasm", "tatzeroko_wasm.js"),
	) as { SemanticWorkspace: { prototype: { askDocument: () => unknown } } };
	return vi.spyOn(loaded.SemanticWorkspace.prototype, "askDocument");
};

/**
 * What every outline must hold, whatever the text: each name is the text at
 * its offset, inside its declaration's range; children lie inside their
 * parent, in order and without overlap; top-level types likewise. Throws
 * with `label` and the symbol's path at the first that does not hold.
 * Returns how many symbols it checked.
 */
export const checkOutline = (
	text: string,
	outline: ApexDocumentSymbols,
	label: string,
): number => {
	let symbols = 0;
	const fail = (path: string, what: string) => {
		throw new Error(`${label}: ${path}: ${what}`);
	};
	const walk = (
		siblings: ReadonlyArray<ApexDocumentSymbol>,
		from: number,
		to: number,
		parent: string,
	) => {
		let previousEnd = from;
		for (const symbol of siblings) {
			const path = `${parent}/${symbol.kind} ${symbol.name}`;
			const nameEnd = symbol.nameOffset + symbol.nameLength;
			if (text.slice(symbol.nameOffset, nameEnd) !== symbol.name) {
				fail(path, `the text at ${symbol.nameOffset} is not the name`);
			}
			if (symbol.start > symbol.nameOffset || nameEnd > symbol.end) {
				fail(path, `[${symbol.start}, ${symbol.end}) does not hold the name`);
			}
			if (symbol.start < previousEnd || symbol.end > to) {
				fail(
					path,
					`[${symbol.start}, ${symbol.end}) overlaps or leaves its parent`,
				);
			}
			previousEnd = symbol.end;
			symbols++;
			walk(symbol.children ?? [], symbol.start, symbol.end, path);
		}
	};
	walk(outline.items, 0, text.length, "");
	return symbols;
};
