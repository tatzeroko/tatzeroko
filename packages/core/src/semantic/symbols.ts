import type { ApexDeclaration } from "../apex/engine";
import type { TemplateLocal } from "../lwc/template-locals";
import type { IndexedNamed } from "../metadata/named-index";
import type { Span } from "./types";

/**
 * A declaration a question is about. Two symbols are the same declaration
 * when `keyOf` gives them the same key.
 */
export type SemanticSymbol =
	| {
			readonly kind: "loop";
			readonly file: string;
			readonly local: TemplateLocal;
	  }
	/** A member of a component's class, as one of its templates names it. */
	| {
			readonly kind: "member";
			readonly file: string;
			readonly offset: number;
			readonly name: string;
			readonly template: string;
			readonly uses: ReadonlyArray<number>;
	  }
	| { readonly kind: "named"; readonly definition: IndexedNamed }
	/** A type or member of an Apex file. */
	| { readonly kind: "apex"; readonly declared: ApexDeclaration }
	| { readonly kind: "component"; readonly file: string }
	| {
			readonly kind: "object";
			readonly file: string;
			readonly name: string;
			/** The object's name in a describe file, when it declares it. */
			readonly span?: { readonly offset: number; readonly length: number };
	  }
	| {
			readonly kind: "api";
			readonly span: Span;
			/** The uses in the component's own template that asked. */
			readonly templateUses?: {
				readonly file: string;
				readonly offsets: readonly number[];
			};
			/** The whole member, in the script `span` names, when it is known. */
			readonly declaration?: {
				readonly offset: number;
				readonly length: number;
			};
			readonly name: string;
			/** The component's script. */
			readonly component: string;
	  }
	| {
			readonly kind: "field";
			readonly span: Span;
			readonly name: string;
			/** Whether it names the object it refers to, as a lookup does. */
			readonly isLookup: boolean;
	  };

export const namedSymbol = (definition: IndexedNamed): SemanticSymbol => ({
	kind: "named",
	definition,
});

export const apexSymbol = (declared: ApexDeclaration): SemanticSymbol => ({
	kind: "apex",
	declared,
});

export const fieldSymbol = (field: {
	file: string;
	offset: number;
	name: string;
	nameLength?: number;
	referenceTo?: string;
}): SemanticSymbol => ({
	kind: "field",
	name: field.name,
	isLookup: field.referenceTo !== undefined,
	span: {
		file: field.file,
		offset: field.offset,
		length: field.nameLength ?? field.name.length,
	},
});

/**
 * An object's declaration: its metadata file, or when the workspace has none,
 * the describe file that declares it.
 */
export const objectSymbols = (view: {
	readonly name: string;
	readonly file?: string;
	readonly declaration?: {
		readonly file: string;
		readonly offset: number;
		readonly length: number;
	};
}): SemanticSymbol[] => {
	if (view.file !== undefined) {
		return [{ kind: "object", file: view.file, name: view.name }];
	}
	const { declaration } = view;
	return declaration
		? [
				{
					kind: "object",
					file: declaration.file,
					name: view.name,
					span: { offset: declaration.offset, length: declaration.length },
				},
			]
		: [];
};

/** Where a symbol is declared. Components and objects lead to their file. */
export function spanOf(symbol: SemanticSymbol): Span {
	switch (symbol.kind) {
		case "apex": {
			const { file, offset, name } = symbol.declared;
			return { file, offset, length: name.length };
		}
		case "loop":
			return {
				file: symbol.file,
				offset: symbol.local.offset,
				length: symbol.local.name.length,
			};
		case "member": {
			const { file, offset, name } = symbol;
			return { file, offset, length: name.length };
		}
		case "component":
			return { file: symbol.file, offset: 0, length: 0 };
		case "object":
			return {
				file: symbol.file,
				offset: symbol.span?.offset ?? 0,
				length: symbol.span?.length ?? 0,
			};
		case "field":
			return symbol.span;
		case "api":
			return symbol.declaration
				? { ...symbol.span, declaration: symbol.declaration }
				: symbol.span;
		case "named": {
			const { file, offset, length } = symbol.definition;
			return { file, offset, length };
		}
	}
}

/** The name a symbol is written with; a component's is its script's path. */
export const nameOf = (symbol: SemanticSymbol): string => {
	if (symbol.kind === "loop") return symbol.local.name;
	if (symbol.kind === "apex") {
		return symbol.declared.name;
	}
	if (symbol.kind === "named") {
		return symbol.definition.name;
	}
	return symbol.kind === "field" ||
		symbol.kind === "member" ||
		symbol.kind === "api" ||
		symbol.kind === "object"
		? symbol.name
		: symbol.file;
};

/** Identifies a declaration: its file and offset. */
export function keyOf(symbol: SemanticSymbol): string {
	const { file, offset } = spanOf(symbol);
	return `${file}\0${offset}`;
}

/** Whether a symbol is declared at this place of a file. */
export const isDeclaration = (
	symbol: SemanticSymbol,
	file: string,
	offset: number,
) => {
	const span = spanOf(symbol);
	return span.file === file && span.offset === offset;
};
