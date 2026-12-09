import type { ReadonlyTokens } from "../apex/lexer";

const LPAREN = 40;
const RPAREN = 41;
const LBRACKET = 91;
const RBRACKET = 93;
const LBRACE = 123;
const RBRACE = 125;

/**
 * Partner index of every bracket token, -1 where there is none, in one pass
 * with a stack of open brackets.
 *
 * Half-typed code is often unbalanced, so a closer that does not match the
 * innermost opener is handled as follows. A stray `)` or `]` stays unmatched
 * and changes nothing. A `}` discards the openers above the nearest `{`,
 * leaving them unmatched, and pairs with that `{`: a missing `)` inside a
 * block then spoils only that block, not the rest of the file. A `}` with no
 * open `{` empties the stack and stays unmatched. Openers still on the stack
 * at the end stay unmatched.
 */
export function matchBrackets({ count, kind }: ReadonlyTokens): Int32Array {
	const pairs = new Int32Array(count).fill(-1);
	const openers: number[] = [];
	for (let i = 0; i < count; i++) {
		const tokenKind = kind[i];
		if (
			tokenKind === LPAREN ||
			tokenKind === LBRACKET ||
			tokenKind === LBRACE
		) {
			openers.push(i);
		} else if (
			tokenKind === RPAREN ||
			tokenKind === RBRACKET ||
			tokenKind === RBRACE
		) {
			// The opener this closer needs.
			let open: number;
			if (tokenKind === RPAREN) {
				open = LPAREN;
			} else if (tokenKind === RBRACKET) {
				open = LBRACKET;
			} else {
				open = LBRACE;
			}
			const top = openers[openers.length - 1];
			if (top !== undefined && kind[top] === open) {
				openers.pop();
				pairs[i] = top;
				pairs[top] = i;
			} else if (tokenKind === RBRACE) {
				// Unbalanced input: discard the openers above the nearest `{`,
				// leaving them unmatched, and pair with that `{` if there is one.
				while (
					openers.length > 0 &&
					kind[openers[openers.length - 1]] !== LBRACE
				) {
					openers.pop();
				}
				const brace = openers.pop();
				if (brace !== undefined) {
					pairs[i] = brace;
					pairs[brace] = i;
				}
			}
		}
	}

	return pairs;
}
