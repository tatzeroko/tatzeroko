import type {
	ApexCallsFrom,
	ApexItem,
	ApexItemsAt,
	ApexSymbolKey,
} from "@tatzeroko/core";
import {
	type CallHierarchyItem,
	type CallHierarchyOutgoingCall,
	LSPErrorCodes,
	type Range,
	ResponseError,
} from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { DocumentPosition } from "./context";
import { SYMBOL_KINDS } from "./document-symbols";
import {
	cancelled,
	DATA_VERSION,
	DETAIL_SEPARATOR,
	nameRange,
	rangeIn,
	readItemData,
} from "./hierarchy-items";
import { askInIndexedTexts, type IndexedTextSource } from "./indexed-texts";
import {
	canSeeApexDeclaration,
	type ProjectLookup,
	type RoutingOptions,
} from "./routing";
import type { WorkspaceService } from "./workspace";

/** The kinds of item a call hierarchy starts at: what has code that calls. */
const CALLER_KINDS: ReadonlySet<ApexItem["kind"]> = new Set([
	"method",
	"constructor",
	"trigger",
]);

/** What call hierarchy needs of the server. */
export type CallHierarchySource = IndexedTextSource &
	ProjectLookup &
	Pick<WorkspaceService, "apexItemsAt" | "apexCallsFrom">;

/**
 * The declaration with code that the name at a request's place stands for,
 * as the one item of a call hierarchy, or null. Only a name the files
 * decide is prepared: a method or constructor, at its declaration, at a
 * call, or at `new T(` where one constructor is selected, and a trigger's
 * name. An ambiguous or unfinished name, a type without a declared
 * constructor, a field, and a declaration the asking file may not be shown
 * (`canSeeApexDeclaration`) give none.
 *
 * Its `detail` says, beside its container and parameter types, what the
 * outgoing calls cannot show: calls that may be missing, and calls left
 * out because the files do not decide them. Incoming calls are not
 * answered yet.
 */
export const prepareCallHierarchy = async (
	source: CallHierarchySource,
	options: RoutingOptions,
	{ file, text, offset }: DocumentPosition,
	isCancelled: () => boolean,
): Promise<CallHierarchyItem[] | ResponseError<void> | null> => {
	const located = await askInIndexedTexts(
		source,
		() => {
			const prepared = soleCaller(source.apexItemsAt(file, text, offset));
			return prepared &&
				canSeeApexDeclaration(options, source, file, prepared.file)
				? { prepared }
				: undefined;
		},
		({ prepared }) => [prepared.file],
		isCancelled,
	);
	if (!located) {
		return cancelled();
	}
	const { answer, documents } = located;
	const document = answer && documents.get(answer.prepared.file);
	if (!answer || !document) {
		return null;
	}
	const { prepared } = answer;
	// Its calls are read from the text of its own file, which is not the
	// asking file where the name is a call.
	const read = await askCalls(source, prepared.key, isCancelled);
	if (!read) {
		return cancelled();
	}
	if (!read.answer) {
		return null;
	}
	return [
		toCallItem(prepared, document, [
			containerOf(prepared),
			parametersOf(prepared),
			...openNotes(read.answer),
		]),
	];
};

/**
 * The declarations the one an item of `prepareCallHierarchy` names calls,
 * one row for each, with the places of the calls in the item's own file.
 * The files decide a call's static target, which is a plain row; the
 * declarations below its receiver's type that it may dispatch to are rows
 * whose `detail` says `possible: via` that target. A target reached both
 * ways is one row, its calls to the target alone, with `+N possible via`
 * in its `detail`. Calls that are ambiguous, to an unfinished method or
 * unresolved are left out, and the prepared item says that they exist.
 *
 * A static target is judged from the caller's file
 * (`canSeeApexDeclaration`). A possible callee is a dispatch edge, as a
 * subtype is, so it is judged from its own file against the target it goes
 * through: a package that depends on the caller's package may override a
 * method the caller calls. `ContentModified` when the item's key names no
 * declaration any more, or its file changed on disk, in which case the
 * file is indexed again; null for `data` this server did not write.
 */
