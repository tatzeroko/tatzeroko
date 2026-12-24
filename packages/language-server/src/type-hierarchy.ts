import type {
	ApexConfirmedItem,
	ApexImplementations,
	ApexItem,
	ApexItemsAt,
	ApexSubtypes,
	ApexSupertypes,
	ApexSymbolKey,
} from "@tatzeroko/core";
import {
	type Location,
	type LocationLink,
	LSPErrorCodes,
	type Range,
	ResponseError,
	type TypeHierarchyItem,
} from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { DocumentPosition } from "./context";
import { SYMBOL_KINDS } from "./document-symbols";
import { askInIndexedTexts, type IndexedTextSource } from "./indexed-texts";
import {
	canSeeApexDeclaration,
	type ProjectLookup,
	type RoutingOptions,
} from "./routing";
import type { WorkspaceService } from "./workspace";
import { readSymbolKey } from "./workspace/symbol-keys";

/**
 * Version of the `data` a type hierarchy or call hierarchy item carries to
 * the next request.
 */
export const DATA_VERSION = 1;

/** Separates the parts of an item's `detail`, as VS Code shows it dimmed. */
export const DETAIL_SEPARATOR = " · ";

/** The kinds of item a type hierarchy starts at: types, triggers left out. */
const HIERARCHY_KINDS: ReadonlySet<ApexItem["kind"]> = new Set([
	"class",
	"interface",
	"enum",
]);

/** The kinds of member whose implementations an editor may ask for. */
const IMPLEMENTED_MEMBER_KINDS: ReadonlySet<ApexItem["kind"]> = new Set([
	"method",
	"property",
]);

/** What type hierarchy and implementations need of the server. */
export type TypeHierarchySource = IndexedTextSource &
	ProjectLookup &
	Pick<
		WorkspaceService,
		"apexItemsAt" | "apexSupertypes" | "apexSubtypes" | "apexImplementationsAt"
	>;

export const cancelled = () =>
	new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");

/**
 * The type the name at a request's place stands for, as the one item of a
 * type hierarchy, or null. Only a name the files decide is prepared: one
 * that may mean several types, a member's name and a trigger's give none,
 * and so does a type the asking file may not be shown
 * (`canSeeApexDeclaration`).
 *
 * Its `detail` says, beside its container, what the files leave open and
 * the lists below cannot show: supertypes that are ambiguous or resolve to
 * no workspace type, a supertype list cut off, subtypes that may be
 * missing, and subscribers of its package who may extend it.
 */
