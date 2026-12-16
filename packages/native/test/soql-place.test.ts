import { tokenize } from "@tatzeroko/core/dist/apex/lexer";
import { soqlAt } from "@tatzeroko/core/dist/index/soql";
import { matchBrackets } from "@tatzeroko/core/dist/syntax/brackets";
import { describe, expect, it } from "vitest";
import { ARTIFACTS, type BackendKind, loadBackend } from "../src";

/**
 * What a name in an inline SOQL query stands for, from the store's tree, as
 * core's `soqlAt` reads the same text: the same answer at every token
 * boundary of a query-heavy text, its truncations, and the cursor-marked
 * cases core answers; plus the store's own version and lifecycle guards.
 */
const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

const FILE = "/w/classes/Probe.cls";

/** Core's answer at `offset` of `text`, as `soqlAt` reads it. */
const core = (text: string, offset: number) => {
	const tokens = tokenize(text);
	return soqlAt(text, offset, tokens, matchBrackets(tokens));
};

/** Cursor-marked bodies of a method, each answered by both readings. */
const CASES = [
	"List<Account> a = [SELECT Na|me FROM Account];",
	"List<Account> a = [SELECT |Name FROM Account];",
	"List<Account> a = [SELECT Owner.Na|me FROM Account];",
	"List<Account> a = [SELECT Owner|.Name FROM Account];",
	"List<Account> a = [SELECT Id FROM Acc|ount];",
	"List<Account> a = [SELECT Id FROM |Account];",
	"List<Account> a = [SELECT Id, (SELECT Na|me FROM Contacts) FROM Account];",
	"List<Account> a = [SELECT Id, (SELECT Id FROM Cont|acts) FROM Account];",
	"List<Account> a = [SELECT Id FROM Account WHERE Id IN (SELECT AccountId| FROM Contact)];",
	"List<Account> a = [SELECT Id FROM Account WHERE Name = :na|me];",
	"List<Account> a = [SELECT Id FROM Account WHERE Name = :|];",
	"List<Account> a = [SELECT Id FROM Account WHERE Name = :x.|];",
	"List<Account> a = [SELECT Id FROM Account WHERE Name = :'BDI_Mana|geAdvancedMappingCtrl'];",
	"List<Account> a = [SELECT Id FROM Account WHERE Name = :x + |y];",
	"List<Account> a = [SELECT Id FROM Account WHERE Id IN (:(a|bc))];",
	"List<Account> a = [SELECT Id FROM Account acc|];",
	"List<Account> a = [SELECT Id FROM Account WH|ERE Name = 'x'];",
	"List<Account> a = [SELECT Id FROM Account LIMIT |1];",
	"List<Account> a = [SELECT TYPEOF Wh|at WHEN Account THEN Name ELSE Id END FROM Event];",
	"List<Account> a = [SELECT Id, (|SELECT Id FROM Contacts) FROM Account];",
	"List<Account> a = [SELECT Id FROM Account WHERE Name = |:name];",
	"List<Account> a = [SELECT Id, (SELECT Na|me FROM Contacts FROM Account];",
	"List<Account> a = [FIND {x} IN ALL FIELDS RETURNING Acco|unt];",
	"Integer x = 1;|",
	"List<Account> a = [SELECT Id FROM Account",
	// The query's extent ends before the next statement, as core's body
	// reader ends it.
	"List<Account> a = [SELECT Id FROM Acco|unt\n Integer x = 1;",
	// An astral character before the query: both sides count UTF-16 units.
	"// 😀\nList<Account> a = [SELECT Na|me FROM Account];",
];

/** A text with nested queries, binds and SOSL, at every token boundary. */
const PROBE_TEXT = `public class Probe {
	void m() {
		List<Account> a = [SELECT Id, (SELECT Name FROM Contacts) FROM Account WHERE Id IN (SELECT AccountId FROM Contact) AND Name = :filter];
		List<Contact> c = [SELECT Id FROM Contact WHERE Name = :'BDI_ManageAdvancedMappingCtrl' AND Owner.Name = :x + y LIMIT 5];
		List<Account> b = [SELECT Id FROM Account WHERE Id IN (:(a + b))];
		List<Account> u = [SELECT Id FROM Account WHERE Name = :open;
		List<List<SObject>> f = [FIND {x} IN ALL FIELDS RETURNING Account(Id)];
	}
}`;

/** Every token start and end of `text`, and a few truncations of it. */
function probes(text: string): Array<{ text: string; offsets: number[] }> {
	const tokens = tokenize(text);
	const offsets = new Set([0, text.length]);
	for (let i = 0; i < tokens.count; i++) {
		offsets.add(tokens.start[i] as number);
		offsets.add(tokens.end[i] as number);
	}
	const sorted = [...offsets].sort((x, y) => x - y);
	const cuts = [
		text.slice(0, text.indexOf("(SELECT Name") + 12),
		text.slice(0, text.indexOf("= :filter") + 2),
		text.slice(0, text.indexOf("IN (:(a + b))") + 6),
	];
	return [
		{ text, offsets: sorted },
		...cuts.map((cut) => {
			const cutTokens = tokenize(cut);
			const cutOffsets = new Set([0, cut.length]);
			for (let i = 0; i < cutTokens.count; i++) {
				cutOffsets.add(cutTokens.start[i] as number);
				cutOffsets.add(cutTokens.end[i] as number);
			}
			return { text: cut, offsets: [...cutOffsets].sort((x, y) => x - y) };
		}),
	];
}

