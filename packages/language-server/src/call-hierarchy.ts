import { pathToFileURL } from "node:url";
import type {
	ApexCallsFrom,
	ApexItem,
	ApexItemsAt,
	ApexSymbolKey,
	IncomingCaller,
	IncomingCallsReport,
	Span,
} from "@tatzeroko/core";
import {
	type CallHierarchyIncomingCall,
	type CallHierarchyItem,
	type CallHierarchyOutgoingCall,
	LSPErrorCodes,
	type Range,
	ResponseError,
	SymbolKind,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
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
	shouldReturnReference,
} from "./routing";
import { createTextSnapshot } from "./snapshot";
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
	Pick<
		WorkspaceService,
		| "apexItemsAt"
		| "apexCallsFrom"
		| "apexRelations"
		| "apexIncomingCalls"
		| "openText"
	>;

/**
 * How many times incoming calls are searched while files they read are
 * edited meanwhile, as references are. After the last, the callers in
 * those files are left out.
 */
const INCOMING_ATTEMPTS = 2;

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
 * out because the files do not decide them; and, for a method whose
 * override family the files leave open (`relations`), that callers may be
 * missing. Only what is known before incoming calls are searched can be
 * said there: LSP gives an incoming answer no field for it.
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
	// Its offset is of the text the engine held before the awaits above: the
	// hint is given only while the engine still holds that text.
	const ownText = read.documents.get(prepared.file)?.getText();
	const family =
		ownText !== undefined && source.apexHoldsText(prepared.file, ownText)
			? source.apexRelations(prepared.file, prepared.nameOffset)
			: undefined;
	return [
		toCallItem(prepared, document, [
			containerOf(prepared),
			parametersOf(prepared),
			...openNotes(read.answer),
			family?.isComplete === false ? "callers may be missing" : "",
		]),
	];
};

/**
 * The callers of the method or constructor an item of
 * `prepareCallHierarchy` names, one row for each, with the places of its
 * calls in the caller's file. A caller whose calls resolve to the item is
 * a plain row; one whose calls may dispatch to it is a row whose `detail`
 * says `possible: via` what they call; one with both is one row, its
 * confirmed calls alone, with `+N possible via` in its `detail`. Ambiguous
 * and incomplete calls are left out, and `detail` counts them on a row
 * that has others; `log` hears every call left out, and why.
 *
 * Each call is routed before it is listed or counted: confirmed,
 * ambiguous and incomplete calls as references to the item are
 * (`shouldReturnReference`), a possible call as the dispatch edge it is,
 * shown when both the caller's file and the item's file may see the
 * declaration it goes through (`canSeeApexDeclaration`), as outgoing calls
 * judge one. Calls are converted only in texts the engine holds: a caller
 * whose file changed on disk is left out and its file indexed again. A
 * search that read files edited meanwhile runs once more; after that their
 * callers are left out.
 *
 * When anything the asker may be shown was left out, the answer has one
 * more row, named `Callers may be missing`, whose `detail` says what, at
 * the item's own range, with kind `Null`, no calls and no `data`: VS Code shows neither an
 * error's text nor a field for it, and an empty list reads "No callers". A
 * complete search with no caller answers an empty list. No cap: a list cut
 * short would look whole. `RequestCancelled` once `signal` is aborted,
 * `ContentModified` when the key names no declaration any more, null for
 * `data` this server did not write.
 */
