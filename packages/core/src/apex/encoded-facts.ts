import {
	type ApexAnnotation,
	type ApexFacts,
	type ApexMember,
	type ApexMemberKind,
	type ApexParam,
	type ApexType,
	type ApexTypeKind,
	exposeTypes,
	extractApexFacts,
	NONE,
} from "./facts";
import { Kind, tokenize } from "./lexer";
import { SymbolPool } from "./symbol-pool";

/**
 * Facts of a batch of files as the Rust core encodes them
 * (`crates/tatzeroko-core/src/batch.rs` documents the layout): one string
 * table, as a concatenation and each string's UTF-16 length, and one array
 * of numbers that refers to it.
 */
export type EncodedApexFacts = {
	readonly text: string;
	readonly lengths: ArrayLike<number>;
	readonly data: ArrayLike<number>;
};

/** Extracts the facts of many texts at once, in order. */
export type ApexFactsExtractor = (
	texts: ReadonlyArray<string>,
) => EncodedApexFacts;

/** Kinds in the order of their codes in the encoding. */
const TYPE_KINDS: ReadonlyArray<ApexTypeKind> = [
	"class",
	"interface",
	"enum",
	"trigger",
];
const MEMBER_KINDS: ReadonlyArray<ApexMemberKind> = [
	"method",
	"constructor",
	"field",
	"property",
	"enumValue",
];

/**
 * The facts `extractApexFacts` gives for each of `texts`, from their
 * encoding: the same objects with the same interned strings and lists, and
 * the same symbol ids when the files come in the order they would have been
 * extracted.
 *
 * @throws When the encoding does not describe exactly `texts.length` files,
 * which means the extractor and this decoder disagree about the layout.
 */
export function decodeApexFacts(
	encoded: EncodedApexFacts,
	texts: ReadonlyArray<string>,
	pool: SymbolPool,
): ApexFacts[] {
	const { data } = encoded;
	const strings = splitStrings(encoded);
	// Each distinct string is interned, and each identifier given its id, once per batch.
	const interned: string[] = [];
	const symbolIds: number[] = [];
	const string = (index: number) => {
		let value = interned[index];
		if (value === undefined) {
			value = pool.intern(strings[index]);
			interned[index] = value;
		}
		return value;
	};

	let at = 0;
	const next = () => data[at++];
	const stringList = (): string[] => {
		const count = next();
		const values: string[] = [];
		for (let i = 0; i < count; i++) {
			values.push(string(next()));
		}
		return values;
	};
	const annotations = (): ReadonlyArray<ApexAnnotation> => {
		const count = next();
		if (count === 0) {
			return NONE;
		}
		const values: ApexAnnotation[] = [];
		for (let i = 0; i < count; i++) {
			const name = string(next());
			values.push({ name, args: string(next()) });
		}
		return values;
	};

	const member = (): ApexMember => {
		const kind = MEMBER_KINDS[next()];
		const name = string(next());
		const type = string(next());
		const offset = next();
		const doc: readonly [number, number] | undefined =
			next() === 1 ? [next(), next()] : undefined;
		const modifiers = stringList();
		const memberAnnotations = annotations();
		const paramCount = next();
		let params: ReadonlyArray<ApexParam> = NONE;
		if (paramCount > 0) {
			const values: ApexParam[] = [];
			for (let i = 0; i < paramCount; i++) {
				const paramName = string(next());
				values.push({ name: paramName, type: string(next()) });
			}
			params = values;
		}

		return {
			kind,
			name,
			type,
			params,
			modifiers: modifiers.length ? pool.list(modifiers) : NONE,
			annotations: memberAnnotations,
			offset,
			...(doc ? { doc } : {}),
		};
	};

	const type = (): ApexType => {
		const kind = TYPE_KINDS[next()];
		const name = string(next());
		const outerIndex = next();
		const offset = next();
		const end = next();
		const modifiers = stringList();
		const typeAnnotations = annotations();
		const superTypes = stringList();
		const memberCount = next();
		const members: ApexMember[] = [];
		for (let i = 0; i < memberCount; i++) {
			members.push(member());
		}

		return {
			kind,
			name,
			...(outerIndex === 0 ? {} : { outer: string(outerIndex - 1) }),
			modifiers: pool.list(modifiers),
			annotations: typeAnnotations,
			superTypes: superTypes.length ? superTypes : NONE,
			members,
			offset,
			end,
		};
	};

	const files: ApexFacts[] = [];
	for (const text of texts) {
		const typeCount = next();
		const identifierCount = next();
		const symbols = new Uint32Array(identifierCount);
		for (let i = 0; i < identifierCount; i++) {
			const index = next();
			let id = symbolIds[index];
			if (id === undefined) {
				id = pool.id(strings[index]);
				symbolIds[index] = id;
			}
			symbols[i] = id;
		}

		const types: ApexType[] = [];
		for (let i = 0; i < typeCount; i++) {
			types.push(type());
		}
		files.push({ types: exposeTypes(types, text), symbols: symbols.sort() });
	}

	if (at !== data.length) {
		throw new Error(
			`encoded facts hold ${data.length} numbers; ${texts.length} files used ${at}`,
		);
	}
	return files;
}