/**
 * Queries followed by valid code: statements, a nested class, and members
 * with annotations and modifiers. Removing part of a query's line in the
 * middle of the file leaves the query unclosed with that code after it, as
 * an editor does while the line is retyped; cutting at the end of the text
 * never does.
 */
const FOLLOWED_TEXT = `public class Followed {
	@AuraEnabled(cacheable=true)
	public static List<Account> load(Id id) {
		List<Account> a = [SELECT Id, Name FROM Account WHERE Id IN :new Set<Id>{id} AND Name != null];
		if (a.isEmpty()) {
			return null;
		}
		List<Contact> c = [SELECT Id, (SELECT Name FROM Cases) FROM Contact WHERE AccountId = :id FOR UPDATE];
		for (Contact each : c) {
			insert each;
		}
		return a;
	}

	@IsTest
	static void loads() {
		Integer n = [SELECT COUNT() FROM Account WHERE Name = :'x'];
	}

	private with sharing class Inner {
		public String label;
	}

	global Integer total { get; set; }
}`;

/**
 * Every query of `text` cut from each of its token boundaries to the end of
 * its line, the rest of the file kept: one text per cut.
 */
function midFileRemovals(text: string): string[] {
	const tokens = tokenize(text);
	const removals: string[] = [];
	for (let i = 0; i < tokens.count; i++) {
		if (text[tokens.start[i] as number] !== "[") {
			continue;
		}
		const lineEnd = text.indexOf("\n", tokens.start[i] as number);
		for (
			let j = i + 1;
			j < tokens.count && (tokens.start[j] as number) < lineEnd;
			j++
		) {
			removals.push(
				text.slice(0, tokens.start[j] as number) + text.slice(lineEnd),
			);
		}
	}
	return removals;
}

/** Every token start and end of `text`. */
function boundaries(text: string): number[] {
	const tokens = tokenize(text);
	const offsets = new Set([0, text.length]);
	for (let i = 0; i < tokens.count; i++) {
		offsets.add(tokens.start[i] as number);
		offsets.add(tokens.end[i] as number);
	}
	return [...offsets].sort((x, y) => x - y);
}

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind, artifacts);

	it.each(CASES)("answers %s as core does", (marked) => {
		const offset = marked.indexOf("|");
		const text = marked.replace("|", "");
		const documents = backend.createDocuments();
		try {
			documents.open(FILE, 1, text);
			expect(documents.soqlPlace(FILE, 1, offset)).toEqual(core(text, offset));
		} finally {
			documents.dispose();
		}
	});

	it("agrees with core at every token boundary of a query-heavy text", () => {
		const documents = backend.createDocuments();
		try {
			for (const { text, offsets } of probes(PROBE_TEXT)) {
				documents.open(FILE, 1, text);
				for (const offset of offsets) {
					expect(
						documents.soqlPlace(FILE, 1, offset),
						`offset ${offset} of ${JSON.stringify(text.slice(Math.max(0, offset - 30), offset))}|…`,
					).toEqual(core(text, offset));
				}
				documents.close(FILE);
			}
		} finally {
			documents.dispose();
		}
	});

	it("agrees with core where valid code follows a query left unclosed mid-file", () => {
		const documents = backend.createDocuments();
		try {
			const texts = midFileRemovals(FOLLOWED_TEXT);
			expect(texts.length).toBeGreaterThan(50);
			for (const text of texts) {
				documents.open(FILE, 1, text);
				for (const offset of boundaries(text)) {
					expect(
						documents.soqlPlace(FILE, 1, offset),
						`offset ${offset} of ${JSON.stringify(text.slice(Math.max(0, offset - 40), offset))}|…`,
					).toEqual(core(text, offset));
				}
				documents.close(FILE);
			}
		} finally {
			documents.dispose();
		}
	});

	it("answers only for the open document at the asked version", () => {
		const text =
			"class C { void m() { List<Account> a = [SELECT Id FROM Account]; } }";
		const offset = text.indexOf("Account]");
		const documents = backend.createDocuments();
		try {
			documents.open(FILE, 1, text);
			expect(documents.soqlPlace(FILE, 1, offset)).toEqual(core(text, offset));
			expect(documents.soqlPlace(FILE, 2, offset)).toBeUndefined();
			documents.close(FILE);
			expect(documents.soqlPlace(FILE, 1, offset)).toBeUndefined();
		} finally {
			documents.dispose();
		}
	});
});