export const incomingCalls = async (
	source: CallHierarchySource,
	options: RoutingOptions,
	item: CallHierarchyItem,
	signal: AbortSignal,
	log: (message: string) => void,
): Promise<CallHierarchyIncomingCall[] | ResponseError<void> | null> => {
	const key = readItemData(item.data);
	if (!key) {
		return null;
	}
	for (let attempt = 1; ; attempt++) {
		if (signal.aborted) {
			return cancelled();
		}
		const snapshot = createTextSnapshot(source.readText, source.openText);
		const report = await source.apexIncomingCalls(key, snapshot.read, signal);
		if (signal.aborted || report?.cancelled) {
			return cancelled();
		}
		if (!report) {
			return new ResponseError(
				LSPErrorCodes.ContentModified,
				"the declaration or its file changed",
			);
		}
		const files = [...new Set(report.callers.map(({ caller }) => caller.file))];
		// Read before: the snapshot holds every text the search read.
		const texts = await Promise.all(files.map((file) => snapshot.read(file)));
		if (signal.aborted) {
			return cancelled();
		}
		const changed = snapshot.changedFiles();
		if (changed.length > 0 && attempt < INCOMING_ATTEMPTS) {
			continue;
		}
		// From here to the answer is one turn: the engine's check of each text
		// and the conversion in it see one revision.
		const documents = new Map<string, TextDocument>();
		const stale: string[] = [];
		files.forEach((file, index) => {
			const text = texts[index];
			if (
				text !== undefined &&
				!changed.includes(file) &&
				source.apexHoldsText(file, text)
			) {
				documents.set(
					file,
					TextDocument.create(pathToFileURL(file).href, "apex", 0, text),
				);
			} else if (text !== undefined && !changed.includes(file)) {
				stale.push(file);
			}
		});
		if (stale.length > 0) {
			source.filesChanged(stale);
		}
		const { callee } = report;
		const declaration: Span = {
			file: callee.file,
			offset: callee.nameOffset,
			length: callee.name.length,
		};
		const isUseShown = (use: Span) =>
			shouldReturnReference(options, source, callee.file, [declaration], use);
		// Both ends of a dispatch edge see the declaration it goes through.
		const isEdgeShown = (callerFile: string, through: string) =>
			canSeeApexDeclaration(options, source, callerFile, through) &&
			canSeeApexDeclaration(options, source, callee.file, through);
		// The declarations a call may reach the callee through. Without them
		// (no engine now) an unsettled call cannot be judged, so it is counted
		// rather than dropped: a marker over a hidden caller beats a list that
		// looks complete.
		const relations = source.apexRelations(callee.file, callee.nameOffset);
		const dispatchFiles = [
			...new Set(
				(relations?.related ?? [])
					.filter(({ relation }) => relation === "mayDispatch")
					.map(({ file }) => file),
			),
		];
		const routing: IncomingRouting = {
			isUseShown,
			// A platform member is not a declaration either end can see: the
			// call is judged as a reference, unless crossProjectApex is on.
			isDispatchShown: (via, use) =>
				typeof via === "string"
					? isUseShown(use)
					: isEdgeShown(use.file, via.file),
			isUnsettledShown: (use) =>
				relations === undefined ||
				isUseShown(use) ||
				dispatchFiles.some((through) => isEdgeShown(use.file, through)),
		};
		const { rows, notes } = callerRows(report, documents, routing);
		if (notes.length === 0) {
			return rows;
		}
		log(
			`[tatzeroko] incoming calls of ${qualifiedName(callee)}: callers may be missing (${notes.join("; ")})`,
		);
		return [...rows, missingRow(item, notes)];
	}
};

/** Which calls of a caller the asking file may be shown. */
type IncomingRouting = {
	/** A confirmed call, as a reference is. */
	readonly isUseShown: (use: Span) => boolean;
	/**
	 * A possible call: through a declaration, as the dispatch edge outgoing
	 * calls judge; through a platform member, as a reference.
	 */
	readonly isDispatchShown: (via: ApexItem | string, use: Span) => boolean;
	/**
	 * An ambiguous or incomplete call, which goes through no known
	 * declaration: as a reference, or as a dispatch edge through any
	 * declaration a call may reach the callee through.
	 */
	readonly isUnsettledShown: (use: Span) => boolean;
};

/** The calls a caller's row lists: confirmed ones, or else possible ones. */
const listedCalls = ({
	confirmed,
	possible,
}: ReturnType<typeof shownCalls>): ReadonlyArray<Span> =>
	confirmed.length > 0 ? confirmed : possible.map(({ site }) => site);

/** The calls of a caller that routing shows, by class. */
const shownCalls = (caller: IncomingCaller, routing: IncomingRouting) => ({
	confirmed: caller.confirmed.filter(routing.isUseShown),
	possible: caller.possible.filter(({ via, site }) =>
		routing.isDispatchShown(via, site),
	),
	ambiguous: caller.ambiguous.filter(routing.isUnsettledShown),
	incomplete: caller.incomplete.filter(routing.isUnsettledShown),
});

/**
 * One row per caller the asker is shown, in the order found, and what the
 * rows leave out of what routing shows, as notes. A row lists its
 * confirmed calls, or else its possible ones.
 */
