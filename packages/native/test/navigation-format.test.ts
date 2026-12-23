import { describe, expect, it } from "vitest";
import { parseExpectations, stripMarkers } from "./navigation/format";

/*
 * The navigation expectation format on its own, without an engine, so it
 * runs once rather than per build. semantic/navigation.test.ts runs the
 * fixtures.
 */

describe("navigation markers", () => {
	it("are removed, so the engine reads text without them", () => {
		const { text, markers } = stripMarkers(
			"class /*@A*/A { void /*@A.m*/m() {} /** doc */ String s = 'x'; }",
			"/f/A.cls",
		);
		expect(text).toBe("class A { void m() {} /** doc */ String s = 'x'; }");
		expect(markers.get("A")).toEqual({ file: "/f/A.cls", offset: 6 });
		expect(markers.get("A.m")).toEqual({ file: "/f/A.cls", offset: 15 });
	});

	it("must stand directly before a token", () => {
		expect(() => stripMarkers("class /*@A*/ A {}", "/f/A.cls")).toThrow(
			/not directly before a token/,
		);
		expect(() => stripMarkers("class /*@A*//* c */A {}", "/f/A.cls")).toThrow(
			/not directly before a token/,
		);
	});

	it("may not share an offset", () => {
		expect(() => stripMarkers("class /*@A*//*@B*/A {}", "/f/A.cls")).toThrow(
			/share an offset/,
		);
	});

	it("may not stand inside a string literal or a comment", () => {
		expect(() => stripMarkers("String s = 'a /*@m*/b';", "/f/A.cls")).toThrow(
			/inside a string literal/,
		);
		expect(() =>
			stripMarkers("String s = 'it\\'s /*@m*/b';", "/f/A.cls"),
		).toThrow(/inside a string literal/);
		expect(() =>
			stripMarkers("/* a /*@m*/b */ class A {}", "/f/A.cls"),
		).toThrow(/inside a comment/);
		expect(() => stripMarkers("// a /*@m*/b\nclass A {}", "/f/A.cls")).toThrow(
			/inside a comment/,
		);
	});
});

describe("navigation expectations", () => {
	const markers = new Map([["a", { file: "/f/A.cls", offset: 0 }]]);
	const files = new Set(["A.cls"]);
	const parse = (query: unknown) =>
		parseExpectations({ description: "", queries: [query] }, markers, files);
	const item = { at: "a", class: "confirmed" };

	it("refuse unknown fields, markers and classes, and missing fields", () => {
		expect(() =>
			parse({ feature: "definition", at: "a", expect: { items: [item] } }),
		).not.toThrow();
		expect(() =>
			parse({ feature: "definition", at: "b", expect: { items: [item] } }),
		).toThrow(/no marker b/);
		expect(() =>
			parse({
				feature: "definition",
				at: "a",
				expect: { items: [{ ...item, class: "likely" }] },
			}),
		).toThrow(/unknown class likely/);
		expect(() =>
			parse({
				feature: "definition",
				at: "a",
				expect: { items: [], complet: true },
			}),
		).toThrow(/unknown field complet/);
		expect(() =>
			parse({ feature: "references", at: "a", expect: { items: [] } }),
		).toThrow(/missing complete/);
	});

	it("take divergence and observed only together", () => {
		const query = { feature: "definition", at: "a", expect: { items: [item] } };
		const observed = { items: [{ ...item, class: "ambiguous" }] };
		expect(() =>
			parse({ ...query, divergence: "why", observed }),
		).not.toThrow();
		expect(() => parse({ ...query, divergence: "why" })).toThrow(
			/divergence and observed come together/,
		);
		expect(() => parse({ ...query, observed })).toThrow(
			/divergence and observed come together/,
		);
		expect(() =>
			parse({ ...query, divergence: "why", observed, unchecked: "why not" }),
		).toThrow(/an unchecked query has no divergence/);
		expect(() =>
			parse({
				feature: "documentSymbols",
				file: "A.cls",
				divergence: "why",
				expect: { symbols: [] },
			}),
		).toThrow(/unknown field divergence/);
	});

	it("refuse workspace symbol identities that are not strings", () => {
		const symbol = {
			at: "a",
			class: "confirmed",
			name: "A",
			kind: "class",
			project: ".",
			namespace: "",
		};
		const query = (extra: object) => ({
			feature: "workspaceSymbols",
			query: "A",
			expect: { items: [{ ...symbol, ...extra }], complete: true },
		});
		expect(() => parse(query({ container: "Outer" }))).not.toThrow();
		expect(() => parse(query({ container: 1 }))).toThrow(/container/);
		expect(() => parse(query({ packageDirectory: null }))).toThrow(
			/packageDirectory/,
		);
	});
});
