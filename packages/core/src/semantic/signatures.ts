import type { MemberOf } from "../index/apex-index";
import type { FileResolver } from "../index/infer";
import {
	lastTokenBefore,
	type PositionSyntax,
	positionSyntaxAt,
} from "../syntax/positions";
import { readBodyAt } from "../syntax/read-bodies";

/** One overload, as signature help shows it. */
export type Signature = {
	/** `List<Contact> search(String query)`; a constructor has no return type. */
	readonly label: string;
	/** Each parameter's `[start, end)` in `label`. */
	readonly parameters: ReadonlyArray<readonly [number, number]>;
	/** File and offset of the declaration's name. */
	readonly file: string;
	readonly offset: number;
};

/** What `SemanticWorkspace.signatureHelp` answers. */
export type SignatureHelp = {
	readonly signatures: ReadonlyArray<Signature>;
	readonly activeSignature: number;
	readonly activeParameter: number;
};

/**
 * Signature help at an offset of an Apex file: the overloads of the
 * innermost call or `new T(` whose parentheses hold it. Undefined outside a
 * call, in a comment or literal, and when the callee does not resolve to
 * workspace declarations: platform methods are not described.
 *
 * The active signature is the overload the resolver selects for a closed
 * call when it selects exactly one; otherwise the one the arguments written
 * so far fit best (`preferredOverload`); otherwise the first, in declaration
 * order, with a parameter at the active position, or the first.
 */
export function signatureHelpAt(
	resolver: FileResolver,
	offset: number,
	syntax: PositionSyntax = positionSyntaxAt(
		readBodyAt(resolver.tokens, resolver.pairs, offset),
		offset,
	),
): SignatureHelp | undefined {
	const { call } = syntax;
	if (!call) {
		return undefined;
	}
	// The name's and the `(`'s tokens, as these tokens have them, or no answer.
	const name = tokenAt(resolver.tokens, call.name[0]);
	const open = tokenAt(resolver.tokens, call.open);
	if (name < 0 || open < 0 || resolver.tokens.end[name] !== call.name[1]) {
		return undefined;
	}
	const { isNew } = call;
	const targets = resolver.callTargets(name, isNew);
	if (!targets || targets.length === 0) {
		return undefined;
	}

	const { activeParameter } = call;
	let activeSignature = -1;
	if (call.isClosed && !isNew) {
		const selected = resolver
			.resolveToken(name)
			.references.filter((reference) => reference.kind === "member");
		if (selected.length === 1) {
			const [only] = selected;
			activeSignature = targets.findIndex(
				({ member }) => only.kind === "member" && member === only.member,
			);
		}
	}
	if (activeSignature < 0) {
		activeSignature = preferredOverload(resolver, targets, open, offset);
	}
	if (activeSignature < 0) {
		activeSignature = targets.findIndex(
			({ member }) => member.params.length > activeParameter,
		);
	}
	return {
		signatures: targets.map(toSignature),
		activeSignature: Math.max(0, activeSignature),
		activeParameter,
	};
}

/**
 * The overload the arguments written before the offset fit best: the first
 * that every known one matches exactly, else the first none certainly
 * misfits; -1 when all do. Only overloads with a parameter for each argument,
 * the one being written included, are considered.
 */
function preferredOverload(
	resolver: FileResolver,
	targets: ReadonlyArray<MemberOf>,
	open: number,
	offset: number,
): number {
	const args = resolver.argumentsBefore(open, offset);
	const fits = targets.map((target) => resolver.fitsArguments(target, args));
	const exact = fits.indexOf("exact");
	return exact >= 0 ? exact : fits.indexOf("maybe");
}

function toSignature({ owner, member }: MemberOf): Signature {
	const prefix =
		member.kind === "constructor"
			? `${member.name}(`
			: `${member.type} ${member.name}(`;
	let label = prefix;
	const parameters: Array<readonly [number, number]> = [];
	member.params.forEach((param, index) => {
		if (index > 0) {
			label += ", ";
		}
		const start = label.length;
		label += `${param.type} ${param.name}`;
		parameters.push([start, label.length]);
	});
	return {
		label: `${label})`,
		parameters,
		file: owner.file,
		offset: member.offset,
	};
}

/** The token that starts at an offset, or -1. */
function tokenAt(tokens: FileResolver["tokens"], offset: number): number {
	const token = lastTokenBefore(tokens, offset + 1);
	return token >= 0 && tokens.start[token] === offset ? token : -1;
}