const callerRows = (
	report: IncomingCallsReport,
	documents: ReadonlyMap<string, TextDocument>,
	routing: IncomingRouting,
): { rows: CallHierarchyIncomingCall[]; notes: string[] } => {
	const { callee } = report;
	const left = { ambiguous: 0, unfinished: 0, unreadable: 0, unconverted: 0 };
	const rows: CallHierarchyIncomingCall[] = [];
	for (const caller of report.callers) {
		const shown = shownCalls(caller, routing);
		left.ambiguous += shown.ambiguous.length;
		for (const { reason } of shown.incomplete) {
			left[reason === "unreadable" ? "unreadable" : "unfinished"]++;
		}
		const listed = listedCalls(shown);
		if (listed.length === 0) {
			continue;
		}
		const document = documents.get(caller.caller.file);
		if (!document) {
			left.unconverted += shown.confirmed.length + shown.possible.length;
			continue;
		}
		const confirmed = shown.confirmed.length > 0;
		const vias = [...new Set(shown.possible.map(({ via }) => viaName(via)))];
		const omitted = shown.ambiguous.length + shown.incomplete.length;
		rows.push({
			from: toCallItem(caller.caller, document, [
				...callParts(caller.caller, confirmed, vias),
				omitted > 0 ? `${countOf(omitted, "unsettled call")} not listed` : "",
			]),
			fromRanges: sorted(listed.map(({ offset }) => offset)).map((offset) =>
				spanRange(document, offset, callee),
			),
		});
	}
	const notes = [
		report.complete ? "" : "the search is incomplete",
		left.ambiguous > 0 ? countOf(left.ambiguous, "ambiguous call") : "",
		left.unfinished > 0
			? `${countOf(left.unfinished, "call")} to the unfinished callee`
			: "",
		left.unreadable > 0
			? `${countOf(left.unreadable, "call")} in types with syntax errors`
			: "",
		left.unconverted > 0
			? `${countOf(left.unconverted, "call")} in files changed meanwhile`
			: "",
		report.stale && report.stale.length > 0
			? `${countOf(report.stale.length, "file")} changed on disk`
			: "",
	].filter(Boolean);
	return { rows, notes };
};

/**
 * The row that says callers may be missing, and what was left out: at the
 * asked item's own range, with no calls, and no `data`, so that expanding
 * it answers nothing. Its kind is `Null`, not the item's: a method row
 * named for nothing would read as a caller.
 */
const missingRow = (
	item: CallHierarchyItem,
	notes: ReadonlyArray<string>,
): CallHierarchyIncomingCall => ({
	from: {
		name: "Callers may be missing",
		kind: SymbolKind.Null,
		uri: item.uri,
		range: item.range,
		selectionRange: item.selectionRange,
		detail: notes.join(DETAIL_SEPARATOR),
	},
	fromRanges: [],
});

/** What a possible call goes through, as a row's `detail` names it. */
const viaName = (via: ApexItem | string): string =>
	typeof via === "string" ? via : qualifiedName(via);

/**
 * The `detail` parts of a row for a declaration reached by calls, as both
 * directions write them: its container, then `+N possible via` the
 * declarations possible calls go through; or, with no confirmed call,
 * `possible: via` them first.
 */
const callParts = (
	item: ApexItem,
	confirmed: boolean,
	vias: ReadonlyArray<string>,
): string[] => {
	const names = vias.join(", ");
	return confirmed
		? [
				containerOf(item),
				vias.length > 0 ? `+${vias.length} possible via ${names}` : "",
			]
		: [`possible: via ${names}`, containerOf(item)];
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
				fromRanges: row.sites.map((site) => spanRange(caller, site, row.item)),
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
		const vias = [...possible.values()];
		const names = vias.map(({ via }) => qualifiedName(via));
		return {
			item,
			parts: callParts(item, confirmed.length > 0, names),
			sites: sorted(
				confirmed.length > 0 ? confirmed : vias.flatMap(({ sites }) => sites),
			),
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
const spanRange = (
	caller: TextDocument,
	site: number,
	callee: ApexItem,
): Range => {
	const written = /^[A-Za-z_]\w*/.exec(caller.getText().slice(site))?.[0];
	return rangeIn(caller, site, site + (written ?? callee.name).length);
};