/** The string table's strings, sliced out by their lengths. */
function splitStrings({ text, lengths }: EncodedApexFacts): string[] {
	const strings: string[] = new Array(lengths.length);
	let start = 0;
	for (let i = 0; i < lengths.length; i++) {
		const end = start + lengths[i];
		strings[i] = text.slice(start, end);
		start = end;
	}
	if (start !== text.length) {
		throw new Error(
			`encoded facts' strings take ${start} of ${text.length} code units`,
		);
	}
	return strings;
}

/**
 * The encoding of `texts` that the Rust core gives, from core's own
 * extraction: the reference the Rust encoder is compared with, and an
 * extractor where no Rust build is at hand.
 */
export function encodeApexFacts(
	texts: ReadonlyArray<string>,
): EncodedApexFacts {
	const strings: string[] = [];
	const indexes = new Map<string, number>();
	const data: number[] = [];
	const string = (value: string) => {
		let index = indexes.get(value);
		if (index === undefined) {
			index = strings.length;
			strings.push(value);
			indexes.set(value, index);
		}
		return index;
	};
	const list = (values: ReadonlyArray<string>) => {
		data.push(values.length);
		for (const value of values) {
			data.push(string(value));
		}
	};
	const annotations = (values: ReadonlyArray<ApexAnnotation>) => {
		data.push(values.length);
		for (const { name, args } of values) {
			// Two statements, so that the name is indexed first, as in Rust.
			const nameIndex = string(name);
			data.push(nameIndex, string(args));
		}
	};

	for (const text of texts) {
		const { types } = extractApexFacts(text, new SymbolPool());
		data.push(types.length);
		list(identifiersOf(text));
		for (const type of types) {
			const name = string(type.name);
			const outer = type.outer === undefined ? 0 : string(type.outer) + 1;
			data.push(
				TYPE_KINDS.indexOf(type.kind),
				name,
				outer,
				type.offset,
				type.end,
			);
			list(type.modifiers);
			annotations(type.annotations);
			list(type.superTypes);
			data.push(type.members.length);
			for (const member of type.members) {
				const memberName = string(member.name);
				const memberType = string(member.type);
				data.push(MEMBER_KINDS.indexOf(member.kind), memberName, memberType);
				data.push(member.offset);
				data.push(...(member.doc ? [1, ...member.doc] : [0]));
				list(member.modifiers);
				annotations(member.annotations);
				data.push(member.params.length);
				for (const param of member.params) {
					const paramName = string(param.name);
					data.push(paramName, string(param.type));
				}
			}
		}
	}

	return {
		text: strings.join(""),
		lengths: Uint32Array.from(strings, (value) => value.length),
		data: Uint32Array.from(data),
	};
}

/** A text's identifiers, lower case and unique, in order of first appearance. */
function identifiersOf(text: string): string[] {
	const { count, kind, start, end } = tokenize(text);
	const identifiers = new Set<string>();
	for (let i = 0; i < count; i++) {
		if (kind[i] === Kind.Ident) {
			identifiers.add(text.slice(start[i], end[i]).toLowerCase());
		}
	}
	return [...identifiers];
}
