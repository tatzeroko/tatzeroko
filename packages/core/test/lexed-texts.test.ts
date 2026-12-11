import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../src";
import { encodeApexFacts } from "../src/apex/encoded-facts";
import { tokenize } from "../src/apex/lexer";
import { ApexIndex } from "../src/index/apex-index";
import { FileResolver } from "../src/index/infer";
import { LEXED_TEXT_BYTES, LexedTexts } from "../src/index/lexed-texts";

const FILE = "/w/app/classes/A.cls";
const TEXT = `public class A {
	Integer count;
	void run(A other) { other.count = count + 1; run(other); }
}`;

const model = () =>
	new WorkspaceModel([
		parseProject(
			"/w/sfdx-project.json",
			'{"packageDirectories":[{"path":"app"}]}',
		),
	]);

/** Every token's kind, start and end, as plain arrays. */
const flat = (tokens: {
	count: number;
	kind: ArrayLike<number>;
	start: ArrayLike<number>;
	end: ArrayLike<number>;
	docs: ReadonlyArray<number>;
}) => ({
	kind: Array.from(tokens.kind).slice(0, tokens.count),
	start: Array.from(tokens.start).slice(0, tokens.count),
	end: Array.from(tokens.end).slice(0, tokens.count),
	docs: [...tokens.docs],
});

describe("LexedTexts", () => {
	it("answers only for the text it was given, trimmed to the tokens' count", () => {
		const lexed = new LexedTexts();
		const tokens = tokenize(TEXT);
		lexed.keep(FILE, TEXT, tokens);

		const entry = lexed.get(FILE, TEXT);
		expect(entry && flat(entry.tokens)).toEqual(flat(tokens));
		expect(entry?.tokens.kind.length).toBe(tokens.count);
		expect(lexed.get(FILE, `${TEXT} `)).toBeUndefined();
		expect(lexed.get("/w/app/classes/B.cls", TEXT)).toBeUndefined();
	});

	it("stays within its byte budget, dropping the least recently used first", () => {
		const lexed = new LexedTexts();
		// About a third of the budget each.
		const text = "a ".repeat(Math.floor(LEXED_TEXT_BYTES / 9 / 3));
		for (const name of ["one", "two", "three"]) {
			lexed.keep(name, text, tokenize(text));
		}
		lexed.get("one", text);
		lexed.keep("four", text, tokenize(text));

		expect(lexed.size).toBeLessThanOrEqual(LEXED_TEXT_BYTES);
		expect(lexed.get("two", text)).toBeUndefined();
		expect(lexed.get("one", text)).toBeDefined();
		expect(lexed.get("four", text)).toBeDefined();
	});

	it("keeps nothing for a document larger than the budget", () => {
		const lexed = new LexedTexts();
		const text = "a ".repeat(Math.ceil(LEXED_TEXT_BYTES / 9) + 1);
		lexed.keep(FILE, text, tokenize(text));
		expect(lexed.get(FILE, text)).toBeUndefined();
		expect(lexed.size).toBe(0);
	});
});

describe("ApexIndex and open documents' tokens", () => {
	it("keeps tokens only for open documents, and forgets them on any other update or removal", () => {
		const index = new ApexIndex(model());
		index.update(FILE, TEXT);
		expect(index.lexedText(FILE, TEXT)).toBeUndefined();

		index.update(FILE, TEXT, true);
		expect(index.lexedText(FILE, TEXT)).toBeDefined();
		expect(index.lexedBytes).toBeGreaterThan(0);
		// Paths are normalised as for every other question.
		expect(index.lexedText(FILE.replaceAll("/", "\\"), TEXT)).toBe(
			index.lexedText(FILE, TEXT),
		);

		// Closed: the server indexes the text on disk again, not as open.
		index.update(FILE, TEXT);
		expect(index.lexedText(FILE, TEXT)).toBeUndefined();

		index.update(FILE, TEXT, true);
		index.remove(FILE);
		expect(index.lexedText(FILE, TEXT)).toBeUndefined();
		expect(index.lexedBytes).toBe(0);
	});

	it("answers every offset the same with kept tokens as with fresh ones, and never from older text", () => {
		const index = new ApexIndex(model());
		const fresh = new ApexIndex(model());
		index.update(FILE, TEXT, true);
		fresh.update(FILE, TEXT);

		// The first resolver computes bracket pairs and keeps them; the second
		// reuses them.
		for (let round = 0; round < 2; round++) {
			const kept = new FileResolver(index, FILE, TEXT);
			const plain = new FileResolver(fresh, FILE, TEXT);
			expect(kept.tokens.count).toBe(plain.tokens.count);
			for (let offset = 0; offset <= TEXT.length; offset++) {
				expect(kept.at(offset)).toEqual(plain.at(offset));
			}
		}

		// A request that still holds the older text keeps its own tokens.
		const older = new FileResolver(index, FILE, TEXT);
		const edited = TEXT.replace("count + 1", "count + 2");
		index.update(FILE, edited, true);
		expect(older.tokens.text).toBe(TEXT);
		expect(new FileResolver(index, FILE, TEXT).tokens.text).toBe(TEXT);
		expect(new FileResolver(index, FILE, edited).tokens.text).toBe(edited);
	});

	it("indexes an open document's facts from an extractor and keeps its tokens", () => {
		const index = new ApexIndex(model());
		const fresh = new ApexIndex(model());
		const extracted: string[][] = [];
		const changed = index.updateOpen(FILE, TEXT, (texts) => {
			extracted.push([...texts]);
			return encodeApexFacts(texts);
		});
		fresh.update(FILE, TEXT, true);

		expect(changed).toBe(true);
		expect(extracted).toEqual([[TEXT]]);
		expect(index.lexedText(FILE, TEXT)).toBeDefined();
		expect(index.typesIn(FILE)).toEqual(fresh.typesIn(FILE));
		expect(index.updateOpen(FILE, TEXT, encodeApexFacts)).toBe(false);
	});

	it("leaves the index as it was when the extractor throws", () => {
		const index = new ApexIndex(model());
		index.update(FILE, TEXT, true);
		const types = index.typesIn(FILE);
		expect(() =>
			index.updateOpen(FILE, "class B {}", () => {
				throw new Error("unavailable");
			}),
		).toThrow("unavailable");
		expect(index.typesIn(FILE)).toBe(types);
		expect(index.lexedText(FILE, TEXT)).toBeDefined();
	});
});