export const outgoingCalls = async (
	source: CallHierarchySource,
	options: RoutingOptions,
	item: CallHierarchyItem,
	isCancelled: () => boolean,
): Promise<CallHierarchyOutgoingCall[] | ResponseError<void> | null> => {
	const key = readItemData(item.data);
	if (!key) {
		return null;
	}
	const read = await askCalls(source, key, isCancelled);
	if (!read) {
		return cancelled();
	}
	const caller = read.documents.get(key.file);
	if (!read.answer || !caller) {
		return new ResponseError(
			LSPErrorCodes.ContentModified,
			"the declaration or its file changed",
		);
	}
	const routing: Routing = {
		isTargetShown: (target) =>
			canSeeApexDeclaration(options, source, key.file, target.file),
		isDispatchShown: (callee, via) =>
			canSeeApexDeclaration(options, source, callee.file, via.file),
	};
	return rowsOf(read.answer, routing).flatMap((row) => {
		const document = read.documents.get(row.item.file);
		if (!document) {
			return [];
		}
		return [
			{
				to: toCallItem(row.item, document, row.parts),
				fromRanges: row.sites.map((site) => siteRange(caller, site, row.item)),
			},
		];
	});
};

/**
 * What the code of the declaration a key names calls, and a document for
 * each file the answer's offsets are in: the declaration's own, and the
 * callees'. The caller's text is read first, as the engine answers only
 * from the text it indexed.
 */
const askCalls = async (
	source: CallHierarchySource,
	key: ApexSymbolKey,
	isCancelled: () => boolean,
) => {
	const callerText = await source.readText(key.file);
	if (isCancelled()) {
		return undefined;
	}
	const none = {
		answer: undefined,
		documents: new Map<string, TextDocument>(),
	};
	if (callerText === undefined) {
		return none;
	}
	// A file changed on disk is indexed again, as for any other file the
	// answer converts in; the engine answers nothing for its stale text.
	if (!source.apexHoldsText(key.file, callerText)) {
		source.filesChanged([key.file]);
		return none;
	}
	return askInIndexedTexts<ApexCallsFrom>(
		source,
		() => source.apexCallsFrom(key, callerText),
		({ items }) => [key.file, ...items.map(({ item }) => item.file)],
		isCancelled,
	);
};

/** The one callable a place's name stands for, when the files decide it. */
const soleCaller = (at: ApexItemsAt | undefined): ApexItem | undefined => {
	if (at?.items.length !== 1) {
		return undefined;
	}
	const [{ item, class: certainty }] = at.items;
	return certainty === "confirmed" && CALLER_KINDS.has(item.kind)
		? item
		: undefined;
};

/** `(String, Integer)`, the parameter types as written; empty for none. */
const parametersOf = (item: ApexItem): string =>
	item.parameters === undefined ? "" : `(${item.parameters.join(", ")})`;

