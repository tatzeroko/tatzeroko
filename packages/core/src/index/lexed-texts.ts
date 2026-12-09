import type { ReadonlyTokens, Tokens } from "../apex/lexer";

/**
 * Bytes of token arrays kept for open documents at most: the `byteLength`
 * of token kinds, starts, ends and bracket pairs, plus 8 bytes per doc
 * comment offset, which are a plain array. The largest Apex file of the pinned projects (681,728 characters,
 * about 125,000 tokens) takes about 1.6 MB.
 */
export const LEXED_TEXT_BYTES = 2_000_000;

/** An open document's text with its tokens and, once asked, bracket pairs. */
export type LexedText = {
	readonly text: string;
	readonly tokens: ReadonlyTokens;
	pairs?: Int32Array;
};

type Entry = LexedText & { bytes: number };

/**
 * Tokens of open documents' latest text, so that a question about the text
 * just indexed does not lex it again. An entry answers only for the very
 * text it was lexed from, so it is never stale. Least recently used entries
 * go first once {@link LEXED_TEXT_BYTES} is exceeded; a document larger than
 * that is not kept at all.
 */
export class LexedTexts {
	/** Least recently used first. */
	private readonly entries = new Map<string, Entry>();
	private bytes = 0;

	/** Keeps a document's tokens, trimmed to their count, for `text`. */
	keep(file: string, text: string, tokens: Tokens): void {
		this.forget(file);
		const trimmed = trim(tokens);
		const bytes = bytesOf(trimmed);
		if (bytes > LEXED_TEXT_BYTES) {
			return;
		}

		this.entries.set(file, { text, tokens: trimmed, bytes });
		this.bytes += bytes;
		this.evict();
	}

	/** The entry for a file, when `text` is the text it was lexed from. */
	get(file: string, text: string): LexedText | undefined {
		const entry = this.entries.get(file);
		if (entry === undefined || entry.text !== text) {
			return undefined;
		}

		this.entries.delete(file);
		this.entries.set(file, entry);
		return entry;
	}

	/** Records the bracket pairs computed for an entry's tokens. */
	keepPairs(file: string, entry: LexedText, pairs: Int32Array): void {
		const kept = this.entries.get(file);
		if (kept !== entry || kept.pairs) {
			return;
		}

		kept.pairs = pairs;
		kept.bytes += pairs.byteLength;
		this.bytes += pairs.byteLength;
		this.evict();
	}

	forget(file: string): void {
		const entry = this.entries.get(file);
		if (entry) {
			this.bytes -= entry.bytes;
			this.entries.delete(file);
		}
	}

	/** Bytes the kept arrays take. */
	get size(): number {
		return this.bytes;
	}

	private evict(): void {
		for (const [file] of this.entries) {
			if (this.bytes <= LEXED_TEXT_BYTES) {
				return;
			}
			this.forget(file);
		}
	}
}

/** Copies of the arrays at exactly their count: the lexer over-allocates. */
function trim(tokens: Tokens): Tokens {
	const { count } = tokens;
	return {
		text: tokens.text,
		count,
		kind: tokens.kind.slice(0, count),
		start: tokens.start.slice(0, count),
		end: tokens.end.slice(0, count),
		docs: tokens.docs,
	};
}

function bytesOf(tokens: Tokens): number {
	return (
		tokens.kind.byteLength +
		tokens.start.byteLength +
		tokens.end.byteLength +
		tokens.docs.length * 8
	);
}
