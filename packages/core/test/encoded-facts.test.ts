import { describe, expect, it } from "vitest";
import { decodeApexFacts, encodeApexFacts } from "../src/apex/encoded-facts";
import { extractApexFacts } from "../src/apex/facts";
import { SymbolPool } from "../src/apex/symbol-pool";

const TEXTS = [
	`/** Finds. */
@RestResource(urlMapping='/x/*')
global with sharing class Ctl extends Base implements Schedulable {
	/** Searches 😀. */
	@AuraEnabled(cacheable=true)
	public static List<Contact> search(final String query, Map<Id, Account> byId) { return null; }
	public Ctl() {}
	private Integer count = 0, total;
	public String label { get; set; }
	public enum Mood { HAPPY, SAD }
	class Inner { Ctl outer; }
}`,
	"trigger AccountTrigger on Account (before insert) { CTL.search(Trigger.new); }",
	"",
	"interface Shape { Decimal area(); }",
];

describe("encoded Apex facts", () => {
	it("decode into the facts core extracts one file after another, symbol ids included", () => {
		const texts = [...TEXTS, ...TEXTS.toReversed()];
		const pool = new SymbolPool();
		const reference = new SymbolPool();
		const decoded = decodeApexFacts(encodeApexFacts(texts), texts, pool);
		expect(decoded).toEqual(
			texts.map((text) => extractApexFacts(text, reference)),
		);
		expect(pool.size).toBe(reference.size);
	});

	it("decode truncated files as core reads them", () => {
		const [text] = TEXTS;
		const texts = Array.from({ length: text.length + 1 }, (_, end) =>
			text.slice(0, end),
		);
		const reference = new SymbolPool();
		expect(
			decodeApexFacts(encodeApexFacts(texts), texts, new SymbolPool()),
		).toEqual(texts.map((truncated) => extractApexFacts(truncated, reference)));
	});

	it("keep each distinct string once, with UTF-16 lengths", () => {
		const { text, lengths } = encodeApexFacts(TEXTS);
		const strings: string[] = [];
		let start = 0;
		for (const length of lengths) {
			strings.push(text.slice(start, start + length));
			start += length;
		}
		expect(start).toBe(text.length);
		expect(new Set(strings).size).toBe(strings.length);
		expect(strings).toContain("ctl");
		expect(strings).toContain("Ctl");
	});

	it("refuse an encoding that does not describe exactly the texts given", () => {
		const encoded = encodeApexFacts(TEXTS);
		expect(() =>
			decodeApexFacts(encoded, TEXTS.slice(0, -1), new SymbolPool()),
		).toThrow(/encoded facts hold/);
		expect(() =>
			decodeApexFacts(
				{ ...encoded, text: `${encoded.text}x` },
				TEXTS,
				new SymbolPool(),
			),
		).toThrow(/strings take/);
	});
});
