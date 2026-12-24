import type { ApexSymbolKey } from "@tatzeroko/core";

/**
 * The most workspace symbols one request answers. Editors ask again with
 * each keystroke of the query, so the best 256 are enough to choose from.
 */
export const WORKSPACE_SYMBOL_LIMIT = 256;

/** Whether the engine may be asked for `limit` workspace symbols. */
export const isWorkspaceSymbolLimit = (limit: number): boolean =>
	Number.isInteger(limit) && limit >= 0 && limit <= WORKSPACE_SYMBOL_LIMIT;

/** The largest ordinal a key carries: the engine reads it as a u32. */
const MAX_ORDINAL = 0xffff_ffff;

type MemberKind = NonNullable<ApexSymbolKey["member"]>["kind"];

const MEMBER_KINDS: ReadonlySet<string> = new Set<MemberKind>([
	"method",
	"constructor",
	"field",
	"property",
	"enumValue",
]);

/**
 * A lone surrogate. With the `u` flag a pair is one code point, so only
 * unpaired halves match. (`String.prototype.isWellFormed` needs Node 20;
 * the server supports 18.)
 */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * `text` with each lone surrogate replaced by U+FFFD. Questions cross as
 * JSON, and the engine's JSON reader refuses the escape `JSON.stringify`
 * writes for a lone surrogate: the question would fail, which stops the
 * engine. No Apex name holds either, so a query matches the same names.
 */
export const toWellFormed = (text: string): string =>
	LONE_SURROGATE.test(text) ? text.replace(/\p{Cs}/gu, "\ufffd") : text;

/** A string the engine can read: without a lone surrogate. */
const isText = (value: unknown): value is string =>
	typeof value === "string" && !LONE_SURROGATE.test(value);

const isTextArray = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(isText);

/**
 * `value` as a workspace symbol key the engine can read, or undefined.
 * A key comes back from outside, in a symbol's `data`, and the engine
 * fails on one it cannot read, which stops it: `answerApex` cannot tell
 * that failure from a broken engine. So every field is checked here.
 */
export const readSymbolKey = (value: unknown): ApexSymbolKey | undefined => {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const { file, path, member } = value as Record<string, unknown>;
	if (!isText(file) || !isTextArray(path) || path.length === 0) {
		return undefined;
	}
	if (member === undefined) {
		return { file, path };
	}
	if (typeof member !== "object" || member === null) {
		return undefined;
	}
	const { kind, name, ordinal, parameters } = member as Record<string, unknown>;
	const isMember =
		typeof kind === "string" &&
		MEMBER_KINDS.has(kind) &&
		isText(name) &&
		typeof ordinal === "number" &&
		Number.isInteger(ordinal) &&
		ordinal >= 0 &&
		ordinal <= MAX_ORDINAL &&
		(parameters === undefined || isTextArray(parameters));
	if (!isMember) {
		return undefined;
	}
	return {
		file,
		path,
		member: {
			kind: kind as MemberKind,
			name,
			ordinal,
			...(parameters === undefined ? {} : { parameters }),
		},
	};
};