const countOf = (count: number, noun: string): string =>
	`${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * What the files leave open about a prepared declaration's calls, as text
 * for its `detail`: calls that may be missing, and the calls the rows leave
 * out, counted by call and not by callee.
 */
const openNotes = (calls: ApexCallsFrom): string[] => {
	const unfinished = calls.items
		.filter(({ class: certainty }) => certainty === "incomplete")
		.reduce((total, { sites }) => total + sites.length, 0);
	const notes = [
		calls.complete ? "" : "calls may be missing",
		calls.unresolved.length > 0
			? `${countOf(calls.unresolved.length, "unresolved call")} not listed`
			: "",
		calls.ambiguous.length > 0
			? `${countOf(calls.ambiguous.length, "ambiguous call")} not listed`
			: "",
		unfinished > 0
			? `${countOf(unfinished, "call")} to unfinished methods not listed`
			: "",
	];
	return notes.filter(Boolean);
};

/** A row of outgoing calls: a callee, its `detail` parts, and call sites. */
type Row = {
	readonly item: ApexItem;
	readonly parts: string[];
	readonly sites: number[];
};

/** Which callees the asking file may be shown. */
type Routing = {
	/** A call's static target, judged from the caller's file. */
	readonly isTargetShown: (target: ApexItem) => boolean;
	/** A declaration a call may dispatch to, through its static target. */
	readonly isDispatchShown: (callee: ApexItem, via: ApexItem) => boolean;
};

/**
 * Rows for the confirmed and possible callees, one for each declaration, in
 * the order its first call is written. Calls to unfinished methods are not
 * rows, nor are callees `routing` does not show, whose calls are left out
 * of the rest of their row.
 */
const rowsOf = (calls: ApexCallsFrom, routing: Routing): Row[] => {
	type Gathered = {
		item: ApexItem;
		confirmed: number[];
		possible: Map<string, { via: ApexItem; sites: number[] }>;
	};
	const gathered = new Map<string, Gathered>();
	for (const { item, class: certainty, via, sites } of calls.items) {
		if (certainty === "incomplete") {
			continue;
		}
		const isShown =
			certainty === "confirmed"
				? routing.isTargetShown(item)
				: via !== undefined &&
					routing.isTargetShown(via) &&
					routing.isDispatchShown(item, via);
		if (!isShown) {
			continue;
		}
		const id = JSON.stringify(item.key);
		const row: Gathered = gathered.get(id) ?? {
			item,
			confirmed: [],
			possible: new Map(),
		};
		gathered.set(id, row);
		if (certainty === "confirmed") {
			row.confirmed.push(...sites);
		} else if (via) {
			const found = row.possible.get(JSON.stringify(via.key)) ?? {
				via,
				sites: [],
			};
			found.sites.push(...sites);
			row.possible.set(JSON.stringify(via.key), found);
		}
	}
	return [...gathered.values()].map(({ item, confirmed, possible }) => {
		const container = containerOf(item);
		const vias = [...possible.values()];
		const names = vias.map(({ via }) => qualifiedName(via)).join(", ");
		if (confirmed.length > 0) {
			return {
				item,
				parts: [
					container,
					vias.length > 0 ? `+${vias.length} possible via ${names}` : "",
				],
				sites: sorted(confirmed),
			};
		}
		return {
			item,
			parts: [`possible: via ${names}`, container],
			sites: sorted(vias.flatMap(({ sites }) => sites)),
		};
	});
};

const sorted = (sites: ReadonlyArray<number>): number[] =>
	[...new Set(sites)].sort((left, right) => left - right);

/** The namespace and the types around an item, joined by dots. */
const containerOf = (item: ApexItem): string =>
	[item.namespace, item.container].filter(Boolean).join(".");

/** `Owner.name`, as a callee is named in a row's `detail`. */
const qualifiedName = (item: ApexItem): string =>
	[item.container, item.name].filter(Boolean).join(".");

/**
 * A call hierarchy item for a declaration, ranges read in `document`, the
 * text the engine holds for its file. The non-empty `parts` make its
 * `detail`.
 */
const toCallItem = (
	item: ApexItem,
	document: TextDocument,
	parts: ReadonlyArray<string>,
): CallHierarchyItem => {
	const detail = parts.filter(Boolean);
	return {
		name: item.name,
		kind: SYMBOL_KINDS[item.kind],
		...(detail.length > 0 ? { detail: detail.join(DETAIL_SEPARATOR) } : {}),
		uri: document.uri,
		range: rangeIn(document, item.start, item.end),
		selectionRange: nameRange(document, item),
		data: { v: DATA_VERSION, key: item.key },
	};
};

/**
 * The called name written at a site: the identifier there, or the callee's
 * name where the text holds none. A site is where the callee's name is
 * written, so for `new Outer.Inner(` it is `Inner`.
 */
const siteRange = (
	caller: TextDocument,
	site: number,
	callee: ApexItem,
): Range => {
	const written = /^[A-Za-z_]\w*/.exec(caller.getText().slice(site))?.[0];
	return rangeIn(caller, site, site + (written ?? callee.name).length);
};