export const prepareTypeHierarchy = async (
	source: TypeHierarchySource,
	options: RoutingOptions,
	{ file, text, offset }: DocumentPosition,
	isCancelled: () => boolean,
): Promise<TypeHierarchyItem[] | ResponseError<void> | null> => {
	const located = await askInIndexedTexts(
		source,
		() => {
			const prepared = soleType(source.apexItemsAt(file, text, offset));
			if (
				!prepared ||
				!canSeeApexDeclaration(options, source, file, prepared.file)
			) {
				return undefined;
			}
			return {
				prepared,
				supertypes: source.apexSupertypes(prepared.key),
				subtypes: source.apexSubtypes(prepared.key),
			};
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
	const { prepared, supertypes, subtypes } = answer;
	return [
		toHierarchyItem(
			prepared,
			document,
			openNotes(prepared, supertypes, subtypes),
		),
	];
};

/**
 * The supertypes or subtypes of an item `prepareTypeHierarchy` or an
 * earlier call gave, one level. Only types the files decide are listed.
 * Each edge is judged by the file that writes it: a supertype must be one
 * the item's file may be shown, and a subtype's own file must be one that
 * may be shown the item. `ContentModified` when the item's key names no
 * type any more; null for `data` this server did not write.
 */
export const relatedTypes = async (
	source: TypeHierarchySource,
	options: RoutingOptions,
	item: TypeHierarchyItem,
	direction: "supertypes" | "subtypes",
	isCancelled: () => boolean,
): Promise<TypeHierarchyItem[] | ResponseError<void> | null> => {
	const key = readItemData(item.data);
	if (!key) {
		return null;
	}
	const located = await askInIndexedTexts<ApexSupertypes | ApexSubtypes>(
		source,
		() =>
			direction === "supertypes"
				? source.apexSupertypes(key)
				: source.apexSubtypes(key),
		({ items }) => items.map(({ item: found }) => found.file),
		isCancelled,
	);
	if (!located) {
		return cancelled();
	}
	if (!located.answer) {
		return new ResponseError(
			LSPErrorCodes.ContentModified,
			"the type is no longer declared",
		);
	}
	return located.answer.items.flatMap(({ item: found }) => {
		const isShown =
			direction === "supertypes"
				? canSeeApexDeclaration(options, source, key.file, found.file)
				: canSeeApexDeclaration(options, source, found.file, key.file);
		const document = located.documents.get(found.file);
		return isShown && document ? [toHierarchyItem(found, document)] : [];
	});
};

/**
 * The implementations of the type, method or property the name at a
 * request's place stands for, or null where the files decide no one
 * declaration: an ambiguous name, a trigger, a constructor, a field, and a
 * declaration the asking file may not be shown.
 *
 * For a type, the classes that implement it at any depth. For a method or
 * property, the declarations with a body that a call to it runs on an
 * object of its type or a type below. A static or private member, which
 * nothing overrides, gives an empty list.
 *
 * Routing follows references: the asker must be shown the type, or the
 * member's own type, and each class is judged by its own project. The
 * engine judges that edge by edge, from the file that writes each
 * supertype, as `subtypes` does, so a class reached through a class of a
 * project it declares is listed even when its own project does not
 * declare the type's. Checking each class against the type here would drop
 * those, and implementations would disagree with the type hierarchy. Only
 * what the files decide is listed: the protocol cannot say that more may
 * exist, and the engine's `possible` members, whose parameter lists are
 * unfinished, are left out until their lists close.
 *
 * `LocationLink`s, with the declaration as target range and its name as
 * target selection range, where the client takes them (`canLink`);
 * otherwise `Location`s of the names.
 */
export const implementationsAtName = async (
	source: TypeHierarchySource,
	options: RoutingOptions,
	{ file, text, offset }: DocumentPosition,
	canLink: boolean,
	isCancelled: () => boolean,
): Promise<Location[] | LocationLink[] | ResponseError<void> | null> => {
	const located = await askInIndexedTexts(
		source,
		() => {
			const owner = soleImplementable(source.apexItemsAt(file, text, offset));
			if (!owner || !canSeeApexDeclaration(options, source, file, owner.file)) {
				return undefined;
			}
			const implementations = source.apexImplementationsAt(file, text, offset);
			return implementations && { confirmed: confirmedOf(implementations) };
		},
		({ confirmed }) => confirmed.map(({ item }) => item.file),
		isCancelled,
	);
	if (!located) {
		return cancelled();
	}
	const { answer, documents } = located;
	if (!answer) {
		return null;
	}
	const shown = answer.confirmed.flatMap(({ item }) => {
		const document = documents.get(item.file);
		return document ? [{ item, document }] : [];
	});
	if (!canLink) {
		return shown.map(({ item, document }) => ({
			uri: document.uri,
			range: nameRange(document, item),
		}));
	}
	return shown.map(({ item, document }) => ({
		targetUri: document.uri,
		targetRange: rangeIn(document, item.start, item.end),
		targetSelectionRange: nameRange(document, item),
	}));
};

/** The items of an answer the files decide, leaving out the `possible`. */
const confirmedOf = ({
	items,
}: ApexImplementations): ReadonlyArray<ApexConfirmedItem> =>
	items.filter(
		(found): found is ApexConfirmedItem => found.class === "confirmed",
	);

/**
 * The one type, method or property a place's name stands for, when the
 * files decide it. A member's `file` is its type's, so the asker is judged
 * against the type's project either way.
 */
const soleImplementable = (
	at: ApexItemsAt | undefined,
): ApexItem | undefined => {
	if (at?.items.length !== 1) {
		return undefined;
	}
	const [{ item, class: certainty }] = at.items;
	return certainty === "confirmed" &&
		(HIERARCHY_KINDS.has(item.kind) || IMPLEMENTED_MEMBER_KINDS.has(item.kind))
		? item
		: undefined;
};

/** The one type a place's name stands for, when the files decide it. */
const soleType = (at: ApexItemsAt | undefined): ApexItem | undefined => {
	if (at?.items.length !== 1) {
		return undefined;
	}
	const [{ item, class: certainty }] = at.items;
	return certainty === "confirmed" && HIERARCHY_KINDS.has(item.kind)
		? item
		: undefined;
};

/**
 * What the files leave open about a prepared type, as text for its
 * `detail`. Supertypes are named as written, without `extends` or
 * `implements`, which the answer does not keep apart.
 */
const openNotes = (
	item: ApexItem,
	supertypes: ApexSupertypes | undefined,
	subtypes: ApexSubtypes | undefined,
): string[] => {
	const ambiguous = supertypes?.ambiguous ?? [];
	const outside = supertypes?.outside ?? [];
	const notes = [
		...ambiguous.map(({ written }) => `${written} (ambiguous)`),
		...outside.map((written) => `${written} (not resolved)`),
	];
	// An ambiguous or unresolved supertype also makes the list incomplete,
	// and its own note says so; a list cut off for another reason has none.
	const cutOff =
		supertypes?.complete === false &&
		ambiguous.length === 0 &&
		outside.length === 0;
	if (item.incomplete || cutOff) {
		notes.push("supertype list unfinished");
	}
	if (subtypes && !subtypes.complete) {
		notes.push("subtypes may be missing");
	}
	if (isExtensibleBySubscribers(item)) {
		notes.push("subscribers may extend it");
	}
	return notes;
};

/**
 * Whether code outside the workspace may extend or implement a type: a
 * `global` interface, or `global` virtual or abstract class, of a project
 * with a namespace, which a package's subscribers can see.
 */
const isExtensibleBySubscribers = (item: ApexItem): boolean => {
	const modifiers = item.modifiers ?? [];
	if (item.namespace === "" || !modifiers.includes("global")) {
		return false;
	}
	return (
		item.kind === "interface" ||
		modifiers.includes("virtual") ||
		modifiers.includes("abstract")
	);
};

const isTest = (item: ApexItem): boolean =>
	(item.annotations ?? []).some(
		(annotation) => annotation.toLowerCase() === "istest",
	);

/**
 * A type hierarchy item for a type, ranges read in `document`, the text
 * the engine holds for its file. `detail` is the namespace and the types
 * around it, `@IsTest` for a test class, then `notes`.
 */
const toHierarchyItem = (
	item: ApexItem,
	document: TextDocument,
	notes: ReadonlyArray<string> = [],
): TypeHierarchyItem => {
	const container = [item.namespace, item.container].filter(Boolean).join(".");
	const parts = [container, isTest(item) ? "@IsTest" : "", ...notes].filter(
		Boolean,
	);
	return {
		name: item.name,
		kind: SYMBOL_KINDS[item.kind],
		...(parts.length > 0 ? { detail: parts.join(DETAIL_SEPARATOR) } : {}),
		uri: document.uri,
		range: rangeIn(document, item.start, item.end),
		selectionRange: nameRange(document, item),
		data: { v: DATA_VERSION, key: item.key },
	};
};

export const rangeIn = (
	document: TextDocument,
	start: number,
	end: number,
): Range => ({
	start: document.positionAt(start),
	end: document.positionAt(end),
});

export const nameRange = (document: TextDocument, item: ApexItem): Range =>
	rangeIn(document, item.nameOffset, item.nameOffset + item.name.length);

/**
 * The key a type hierarchy item's `data` carries, as this server wrote it,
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
